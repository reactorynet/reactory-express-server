/**
 * The access matrix (WP-62): principals by doors by resources, each cell
 * allow or deny, run cell by cell. The table and its rules are in
 * `support/accessMatrixTable.ts`; how each door is opened and judged is in
 * `support/accessMatrixDoors.ts`.
 *
 * This suite runs in CI. It drives:
 *
 * - every GraphQL query and mutation of the workflow, schedule and keychain
 *   APIs, through the workflow service method each resolver calls, behind the
 *   resolver's own `@roles` gate read from its source (the keychain doors
 *   through the keychain resolver itself, which CI can load);
 * - every route of `routes/workflow/Workflow.ts`, over HTTP through the real
 *   router and its sign-in and role checks;
 * - starting a workflow with the `invoke_workflow` step.
 *
 * The workflow resolver cannot load in CI (it imports the telemetry module);
 * `resolvers/Workflow/__tests__/WorkflowResolver.accessMatrix.test.ts` runs
 * the same GraphQL rows through the resolver methods where the module is
 * present.
 *
 * Each row runs twice: with user-owned workflows on in both clients, and off.
 */
jest.mock('node-cron', () => require('../../../workflow/Scheduler/__tests__/support/fakes').fakeCron);
jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import passport from 'passport';
import jwt from 'jsonwebtoken';
import { Strategy as JwtStrategy, ExtractJwt } from 'passport-jwt';
import WorkflowRouter from '../../../routes/workflow/Workflow';
import { WorkflowRunner } from '../../../workflow/WorkflowRunner/WorkflowRunner';
import UserKeychainResolver from '../../../resolvers/User/UserKeychainResolver';
import { createAccessMatrixWorld, PRINCIPALS, type IAccessMatrixWorld, type PrincipalName } from './support/accessMatrixWorld';
import {
  cellDifferences,
  expectedCells,
  GRAPHQL_ROWS,
  INVOKE_ROWS,
  PENDING_DOORS,
  REST_ROWS,
  undecidedCount,
  type IMatrixRow,
} from './support/accessMatrixTable';
import { openGraphQLDoor, openInvokeDoor, resourceRef, type IDoorOutcome, type OperationCall } from './support/accessMatrixDoors';

// ── the resolvers' gates, read from their source ────────────────────────────

const RESOLVER_SOURCES = [
  path.join(__dirname, '../../../resolvers/Workflow/WorkflowResolver.ts'),
  path.join(__dirname, '../../../resolvers/User/UserKeychainResolver.ts'),
];

/**
 * `@roles(...)` of every `@query` and `@mutation`, by operation name, from the
 * resolver files as written. `null`: the operation has no `@roles`.
 */
export function resolverGates(files: string[] = RESOLVER_SOURCES): Record<string, string[] | null> {
  const gates: Record<string, string[] | null> = {};
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const constants: Record<string, string[]> = {};
    for (const match of source.matchAll(/export const ([A-Z_]+): string\[\] = (\[[^\]]*\]);/g)) {
      constants[match[1]] = JSON.parse(match[2].replace(/'/g, '"'));
    }
    const lines = source.split('\n');
    lines.forEach((line, index) => {
      const operation = line.match(/@(?:query|mutation)\(\s*["']([^"']+)["']\s*\)/);
      if (!operation) return;
      // The decorator block around the operation.
      let start = index;
      while (start > 0 && lines[start - 1].trim().startsWith('@')) start -= 1;
      let end = index;
      while (end + 1 < lines.length && lines[end + 1].trim().startsWith('@')) end += 1;
      const block = lines.slice(start, end + 1).join('\n');
      const roles = block.match(/@roles\(\s*(\[[^\]]*\]|[A-Z_]+)/);
      if (!roles) {
        gates[operation[1]] = null;
        return;
      }
      gates[operation[1]] = roles[1].startsWith('[') ? JSON.parse(roles[1].replace(/'/g, '"')) : constants[roles[1]];
    });
  }
  return gates;
}

const GATES = resolverGates();

/** The decorator's check: a user on the context, holding one of the roles. */
const passesGate = (context: any, roles: string[] | null): boolean =>
  roles === null || (!!context.user && roles.some((role) => context.hasRole(role) === true));

// ── the service driver ──────────────────────────────────────────────────────

/** The service method each resolver operation calls, with the resolver's arguments. */
function serviceCall(world: IAccessMatrixWorld, principal: PrincipalName): OperationCall {
  const context = world.contextFor(principal);
  const service: any = world.serviceFor(principal);
  const keychain: any = new (UserKeychainResolver as any)();
  return async (operation, args) => {
    const gate = GATES[operation];
    if (gate === undefined) throw new Error(`No resolver operation named ${operation}`);
    if (['userSecrets', 'setUserSecret', 'deleteUserSecret'].includes(operation)) {
      // The keychain resolver loads in CI: drive it, gate and all.
      return keychain[operation](null, args, context);
    }
    if (!passesGate(context, gate)) throw new Error(`Refused by @roles for ${operation}`);
    switch (operation) {
      case 'workflows': return service.getWorkflows(args.filter, args.pagination, { includeStatistics: false });
      case 'workflowRegistry': return service.getWorkflowRegistry();
      case 'workflow': return service.getWorkflow(args.nameSpace, args.name);
      case 'workflowWithId': return service.getWorkflowWithId(args.id);
      case 'workflowYamlDefinition': return service.getWorkflowYamlDefinition(args.nameSpace, args.name, args.version);
      case 'workflowStatus': return service.getWorkflowStatus(args.name);
      case 'startWorkflow': return service.startWorkflow(args.workflowId, args.input);
      case 'startWorkflowLegacy': return service.startWorkflowLegacy(args.name, args.data);
      case 'saveWorkflowDefinition': return service.saveWorkflowDefinition(args.definition);
      case 'saveWorkflowYaml': return service.saveWorkflowYaml(args.nameSpace, args.name, args.version, args.yamlContent);
      case 'deleteWorkflowDefinition': return service.deleteWorkflowDefinition(args.nameSpace, args.name, args.version);
      case 'validateWorkflowDefinition': return service.validateWorkflowDefinition(args.definition);
      case 'createUserWorkflow': return service.createUserWorkflow(args.input);
      case 'userWorkflows': return service.getUserWorkflows(args.filter, args.pagination);
      case 'userWorkflow': return service.getUserWorkflow(args.nameSpace, args.name);
      case 'saveUserWorkflowDraft': return service.saveUserWorkflowDraft(args.nameSpace, args.name, args.input);
      case 'publishUserWorkflow': return service.publishUserWorkflow(args.nameSpace, args.name, args.version);
      case 'disableUserWorkflow': return service.disableUserWorkflow(args.nameSpace, args.name, args.version);
      case 'enableUserWorkflow': return service.enableUserWorkflow(args.nameSpace, args.name, args.version);
      case 'deleteUserWorkflow': return service.deleteUserWorkflow(args.nameSpace, args.name);
      case 'setUserWorkflowAccess': return service.setUserWorkflowAccess(args.nameSpace, args.name, args.access);
      case 'promoteUserWorkflow': return service.promoteUserWorkflow(args.nameSpace, args.name, args.contentHash, args.note);
      case 'withdrawUserWorkflowPromotion': return service.withdrawUserWorkflowPromotion(args.nameSpace, args.name, args.version, args.reason);
      case 'workflowInstances': return service.getWorkflowInstances(args.filter, args.pagination);
      case 'workflowInstance': return service.getWorkflowInstance(args.id);
      case 'workflowExecutionHistory': return service.getWorkflowHistory(args.filter, args.pagination);
      case 'workflowExecutionHistoryById': return service.getWorkflowHistoryById(args.instanceId);
      case 'workflowExecutionHistoryByDefinitionId': return service.getWorkflowHistoryByDefinitionId(args.workflowDefinitionId, args.pagination);
      case 'searchWorkflowExecutionHistory': return service.searchWorkflowHistory(args.searchTerm, args.pagination);
      case 'recentWorkflowExecutions': return service.getRecentWorkflowExecutions(args.limit);
      case 'workflowExecutionStats': return service.getWorkflowExecutionStats();
      case 'workflowInstanceLogFileUrl': {
        const access = await service.getWorkflowInstanceLogAccess(args.instanceId);
        return access?.permitted ? access : false;
      }
      case 'pauseWorkflowInstance': return service.pauseWorkflowInstance(args.id);
      case 'resumeWorkflowInstance': return service.resumeWorkflowInstance(args.id);
      case 'cancelWorkflowInstance': return service.cancelWorkflowInstance(args.id);
      case 'signalWorkflowInstance': return service.signalWorkflowInstance(args.instanceId, args.eventData, args.stepId);
      case 'publishWorkflowEvent': return service.publishWorkflowEvent(args.eventName, args.eventKey, args.eventData, args.tenantId, args.instanceId);
      case 'recordWorkflowInstanceSalvage': return service.recordWorkflowSalvage(args.instanceId, args.input);
      case 'acknowledgeWorkflowInstanceSalvage': return service.acknowledgeWorkflowSalvage(args.instanceId, args.input);
      case 'deleteWorkflowExecutionHistory': return service.deleteWorkflowHistory(args.instanceId);
      case 'deleteWorkflowExecutionHistoryBatch': return service.deleteWorkflowHistoryBatch(args.instanceIds);
      case 'clearWorkflowExecutionHistory': return service.clearWorkflowHistory(args.workflowDefinitionId);
      case 'sweepWorkflowInstances': return service.sweepWorkflowInstances(args.input);
      case 'workflowSystemStatus': return service.getSystemStatus();
      case 'workflowMetrics': return service.getWorkflowMetrics();
      case 'workflowConfigurations': return service.getWorkflowConfigurations();
      case 'workflowAuditLog': return service.getWorkflowAuditLog(args.filter, args.pagination);
      case 'createWorkflowSchedule': return service.createWorkflowSchedule(args.input);
      case 'workflowSchedules': return service.getWorkflowSchedules(args.pagination);
      case 'workflowSchedule': return service.getWorkflowSchedulesForWorkflowId(args.id);
      case 'myWorkflowSchedules': return service.getMyWorkflowSchedules(args.pagination);
      case 'myWorkflowSchedule': return service.getMyWorkflowSchedule(args.id);
      case 'updateWorkflowSchedule': return service.updateWorkflowSchedule(args.id, args.input);
      case 'deleteWorkflowSchedule': return service.deleteWorkflowSchedule(args.id);
      case 'startSchedule': return service.startSchedule(args.id);
      case 'stopSchedule': return service.stopSchedule(args.id);
      case 'reloadSchedules': return service.reloadSchedules();
      default: throw new Error(`No service mapping for ${operation}`);
    }
  };
}

// ── the REST driver ─────────────────────────────────────────────────────────

const SECRET = 'access-matrix-test-secret';
let currentWorld: IAccessMatrixWorld | null = null;

const restApp = () => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const principal = (req.headers['x-matrix-principal'] as PrincipalName) || 'anon';
    req.context = (currentWorld as IAccessMatrixWorld).contextFor(principal);
    req.context.user = null; // set by the jwt strategy, as on the server
    req.partner = req.context.partner;
    next();
  });
  app.use('/workflow', WorkflowRouter);
  return app;
};

async function openRestDoor(world: IAccessMatrixWorld, principal: PrincipalName, row: IMatrixRow): Promise<IDoorOutcome> {
  const ref = resourceRef(world, row.resource);
  const [, method, template] = row.door.split(' ');
  const url = template
    .replace(':nameSpace', ref.nameSpace)
    .replace(':name', ref.name)
    .replace(':workflowId', ref.workflowId)
    .replace(':instanceId', ref.runId)
    .replace(':scheduleId', encodeURIComponent(ref.scheduleId));
  let req = (request(restApp()) as any)[method.toLowerCase()](`/workflow${url}`).set('x-matrix-principal', principal);
  const user = world.userOf(principal);
  if (user) req = req.set('Authorization', `Bearer ${jwt.sign({ userId: user._id }, SECRET, { expiresIn: '1h' })}`);
  world.runner.startWorkflow.mockClear();
  ['pauseWorkflowInstance', 'resumeWorkflowInstance', 'cancelWorkflowInstance'].forEach((m) => (world.runner as any)[m].mockClear());
  const scheduleBefore = await world.scheduleStore.get(ref.scheduleId).catch((): null => null);
  const res = await req.send({ input: {} });
  const ok = res.status >= 200 && res.status < 300;
  const body = JSON.stringify(res.body ?? {});
  const holdsWorkflow = body.includes(`"nameSpace":"${ref.nameSpace}"`) && body.includes(`"name":"${ref.name}"`);
  switch (`${method} ${template}`) {
    case 'GET /workflows':
    case 'GET /workflows/:nameSpace/:name':
      return { allowed: ok && holdsWorkflow, changed: false };
    case 'POST /start/:workflowId':
      return { allowed: world.runner.startWorkflow.mock.calls.some((args: any[]) => `${args[0]}` === ref.workflowId), changed: false };
    case 'GET /instance/:instanceId':
      return { allowed: ok && body.includes(ref.runId), changed: false };
    case 'POST /instance/:instanceId/pause':
      return { allowed: world.runner.pauseWorkflowInstance.mock.calls.some((args: any[]) => args[0] === ref.runId), changed: false };
    case 'POST /instance/:instanceId/resume':
      return { allowed: world.runner.resumeWorkflowInstance.mock.calls.some((args: any[]) => args[0] === ref.runId), changed: false };
    case 'DELETE /instance/:instanceId':
      return { allowed: world.runner.cancelWorkflowInstance.mock.calls.some((args: any[]) => args[0] === ref.runId), changed: false };
    case 'GET /schedules':
    case 'GET /schedules/:scheduleId':
      return { allowed: ok && body.includes(ref.scheduleId), changed: false };
    case 'DELETE /schedules/:scheduleId':
    case 'POST /schedules/:scheduleId/start':
    case 'POST /schedules/:scheduleId/stop':
    case 'PUT /schedules/:scheduleId': {
      const after = await world.scheduleStore.get(ref.scheduleId).catch((): null => null);
      const changed = JSON.stringify(after) !== JSON.stringify(scheduleBefore);
      return { allowed: ok && (method === 'POST' || changed || template.endsWith('/start')), changed };
    }
    default:
      return { allowed: ok, changed: false };
  }
}

// ── running the rows ───────────────────────────────────────────────────────

type Opener = (world: IAccessMatrixWorld, principal: PrincipalName, row: IMatrixRow) => Promise<IDoorOutcome>;

/** Every cell of a row, rebuilding the world after a cell that changed it. */
async function runRow(row: IMatrixRow, userWorkflowsOn: boolean, open: Opener): Promise<string> {
  let world = await createAccessMatrixWorld();
  world.setUserWorkflows(userWorkflowsOn);
  currentWorld = world;
  const actual: string[] = [];
  try {
    for (const principal of PRINCIPALS) {
      const outcome = await open(world, principal, row);
      actual.push(outcome.allowed ? 'A' : 'D');
      if (outcome.changed) {
        await world.stop();
        world = await createAccessMatrixWorld();
        world.setUserWorkflows(userWorkflowsOn);
        currentWorld = world;
      }
    }
  } finally {
    await world.stop();
    currentWorld = null;
  }
  return actual.join(' ');
}


export function describeRows(title: string, matrixRows: IMatrixRow[], open: Opener): void {
  describe(title, () => {
    describe.each([['on', true], ['off', false]])('user-owned workflows %s', (_label, on) => {
      for (const row of matrixRows) {
        // MATRIX_SHOW_FINDINGS=1 runs known-finding rows as ordinary tests, to see their cells.
        const test = row.knownFinding && !process.env.MATRIX_SHOW_FINDINGS ? it.failing : it;
        test(`${row.door} on ${row.resource}${row.knownFinding ? ' (known finding)' : ''}`, async () => {
          const expected = expectedCells(row, on as boolean);
          const actual = await runRow(row, on as boolean, open);
          expect(cellDifferences(expected, actual)).toEqual([]);
        });
        if (row.undecided) {
          it.skip(`${row.door} on ${row.resource}: ${undecidedCount(row.cells)} cells not checked, rule under decision (${row.undecided})`, (): void => undefined);
        }
      }
    });
  });
}

beforeAll(() => {
  // The server's `jwt` strategy, reduced to its contract.
  passport.use('jwt', new JwtStrategy({
    jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
    secretOrKey: SECRET,
    passReqToCallback: true,
  }, (req: any, payload: any, done: any) => {
    const user = currentWorld ? PRINCIPALS.map((p) => currentWorld!.userOf(p)).find((u) => u?._id === payload.userId) : null;
    if (!user) return done(null, false);
    req.context.user = user;
    return done(null, user);
  }));
  jest.spyOn(WorkflowRunner, 'getInstance').mockImplementation(() => currentWorld?.runner as any);
});

afterAll(() => jest.restoreAllMocks());

describe('the gates the matrix reads from the resolvers', () => {
  it('finds a gate for every operation the table names', () => {
    const operations = new Set(GRAPHQL_ROWS.map((row) => row.door.replace(/\(.*\)$/, '')));
    operations.forEach((operation) => expect(GATES).toHaveProperty([operation]));
  });

  it('covers every query and mutation of the workflow and keychain resolvers', () => {
    const covered = new Set([...GRAPHQL_ROWS.map((row) => row.door.replace(/\(.*\)$/, '')), 'workflowStepCatalog']);
    expect(Object.keys(GATES).filter((operation) => !covered.has(operation))).toEqual([]);
  });

  it('covers every route of the REST router', () => {
    const declared = (WorkflowRouter as any).stack.filter((layer: any) => layer.route)
      .flatMap((layer: any) => Object.keys(layer.route.methods).map((m) => `REST ${m.toUpperCase()} ${layer.route.path}`)).sort();
    expect([...new Set(REST_ROWS.map((row) => row.door))].sort()).toEqual(declared);
  });

  it.each(PENDING_DOORS.map((pending) => [pending.door, pending.package]))('has a place for %s (%s)', () => {
    // Rows are added to accessMatrixTable.ts when that package is merged.
    expect(PENDING_DOORS.length).toBeGreaterThan(0);
  });
});

describeRows('GraphQL doors, through the service and the resolvers\' gates', GRAPHQL_ROWS,
  (world, principal, row) => openGraphQLDoor(world, principal, row.door, row.resource, serviceCall(world, principal)));

describeRows('REST doors', REST_ROWS, openRestDoor);

describeRows('invoke_workflow', INVOKE_ROWS, (world, principal, row) => openInvokeDoor(world, principal, row.resource));

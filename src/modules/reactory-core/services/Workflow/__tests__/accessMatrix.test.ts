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
 * - the live activity stream, `GET /activity/stream`, over HTTP through the
 *   real router: which run events reach each principal;
 * - starting a workflow with the `invoke_workflow` step.
 *
 * The workflow resolver cannot load in CI (it imports the telemetry module);
 * `resolvers/Workflow/__tests__/WorkflowResolver.accessMatrix.test.ts` runs
 * the same GraphQL rows through the resolver methods where the module is
 * present.
 *
 * Each row runs twice: with user-owned workflows on in both clients, and off.
 * How rows are run, timed and kept apart is in `support/accessMatrixRows.ts`.
 */
jest.mock('node-cron', () => require('../../../workflow/Scheduler/__tests__/support/fakes').fakeCron);
// The message bus, in process: the activity stream listens on it.
jest.mock('../../../../../amq', () => {
  const listeners = new Map<string, Array<(data: unknown) => void>>();
  const on = (id: string, listener: (data: unknown) => void) => {
    listeners.set(id, [...(listeners.get(id) ?? []), listener]);
    return { unsubscribe: () => listeners.set(id, (listeners.get(id) ?? []).filter((l) => l !== listener)) };
  };
  const raise = (id: string, data: unknown) => (listeners.get(id) ?? []).slice().forEach((listener) => listener(data));
  return { onWorkflowEvent: jest.fn(on), raiseWorkFlowEvent: jest.fn(raise), onDataEvent: jest.fn(on), raiseDataEvent: jest.fn(raise) };
});
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import request from 'supertest';
import passport from 'passport';
import jwt from 'jsonwebtoken';
import { Strategy as JwtStrategy, ExtractJwt } from 'passport-jwt';
import WorkflowRouter from '../../../routes/workflow/Workflow';
import ActivityRouter from '../../../routes/activity/Activity';
import { announceRunFinished, announceRunStarted, announceTicketChanged } from '../../../activity';
import { runFactsOf } from '../../../activity/runFacts';
import { WorkflowRunner } from '../../../workflow/WorkflowRunner/WorkflowRunner';
import UserKeychainResolver from '../../../resolvers/User/UserKeychainResolver';
import { PRINCIPALS, type IAccessMatrixWorld, type PrincipalName } from './support/accessMatrixWorld';
import {
  GRAPHQL_ROWS,
  INVOKE_ROWS,
  PENDING_DOORS,
  REST_ROWS,
  STREAM_ROWS,
  type IMatrixRow,
} from './support/accessMatrixTable';
import { openGraphQLDoor, openInvokeDoor, resourceRef, type IDoorOutcome, type OperationCall } from './support/accessMatrixDoors';
import { currentWorld, describeRows } from './support/accessMatrixRows';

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
      case 'workflowStepApprovals': return service.getStepApprovals();
      case 'workflowStepApproval': return service.getStepApproval(args.id);
      case 'answerWorkflowStepApproval': return service.answerStepApproval(args.id, args.decision, args.reason);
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

/** An app with the server's request context for the principal named in a header, and `router` at `mount`. */
const appWith = (mount: string, router: express.IRouter) => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const principal = (req.headers['x-matrix-principal'] as PrincipalName) || 'anon';
    req.context = (currentWorld() as IAccessMatrixWorld).contextFor(principal);
    req.context.user = null; // set by the jwt strategy, as on the server
    req.partner = req.context.partner;
    next();
  });
  app.use(mount, router);
  return app;
};

const restApp = () => appWith('/workflow', WorkflowRouter);

const bearer = (world: IAccessMatrixWorld, principal: PrincipalName): string | null => {
  const user = world.userOf(principal);
  return user ? `Bearer ${jwt.sign({ userId: user._id }, SECRET, { expiresIn: '1h' })}` : null;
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
  const authorization = bearer(world, principal);
  if (authorization) req = req.set('Authorization', authorization);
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

// ── the live activity stream ───────────────────────────────────────────────

/** How long a stream may take to deliver its marker. */
const STREAM_WAIT_MS = 5_000;
let streamMarkers = 0;

/** The frames of an event stream, as `{ event, data }`. */
const framesOf = (text: string): Array<{ event: string; data: any }> => text.split('\n\n').flatMap((block) => {
  const event = block.match(/^event: (.+)$/m)?.[1];
  const data = block.match(/^data: (.+)$/m)?.[1];
  return event && data ? [{ event, data: JSON.parse(data) }] : [];
});

/**
 * Opens `GET /activity/stream` as the principal over HTTP, through the real
 * router and its sign-in check. Once the stream greets, announces the run
 * starting and finishing, as the runner does, then a ticket change the
 * principal logged, which reaches them whatever the run rule says. Frames are
 * written in order, so when the marker arrives, every run frame the principal
 * will be sent has arrived. Allowed when both run frames arrived; a stream
 * that sends one and not the other is an error.
 */
async function openStreamDoor(world: IAccessMatrixWorld, principal: PrincipalName, row: IMatrixRow): Promise<IDoorOutcome> {
  const ref = resourceRef(world, row.resource);
  const run = world.runs.find((doc) => doc._id === ref.runId);
  if (!run) throw new Error(`The world has no run ${ref.runId}`);
  const user = world.userOf(principal);
  const marker = `matrix-marker-${++streamMarkers}`;
  const headers: Record<string, string> = { 'x-matrix-principal': principal };
  const authorization = bearer(world, principal);
  if (authorization) headers.Authorization = authorization;

  const server = http.createServer(appWith('/activity', ActivityRouter));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const text = await new Promise<string>((resolve, reject) => {
      let received = '';
      let announced = false;
      const request = http.get({ host: '127.0.0.1', port, path: '/activity/stream', headers }, (response) => {
        response.setEncoding('utf8');
        if (response.statusCode !== 200) {
          clearTimeout(timer);
          response.resume();
          resolve('');
          return;
        }
        response.on('data', (chunk: string) => {
          received += chunk;
          if (!announced && received.includes('event: hello')) {
            announced = true;
            const facts = runFactsOf(run);
            announceRunStarted(ref.runId, ref.runDefinitionId, facts);
            announceRunFinished(ref.runId, ref.runDefinitionId, 'complete', facts);
            announceTicketChanged('created', { _id: marker, createdBy: user?._id });
          }
          if (received.includes(marker)) {
            clearTimeout(timer);
            request.destroy();
            resolve(received);
          }
        });
      });
      const timer = setTimeout(() => {
        request.destroy();
        reject(new Error(`The activity stream did not deliver its marker to ${principal}`));
      }, STREAM_WAIT_MS);
      request.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const frames = framesOf(text);
    const sent = (event: string) => frames.some((frame) => frame.event === event && frame.data?.instanceId === ref.runId);
    const started = sent('run.started');
    const finished = sent('run.finished');
    if (started !== finished) throw new Error(`The activity stream sent ${principal} one of the two events of ${ref.runId}`);
    return { allowed: started, changed: false };
  } finally {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

beforeAll(() => {
  // The server's `jwt` strategy, reduced to its contract.
  passport.use('jwt', new JwtStrategy({
    jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
    secretOrKey: SECRET,
    passReqToCallback: true,
  }, (req: any, payload: any, done: any) => {
    const world = currentWorld();
    const user = world ? PRINCIPALS.map((p) => world.userOf(p)).find((u) => u?._id === payload.userId) : null;
    if (!user) return done(null, false);
    req.context.user = user;
    return done(null, user);
  }));
  jest.spyOn(WorkflowRunner, 'getInstance').mockImplementation(() => currentWorld()?.runner as any);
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

  it('covers every route of the activity router', () => {
    const declared = (ActivityRouter as any).stack.filter((layer: any) => layer.route)
      .flatMap((layer: any) => Object.keys(layer.route.methods).map((m) => `${m.toUpperCase()} /activity${layer.route.path}`));
    expect([...new Set(STREAM_ROWS.map((row) => row.door))]).toEqual(declared);
  });

  it('lists as pending only doors that have no rows yet', () => {
    const doors = new Set([...GRAPHQL_ROWS, ...REST_ROWS, ...STREAM_ROWS, ...INVOKE_ROWS].map((row) => row.door.replace(/\(.*\)$/, '')));
    expect(PENDING_DOORS.filter((pending) => doors.has(pending.door))).toEqual([]);
  });
});

describeRows('GraphQL doors, through the service and the resolvers\' gates', GRAPHQL_ROWS,
  (world, principal, row) => openGraphQLDoor(world, principal, row.door, row.resource, serviceCall(world, principal)));

describeRows('REST doors', REST_ROWS, openRestDoor);

describeRows('the live activity stream', STREAM_ROWS, openStreamDoor);

describeRows('invoke_workflow', INVOKE_ROWS, (world, principal, row) => openInvokeDoor(world, principal, row.resource));

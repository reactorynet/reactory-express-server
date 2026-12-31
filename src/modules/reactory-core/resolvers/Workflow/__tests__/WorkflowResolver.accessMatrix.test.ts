/**
 * The access matrix through the GraphQL resolvers (WP-62).
 *
 * The same table and doors as `services/Workflow/__tests__/accessMatrix.test.ts`,
 * but every GraphQL operation is called on the resolver itself, with its
 * `@roles` decorator, so the gate is the real one rather than one read from
 * the source. It also drives `workflowStepCatalog`, which has no service
 * method.
 *
 * The workflow resolver imports the telemetry module, which CI does not check
 * out, so CI skips this suite (`scripts/ci/run-tests.js`). Run it locally
 * with the module present.
 */
jest.mock('node-cron', () => require('../../../workflow/Scheduler/__tests__/support/fakes').fakeCron);
jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The log URL needs a log file on disk; only that lookup is replaced. Whether
// the caller may have the log is still the service's decision.
jest.mock('@reactory/server-modules/reactory-core/workflow/ArchiveManager', () => {
  const actual = jest.requireActual('@reactory/server-modules/reactory-core/workflow/ArchiveManager');
  return {
    ...actual,
    resolveInstanceLogTarget: jest.fn(async ({ dataRoot, instanceId }: any) => ({ status: 'live', path: `${dataRoot}/workflows/logs/${instanceId}.log` })),
    toCdnRelativePath: jest.fn((_root: string, logPath: string) => `workflows/logs/${String(logPath).split('/').pop()}`),
  };
});

import WorkflowResolver from '../WorkflowResolver';
import UserKeychainResolver from '../../User/UserKeychainResolver';
import { WorkflowRunner } from '../../../workflow/WorkflowRunner/WorkflowRunner';
import { createAccessMatrixWorld, PRINCIPALS, type IAccessMatrixWorld, type PrincipalName } from '../../../services/Workflow/__tests__/support/accessMatrixWorld';
import {
  cellDifferences,
  expectedCells,
  GRAPHQL_ROWS,
  RESOLVER_ONLY_ROWS,
  undecidedCount,
  type IMatrixRow,
} from '../../../services/Workflow/__tests__/support/accessMatrixTable';
import { openGraphQLDoor, type OperationCall } from '../../../services/Workflow/__tests__/support/accessMatrixDoors';

/** Resolver method by GraphQL operation, where the names differ. */
const METHOD: Record<string, string> = {
  workflows: 'getWorkflows',
  workflowRegistry: 'getWorkflowRegistry',
  workflow: 'getWorkflow',
  workflowWithId: 'getWorkflowWithId',
  workflowYamlDefinition: 'getWorkflowYamlDefinition',
  workflowStatus: 'getWorkflowStatus',
  workflowInstances: 'getWorkflowInstances',
  workflowInstance: 'getWorkflowInstance',
  workflowExecutionHistory: 'getWorkflowExecutionHistory',
  workflowExecutionHistoryById: 'getWorkflowExecutionHistoryById',
  workflowExecutionHistoryByDefinitionId: 'getWorkflowExecutionHistoryByDefinitionId',
  recentWorkflowExecutions: 'getRecentWorkflowExecutions',
  workflowExecutionStats: 'getWorkflowExecutionStats',
  workflowInstanceLogFileUrl: 'getWorkflowInstanceLogFileUrl',
  workflowSchedules: 'getWorkflowSchedules',
  workflowSchedule: 'getWorkflowSchedule',
  myWorkflowSchedules: 'getMyWorkflowSchedules',
  myWorkflowSchedule: 'getMyWorkflowSchedule',
  workflowAuditLog: 'getWorkflowAuditLog',
  workflowSystemStatus: 'getSystemStatus',
  workflowMetrics: 'getWorkflowMetrics',
  workflowConfigurations: 'getWorkflowConfigurations',
  userWorkflows: 'getUserWorkflows',
  userWorkflow: 'getUserWorkflow',
};

/** The resolver's arguments, where they differ from the door's. */
const resolverArgs = (operation: string, args: Record<string, any>): Record<string, any> => {
  switch (operation) {
    case 'pauseWorkflowInstance':
    case 'resumeWorkflowInstance':
    case 'cancelWorkflowInstance':
      return { instanceId: args.id };
    case 'createWorkflowSchedule':
      return { config: args.input };
    case 'updateWorkflowSchedule':
      return { scheduleId: args.id, updates: args.input };
    case 'deleteWorkflowSchedule':
    case 'startSchedule':
    case 'stopSchedule':
      return { scheduleId: args.id };
    case 'saveWorkflowYaml':
      return { input: args };
    case 'workflow':
      return { namespace: args.nameSpace, name: args.name };
    default:
      return args;
  }
};

function resolverCall(world: IAccessMatrixWorld, principal: PrincipalName): OperationCall {
  const context = world.contextFor(principal);
  const workflows: any = new (WorkflowResolver as any)();
  const keychain: any = new (UserKeychainResolver as any)();
  return async (operation, args) => {
    const target = ['userSecrets', 'setUserSecret', 'deleteUserSecret'].includes(operation) ? keychain : workflows;
    const method = METHOD[operation] ?? operation;
    if (typeof target[method] !== 'function') throw new Error(`No resolver method ${method} for ${operation}`);
    return target[method](null, resolverArgs(operation, args), context);
  };
}

let currentWorld: IAccessMatrixWorld | null = null;

beforeAll(() => {
  jest.spyOn(WorkflowRunner, 'getInstance').mockImplementation(() => ({
    getStepRegistry: () => ({ getStepCatalog: () => [{ type: 'log' }] }),
    ...(currentWorld?.runner as any),
  }) as any);
});

afterAll(() => jest.restoreAllMocks());

async function runRow(row: IMatrixRow, on: boolean): Promise<string> {
  let world = await createAccessMatrixWorld();
  world.setUserWorkflows(on);
  currentWorld = world;
  const actual: string[] = [];
  try {
    for (const principal of PRINCIPALS) {
      const outcome = await openGraphQLDoor(world, principal, row.door, row.resource, resolverCall(world, principal));
      actual.push(outcome.allowed ? 'A' : 'D');
      if (outcome.changed) {
        await world.stop();
        world = await createAccessMatrixWorld();
        world.setUserWorkflows(on);
        currentWorld = world;
      }
    }
  } finally {
    await world.stop();
    currentWorld = null;
  }
  return actual.join(' ');
}

describe('GraphQL doors, through the resolvers', () => {
  describe.each([['on', true], ['off', false]])('user-owned workflows %s', (_label, on) => {
    for (const row of [...GRAPHQL_ROWS, ...RESOLVER_ONLY_ROWS]) {
      const test = row.knownFinding && !process.env.MATRIX_SHOW_FINDINGS ? it.failing : it;
      test(`${row.door} on ${row.resource}${row.knownFinding ? ' (known finding)' : ''}`, async () => {
        expect(cellDifferences(expectedCells(row, on as boolean), await runRow(row, on as boolean))).toEqual([]);
      });
      if (row.undecided) {
        it.skip(`${row.door} on ${row.resource}: ${undecidedCount(row.cells)} cells not checked, rule under decision (${row.undecided})`, (): void => undefined);
      }
    }
  });
});

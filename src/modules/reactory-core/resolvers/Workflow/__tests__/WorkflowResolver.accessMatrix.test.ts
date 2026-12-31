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
import { type IAccessMatrixWorld, type PrincipalName } from '../../../services/Workflow/__tests__/support/accessMatrixWorld';
import { GRAPHQL_ROWS, RESOLVER_ONLY_ROWS } from '../../../services/Workflow/__tests__/support/accessMatrixTable';
import { openGraphQLDoor, type OperationCall } from '../../../services/Workflow/__tests__/support/accessMatrixDoors';
import { currentWorld, describeRows } from '../../../services/Workflow/__tests__/support/accessMatrixRows';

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

beforeAll(() => {
  jest.spyOn(WorkflowRunner, 'getInstance').mockImplementation(() => ({
    getStepRegistry: () => ({ getStepCatalog: () => [{ type: 'log' }] }),
    ...(currentWorld()?.runner as any),
  }) as any);
});

afterAll(() => jest.restoreAllMocks());

describeRows('GraphQL doors, through the resolvers', [...GRAPHQL_ROWS, ...RESOLVER_ONLY_ROWS],
  (world, principal, row) => openGraphQLDoor(world, principal, row.door, row.resource, resolverCall(world, principal)));

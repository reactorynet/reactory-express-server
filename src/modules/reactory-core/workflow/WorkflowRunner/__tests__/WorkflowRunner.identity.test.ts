/**
 * The identity a YAML run is started with (`data.__identity`).
 *
 * `userId` is stamped at start so every step can load its user by id:
 *   - from the start context's user, for interactive and API starts;
 *   - from a start-time override (a schedule's `runAs`), whose email is resolved
 *     to a user once, here. An override naming a user that does not exist or is
 *     deleted refuses the start, so no instance is created for it.
 */

jest.mock('../../../../../amq', () => ({
  onWorkflowEvent: jest.fn(),
  raiseWorkFlowEvent: jest.fn(),
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('@reactorynet/workflow-es-mongodb', () => ({
  MongoDBPersistence: jest.fn(() => ({ connect: jest.fn(), close: jest.fn() })),
}));

import { WorkflowRunner, IWorkflow } from '../WorkflowRunner';
import {
  isWorkflowIdentityError,
  resetWorkflowIdentityLoaders,
  setWorkflowIdentityLoaders,
} from '../../YamlFlow/execution/WorkflowIdentity';

const ALICE = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', email: 'alice@example.test', deleted: false };
const RUNAS = { _id: 'dddddddddddddddddddddddd', email: 'scheduled@example.test', deleted: false };
const BOB_DELETED = { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', email: 'bob@example.test', deleted: true };

/** Stands in for a mongoose ObjectId: an object whose string form is the id. */
function objectId(hex: string) {
  return { toString: () => hex, toHexString: () => hex };
}

const yamlWorkflow: IWorkflow = {
  nameSpace: 'test',
  name: 'IdentityProbe',
  version: '1.0.0',
  category: 'workflow',
  workflowType: 'YAML',
  component: null,
  props: {
    nameSpace: 'test',
    name: 'IdentityProbe',
    version: '1.0.0',
    steps: [{ id: 'only', type: 'log', config: { message: 'hello' } }],
  },
} as any;

const WORKFLOW_ID = 'test.IdentityProbe@1.0.0';

describe('WorkflowRunner — stamped workflow identity', () => {
  let runner: WorkflowRunner;
  let hostStart: jest.Mock;
  let users: any[];
  const findUserById = jest.fn();
  const findUserByEmail = jest.fn();

  const systemContext: any = {
    modules: [],
    user: { _id: objectId('eeeeeeeeeeeeeeeeeeeeeeee'), email: 'system@example.test' },
    partner: { key: 'system-client' },
  };

  function startContext(overrides: Record<string, any> = {}): any {
    return {
      user: { _id: objectId(ALICE._id), email: ALICE.email },
      partner: { key: 'tenant-a' },
      ...overrides,
    };
  }

  function stampedIdentity(): any {
    expect(hostStart).toHaveBeenCalledTimes(1);
    return hostStart.mock.calls[0][2].__identity;
  }

  beforeEach(() => {
    users = [ALICE, RUNAS, BOB_DELETED];
    findUserById.mockReset().mockImplementation(async (id: string) => users.find((u) => u._id === id) || null);
    findUserByEmail.mockReset().mockImplementation(async (email: string) => users.find((u) => u.email === email) || null);
    setWorkflowIdentityLoaders({ findUserById, findUserByEmail });

    runner = new WorkflowRunner({ workflows: [yamlWorkflow] }, systemContext);
    hostStart = jest.fn(async () => 'instance-1');
    (runner as any).state.host = { startWorkflow: hostStart, registerWorkflow: jest.fn() };
    // Building the engine class is covered elsewhere; this suite is about the data.
    (runner as any).registerYamlWorkflowOnHost = jest.fn();
  });

  afterEach(() => resetWorkflowIdentityLoaders());

  it("stamps the start context's user id, email and client", async () => {
    await runner.startWorkflow(WORKFLOW_ID, '1.0.0', { input: {} }, startContext());

    expect(stampedIdentity()).toEqual({
      userId: ALICE._id,
      userEmail: ALICE.email,
      partnerKey: 'tenant-a',
    });
    // The caller is already authenticated: no lookup at start.
    expect(findUserByEmail).not.toHaveBeenCalled();
    expect(findUserById).not.toHaveBeenCalled();
  });

  it('resolves a runAs email to a user id once, at start', async () => {
    await runner.startWorkflow(WORKFLOW_ID, '1.0.0', {}, undefined, { userEmail: RUNAS.email });

    expect(findUserByEmail).toHaveBeenCalledTimes(1);
    expect(findUserByEmail).toHaveBeenCalledWith(RUNAS.email);
    expect(stampedIdentity()).toEqual({
      userId: RUNAS._id,
      userEmail: RUNAS.email,
      // No client in the override: the start context's client, as before.
      partnerKey: 'system-client',
    });
  });

  it("never pairs an override's email with the start context's user id", async () => {
    await runner.startWorkflow(WORKFLOW_ID, '1.0.0', {}, startContext(), { userEmail: RUNAS.email, partnerKey: 'tenant-b' });

    expect(stampedIdentity()).toEqual({
      userId: RUNAS._id,
      userEmail: RUNAS.email,
      partnerKey: 'tenant-b',
    });
  });

  it('keeps the start user when the override only names a client', async () => {
    await runner.startWorkflow(WORKFLOW_ID, '1.0.0', {}, startContext(), { partnerKey: 'tenant-b' });

    expect(stampedIdentity()).toEqual({
      userId: ALICE._id,
      userEmail: ALICE.email,
      partnerKey: 'tenant-b',
    });
    expect(findUserByEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['does not exist', 'nobody@example.test', 'USER_NOT_FOUND'],
    ['is deleted', BOB_DELETED.email, 'USER_DELETED'],
  ])('refuses to start when the runAs user %s, and creates no instance', async (_label, email, code) => {
    let caught: unknown;
    try {
      await runner.startWorkflow(WORKFLOW_ID, '1.0.0', {}, undefined, { userEmail: email });
    } catch (error) {
      caught = error;
    }

    expect(isWorkflowIdentityError(caught)).toBe(true);
    expect((caught as any).code).toBe(code);
    expect(hostStart).not.toHaveBeenCalled();
  });

  it('stamps no user when the start context has none', async () => {
    await runner.startWorkflow(WORKFLOW_ID, '1.0.0', {}, startContext({ user: null }));

    expect(stampedIdentity()).toEqual({
      userId: undefined,
      userEmail: undefined,
      partnerKey: 'tenant-a',
    });
  });
});

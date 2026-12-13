/**
 * What every start records: identity, origin, and the engine tenant.
 *
 * - YAML and code starts both carry `__identity { userId, userEmail, partnerKey }`
 *   and `__origin { kind, scheduleId?, parentInstanceId? }` in the engine data.
 * - The engine `tenantId` is the identity's client key, for both kinds. A
 *   scheduled run whose schedule names a client runs in that client, not in the
 *   runner's (system) client.
 */
const mockAmqHandlers: Record<string, (payload: any) => Promise<void>> = {};
jest.mock('../../../../../amq', () => ({
  onWorkflowEvent: jest.fn((name: string, handler: any) => { mockAmqHandlers[name] = handler; }),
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
  buildRunIdentity,
  normaliseRunOrigin,
  resolveRunOrigin,
  runTenantId,
  stampRunData,
} from '../runStamp';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';

const ALICE = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', email: 'alice@example.test', deleted: false };
const RUNAS = { _id: 'dddddddddddddddddddddddd', email: 'scheduled@example.test', deleted: false };

const objectId = (hex: string) => ({ toString: () => hex, toHexString: () => hex });

const yamlWorkflow: IWorkflow = {
  nameSpace: 'test',
  name: 'StampProbe',
  version: '1.0.0',
  category: 'workflow',
  workflowType: 'YAML',
  component: null,
  props: {
    nameSpace: 'test',
    name: 'StampProbe',
    version: '1.0.0',
    steps: [{ id: 'only', type: 'log', config: { message: 'hello' } }],
  },
} as any;

const codeWorkflow: IWorkflow = {
  nameSpace: 'test',
  name: 'CodeProbe',
  version: '1.0.0',
  category: 'workflow',
  component: jest.fn(),
} as any;

const YAML_ID = 'test.StampProbe@1.0.0';
const CODE_ID = 'test.CodeProbe@1.0.0';

describe('runStamp', () => {
  it('keeps only well-formed origins', () => {
    expect(normaliseRunOrigin({ kind: 'schedule', scheduleId: 's1', parentInstanceId: 'x' })).toEqual({ kind: 'schedule', scheduleId: 's1' });
    expect(normaliseRunOrigin({ kind: 'workflow', parentInstanceId: 'p1' })).toEqual({ kind: 'workflow', parentInstanceId: 'p1' });
    expect(normaliseRunOrigin({ kind: 'nonsense' })).toBeNull();
    expect(normaliseRunOrigin('manual')).toBeNull();
  });

  it('infers the origin when none is given', () => {
    expect(resolveRunOrigin(undefined, { context: {}, data: {} })).toEqual({ kind: 'manual' });
    expect(resolveRunOrigin(undefined, { data: { scheduleId: 'nightly', scheduledAt: '2026-12-01T00:00:00Z' } }))
      .toEqual({ kind: 'schedule', scheduleId: 'nightly' });
    expect(resolveRunOrigin(undefined, { data: { scheduleId: 'nightly' } })).toEqual({ kind: 'api' });
    expect(resolveRunOrigin(undefined, {})).toEqual({ kind: 'api' });
    expect(resolveRunOrigin({ kind: 'bus' }, { context: {} })).toEqual({ kind: 'bus' });
  });

  it('builds the identity wholly from the override or wholly from the context', () => {
    const context: any = { user: { _id: objectId(ALICE._id), email: ALICE.email }, partner: { key: 'tenant-a' } };
    expect(buildRunIdentity(context)).toEqual({ userId: ALICE._id, userEmail: ALICE.email, partnerKey: 'tenant-a' });
    expect(buildRunIdentity(context, { userId: RUNAS._id, partnerKey: 'tenant-b' })).toEqual({ userId: RUNAS._id, partnerKey: 'tenant-b' });
    expect(buildRunIdentity(context, { partnerKey: 'tenant-b' })).toEqual({ userId: ALICE._id, userEmail: ALICE.email, partnerKey: 'tenant-b' });
    expect(buildRunIdentity(null)).toEqual({});
  });

  it('takes the tenant from the identity\'s client', () => {
    expect(runTenantId({ partnerKey: 'tenant-a' })).toBe('tenant-a');
    expect(runTenantId({})).toBeUndefined();
  });

  it('stamps a copy, turns absent data into an object, and leaves non-object data alone', () => {
    const data = { a: 1 };
    const { data: stamped } = stampRunData(data, { userId: 'u' }, { kind: 'manual' });
    expect(stamped).toEqual({ a: 1, __identity: { userId: 'u' }, __origin: { kind: 'manual' } });
    expect(data).toEqual({ a: 1 });
    expect(stampRunData(undefined, {}, { kind: 'api' }).data).toEqual({ __identity: {}, __origin: { kind: 'api' } });
    expect(stampRunData([1, 2], {}, { kind: 'api' })).toEqual({ data: [1, 2], stamped: false });
  });
});

describe('WorkflowRunner — identity, origin and tenant on every start', () => {
  let runner: WorkflowRunner;
  let hostStart: jest.Mock;
  const findUserById = jest.fn();
  const findUserByEmail = jest.fn();

  const systemContext: any = {
    modules: [],
    user: { _id: objectId('eeeeeeeeeeeeeeeeeeeeeeee'), email: 'system@example.test' },
    partner: { key: 'system-client' },
  };

  const startContext = (): any => ({
    user: { _id: objectId(ALICE._id), email: ALICE.email },
    partner: { key: 'tenant-a' },
  });

  const lastStart = () => {
    expect(hostStart).toHaveBeenCalledTimes(1);
    const [id, version, data, tenantId] = hostStart.mock.calls[0];
    return { id, version, data, tenantId };
  };

  beforeEach(() => {
    const users = [ALICE, RUNAS];
    findUserById.mockReset().mockImplementation(async (id: string) => users.find((u) => u._id === id) || null);
    findUserByEmail.mockReset().mockImplementation(async (email: string) => users.find((u) => u.email === email) || null);
    setWorkflowIdentityLoaders({ findUserById, findUserByEmail });

    runner = new WorkflowRunner({ workflows: [yamlWorkflow, codeWorkflow] }, systemContext);
    hostStart = jest.fn(async () => 'instance-1');
    (runner as any).state.host = { startWorkflow: hostStart, registerWorkflow: jest.fn() };
    (runner as any).registerYamlWorkflowOnHost = jest.fn();
    (runner as any).trackInFlightInstance = jest.fn();
  });

  afterEach(() => resetWorkflowIdentityLoaders());

  describe('a YAML start', () => {
    it('by a person: their identity, origin manual, tenant their client', async () => {
      await runner.startWorkflow(YAML_ID, '1.0.0', { input: {} }, startContext());
      const { data, tenantId } = lastStart();
      expect(data.__identity).toEqual({ userId: ALICE._id, userEmail: ALICE.email, partnerKey: 'tenant-a' });
      expect(data.__origin).toEqual({ kind: 'manual' });
      expect(tenantId).toBe('tenant-a');
    });

    it('by a schedule naming a client: the schedule\'s user, origin schedule, tenant the schedule\'s client', async () => {
      await runner.startWorkflow(
        YAML_ID,
        '1.0.0',
        { scheduleId: 'nightly', scheduledAt: '2026-12-01T00:00:00Z', runCount: 1 },
        undefined,
        { userEmail: RUNAS.email, partnerKey: 'tenant-b' },
      );
      const { data, tenantId } = lastStart();
      expect(data.__identity).toEqual({ userId: RUNAS._id, userEmail: RUNAS.email, partnerKey: 'tenant-b' });
      expect(data.__origin).toEqual({ kind: 'schedule', scheduleId: 'nightly' });
      // Before, a scheduled run took the runner's (system) client as its tenant.
      expect(tenantId).toBe('tenant-b');
    });

    it('by another workflow: an explicit origin with the parent run', async () => {
      await runner.startWorkflow(YAML_ID, '1.0.0', {}, startContext(), undefined, { kind: 'workflow', parentInstanceId: 'parent-1' });
      expect(lastStart().data.__origin).toEqual({ kind: 'workflow', parentInstanceId: 'parent-1' });
    });
  });

  describe('a code start', () => {
    it('by a person: their identity, origin manual, tenant their client', async () => {
      await runner.startWorkflow(CODE_ID, '1.0.0', { payload: 42 }, startContext());
      const { id, version, data, tenantId } = lastStart();
      expect([id, version]).toEqual([CODE_ID, '1.0.0']);
      expect(data).toEqual({
        payload: 42,
        __identity: { userId: ALICE._id, userEmail: ALICE.email, partnerKey: 'tenant-a' },
        __origin: { kind: 'manual' },
        __authority: { shared: false, owners: [], starterSecrets: [], startedByRun: false },
      });
      expect(tenantId).toBe('tenant-a');
    });

    it('by a schedule: the run-as user resolved to an id, tenant the schedule\'s client', async () => {
      await runner.startWorkflow(
        CODE_ID,
        '1.0.0',
        { scheduleId: 'hourly', scheduledAt: '2026-12-01T00:00:00Z' },
        undefined,
        { userEmail: RUNAS.email, partnerKey: 'tenant-b' },
      );
      const { data, tenantId } = lastStart();
      expect(data.__identity).toEqual({ userId: RUNAS._id, userEmail: RUNAS.email, partnerKey: 'tenant-b' });
      expect(data.__origin).toEqual({ kind: 'schedule', scheduleId: 'hourly' });
      expect(tenantId).toBe('tenant-b');
    });

    it('still starts when the run-as user cannot be found, recording the email only', async () => {
      await runner.startWorkflow(CODE_ID, '1.0.0', {}, undefined, { userEmail: 'gone@example.test', partnerKey: 'tenant-b' });
      const { data, tenantId } = lastStart();
      expect(data.__identity).toEqual({ userEmail: 'gone@example.test', partnerKey: 'tenant-b' });
      expect(tenantId).toBe('tenant-b');
    });

    it('without a context: the runner\'s identity and origin api', async () => {
      await runner.startWorkflow(CODE_ID, '1.0.0', undefined);
      const { data, tenantId } = lastStart();
      expect(data.__identity).toEqual({ userId: 'eeeeeeeeeeeeeeeeeeeeeeee', userEmail: 'system@example.test', partnerKey: 'system-client' });
      expect(data.__origin).toEqual({ kind: 'api' });
      expect(tenantId).toBe('system-client');
    });

    it('does not change the caller\'s data object', async () => {
      const data = { payload: 1 };
      await runner.startWorkflow(CODE_ID, '1.0.0', data, startContext());
      expect(data).toEqual({ payload: 1 });
    });
  });

  it('records the in-process bus as the origin of a bus start', async () => {
    await (runner as any).setupAmqEventHandlers();
    await mockAmqHandlers.startWorkflow({ id: CODE_ID, version: '1.0.0', data: { when: 1 }, src: 'self' });
    expect(lastStart().data.__origin).toEqual({ kind: 'bus' });
  });
});

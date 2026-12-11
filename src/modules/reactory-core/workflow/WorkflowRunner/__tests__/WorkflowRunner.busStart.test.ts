/**
 * The in-process `startWorkflow` bus event starts platform-owned workflows only.
 *
 * The runner publishes the event itself for its auto-start workflows. A bus
 * start has no caller, so it must never start a user-owned definition, a
 * workflow that is not registered, or one that is hidden.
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

import amq from '../../../../../amq';
import logger from '../../../../../logging';
import { WorkflowRunner, IWorkflow } from '../WorkflowRunner';
import { busStartTarget, isPlatformOwnedWorkflow } from '../busStart';
import { DEV_WORKFLOWS_ENV } from '../../../workflows/dev/devWorkflowsFlag';

const codeWorkflow = (nameSpace: string, name: string, extra: Record<string, any> = {}): IWorkflow => ({
  nameSpace,
  name,
  version: '1.0.0',
  category: 'workflow',
  component: { id: `${nameSpace}.${name}@1.0.0` },
  ...extra,
}) as any;

const MODULE = codeWorkflow('core', 'Housekeeping');
const CATALOG = codeWorkflow('core', 'CatalogJob', { category: 'catalog' });
const OWNED = codeWorkflow('custom', 'Owned', { ownerId: 'a00000000000000000000001' });
const OWNED_BY_ACCESS = codeWorkflow('custom', 'Private', { access: { ownerId: 'a00000000000000000000001', visibility: 'private' } });
const USER_ORIGIN = codeWorkflow('custom', 'FromUser', { origin: 'user' });
const USER_NAMESPACE = codeWorkflow('user-a00000000000000000000001', 'Mine');
const DEV = codeWorkflow('reactory-dev', 'Tooling');

describe('busStart', () => {
  const registry = [MODULE, CATALOG, OWNED, OWNED_BY_ACCESS, USER_ORIGIN, USER_NAMESPACE, DEV] as any[];
  const previousDevFlag = process.env[DEV_WORKFLOWS_ENV];

  afterEach(() => {
    if (previousDevFlag === undefined) delete process.env[DEV_WORKFLOWS_ENV];
    else process.env[DEV_WORKFLOWS_ENV] = previousDevFlag;
  });

  it('treats module and catalog workflows as platform-owned', () => {
    expect(isPlatformOwnedWorkflow(MODULE as any)).toBe(true);
    expect(isPlatformOwnedWorkflow(CATALOG as any)).toBe(true);
  });

  it.each([
    ['an owner on the entry', OWNED],
    ['an owner in its access block', OWNED_BY_ACCESS],
    ['a user origin', USER_ORIGIN],
    ['a user namespace', USER_NAMESPACE],
  ])('does not treat a workflow with %s as platform-owned', (_label, workflow) => {
    expect(isPlatformOwnedWorkflow(workflow as any)).toBe(false);
  });

  it('finds the target by full id, bare name or class id, as the runner does', () => {
    expect(busStartTarget(registry, 'core.Housekeeping@1.0.0')).toBe(MODULE);
    expect(busStartTarget(registry, 'Housekeeping')).toBe(MODULE);
    expect(busStartTarget(registry, 'core.CatalogJob@1.0.0')).toBe(CATALOG);
  });

  it('has no target for unknown, user-owned or hidden workflows', () => {
    process.env[DEV_WORKFLOWS_ENV] = 'disabled';
    expect(busStartTarget(registry, 'core.Unknown@1.0.0')).toBeUndefined();
    expect(busStartTarget(registry, '')).toBeUndefined();
    expect(busStartTarget(registry, undefined as any)).toBeUndefined();
    expect(busStartTarget(registry, 'custom.Owned@1.0.0')).toBeUndefined();
    expect(busStartTarget(registry, 'Private')).toBeUndefined();
    expect(busStartTarget(registry, 'custom.FromUser@1.0.0')).toBeUndefined();
    expect(busStartTarget(registry, 'user-a00000000000000000000001.Mine@1.0.0')).toBeUndefined();
    expect(busStartTarget(registry, 'reactory-dev.Tooling@1.0.0')).toBeUndefined();
  });
});

describe('WorkflowRunner — the in-process startWorkflow event', () => {
  let runner: WorkflowRunner;
  let hostStart: jest.Mock;

  const systemContext: any = {
    modules: [],
    user: { _id: 'eeeeeeeeeeeeeeeeeeeeeeee', email: 'system@example.test' },
    partner: { key: 'system-client' },
  };

  const publish = (id: string) =>
    mockAmqHandlers.startWorkflow({ id, version: '1.0.0', data: { when: 1 }, src: 'self' });

  beforeEach(async () => {
    jest.clearAllMocks();
    runner = new WorkflowRunner({ workflows: [MODULE, OWNED, USER_NAMESPACE] }, systemContext);
    hostStart = jest.fn(async () => 'instance-1');
    (runner as any).state.host = { startWorkflow: hostStart, registerWorkflow: jest.fn() };
    (runner as any).trackInFlightInstance = jest.fn();
    await (runner as any).setupAmqEventHandlers();
  });

  it('starts a platform-owned workflow, recorded as a bus start', async () => {
    await publish('core.Housekeeping@1.0.0');
    expect(hostStart).toHaveBeenCalledTimes(1);
    const [id, , data] = hostStart.mock.calls[0];
    expect(id).toBe('core.Housekeeping@1.0.0');
    expect(data.__origin).toEqual({ kind: 'bus' });
    expect(amq.raiseWorkFlowEvent).toHaveBeenCalledWith('reactory.workflow.started:self', 'instance-1');
  });

  it.each([
    ['a user-owned workflow', 'custom.Owned@1.0.0'],
    ['a workflow in a user namespace', 'user-a00000000000000000000001.Mine@1.0.0'],
    ['a workflow that is not registered', 'core.Unknown@1.0.0'],
  ])('does not start %s', async (_label, id) => {
    await publish(id);
    expect(hostStart).not.toHaveBeenCalled();
    expect(amq.raiseWorkFlowEvent).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`Refused a bus start of ${id}`));
  });
});

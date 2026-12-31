/**
 * WP-32 end to end: a user authors a workflow through the workflow service
 * and it runs on a real engine host.
 *
 * Real: the runner, initialised the way the server does it, on a workflow-es
 * host with in-memory persistence; its user-owned definition loader over the
 * definition store (in-memory model); the workflow service and the access
 * service, called as GraphQL calls them; the schedule store (in-memory
 * model) and the scheduler with its real firing checks. The cron fires when
 * the test says so. The tests run in order, each on what the last left.
 *
 * - An author creates a draft through the service, publishes it and runs it
 *   as themselves.
 * - Another user cannot see or start it.
 * - Shared with a team, a member sees it, starts it and schedules it, and
 *   cannot change it or read its draft.
 * - Unshared, the member can no longer see or start it, and their schedule is
 *   disabled at its next firing by the existing firing check.
 * - Deleted, a schedule on it is disabled at its next firing the same way.
 */
const mockContextFactory = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

jest.mock('@reactory/server-modules/reactory-core/workflow/InstanceResourceManager', () => {
  const registry = new Map<string, any>();
  class InstanceResourceManager {
    constructor(_ns: string, _name: string, _version: string, private readonly instanceId: string) {}
    static register(id: string, manager: any) { registry.set(id, manager); }
    static forInstance(id: string) { return registry.get(id) || null; }
    static unregister(id: string) { registry.delete(id); }
    debug() { /* quiet */ }
    info() { /* quiet */ }
    warn() { /* quiet */ }
    error() { /* quiet */ }
    async close() { registry.delete(this.instanceId); }
  }
  return { __esModule: true, InstanceResourceManager };
});

jest.mock('node-cron', () => require('../../Scheduler/__tests__/support/fakes').fakeCron);
jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('@reactorynet/workflow-es-mongodb', () => ({
  MongoDBPersistence: jest.fn(() => ({ connect: jest.fn(), close: jest.fn() })),
}));
jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MemoryPersistenceProvider, WorkflowInstance } from '@reactorynet/workflow-es';
import { RecordNotFoundError } from '@reactory/server-core/exceptions';
import { WorkflowRunner } from '../WorkflowRunner';
import ReactoryWorkflowService from '../../../services/Workflow/ReactoryWorkflowService';
import { setOwnerSecretNameLookup } from '../../../services/Workflow/ownedSchedules';
import { setWorkflowSharingLookups } from '../../../services/Workflow/userDefinitionSharing';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../access/WorkflowAccessService';
import { clearWorkflowContextCache } from '../../YamlFlow/execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';
import { createInMemoryWorkflowDefinitionModel } from '../../definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import { WorkflowScheduler } from '../../Scheduler/Scheduler';
import { MongoScheduleStore } from '../../Scheduler/MongoScheduleStore';
import { resetScheduleOwnerLookups, setScheduleOwnerLookups } from '../../Scheduler/scheduleOwner';
import { createClock, FakeFileScheduleStore } from '../../Scheduler/__tests__/support/fakes';
import { createInMemorySchedulerLockModel, createInMemoryWorkflowScheduleModel } from '../../Scheduler/__tests__/support/inMemoryScheduleModels';
import { setUserWorkflowsSwitchLookup } from '../../definitions/userWorkflowsSwitch';

// User-owned workflows are on in every client of this suite (WP-62); the
// switch has its own tests in definitions/__tests__/userWorkflowsSwitch.test.ts.
beforeAll(() => setUserWorkflowsSwitchLookup(async () => true));
afterAll(() => setUserWorkflowsSwitchLookup(null));

jest.setTimeout(60000);

const COMPLETE = 2;
const TERMINATED = 3;

const CLIENT = {
  _id: 'ca8000000000000000000000',
  key: 'tenant-a',
  applicationRoles: ['USER', 'WORKFLOW_AUTHOR'],
  getSetting: (_name: string, defaultValue: any) => ({ data: defaultValue }),
};
const ORG = 'b80000000000000000000001';
const TEAM = 'b80000000000000000000002';
const membership = (roles: string[]) => ({
  clientId: CLIENT._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});
const user = (id: string, name: string, roles: string[]) => ({ _id: id, email: `${name}@example.test`, deleted: false, memberships: [membership(roles)] });
const AUTHOR = user('a80000000000000000000001', 'author', ['USER', 'WORKFLOW_AUTHOR']);
const MEMBER = user('a80000000000000000000002', 'member', ['USER']);
const STRANGER = user('a80000000000000000000003', 'stranger', ['USER']);
const USERS = [AUTHOR, MEMBER, STRANGER];
/** The team's members, from `Team.members`. */
const TEAM_MEMBERS = [AUTHOR._id, MEMBER._id];
const teamIdsOf = async (userId: string) => (TEAM_MEMBERS.includes(userId) ? [TEAM] : []);

const NAMESPACE = `user-${AUTHOR._id}`;
const GREETER = `${NAMESPACE}.Greeter@1.0.0`;

const greeterYaml = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: mark
    type: set_variable
    config:
      action: set
      key: greeting
      value: hello
`;

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe('a user-authored workflow on a real engine host', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wp32-engine-'));
  const previousEnv = { APP_DATA_ROOT: process.env.APP_DATA_ROOT, REACTORY_DATA: process.env.REACTORY_DATA };
  const definitionModel = createInMemoryWorkflowDefinitionModel() as any;
  const scheduleModel = createInMemoryWorkflowScheduleModel();
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 13, 9, 0, 0) + 1000 * tick++);
  const persistence = new MemoryPersistenceProvider();
  let runner: WorkflowRunner;
  let scheduler: WorkflowScheduler;
  /** The scheduler's clock. Each firing is a week after the last, so no slot repeats. */
  const clock = createClock(new Date('2026-12-14T09:00:10.000Z'));
  const fire = async (scheduleId: string) => {
    clock.advance(7 * 24 * 60 * 60 * 1000);
    await scheduler.getSchedule(scheduleId)?.task.fire();
  };
  const onScheduleDisabled = jest.fn(async () => undefined);

  const serviceFor = (caller: any): ReactoryWorkflowService => {
    const context: any = { user: caller, partner: CLIENT, log: jest.fn(), colors: { green: (t: string) => t } };
    context.getService = (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
      ? new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: teamIdsOf, findBusinessUnits: async () => [] }, context)
      : undefined);
    const service = new ReactoryWorkflowService({ scheduleStore: new MongoScheduleStore({ model: scheduleModel }) }, context);
    (service as any).workflowRunner = runner;
    return service;
  };
  const author = () => serviceFor(AUTHOR);
  const member = () => serviceFor(MEMBER);

  const finished = async (id: string): Promise<WorkflowInstance> => {
    let instance: WorkflowInstance | undefined;
    await waitFor(async () => {
      instance = await persistence.getWorkflowInstance(id);
      return !!instance && [COMPLETE, TERMINATED].includes(instance.status);
    }, 20000, `instance ${id} to finish`);
    return instance!;
  };

  const runsOf = async (): Promise<number> => (await (persistence as any).getRunnableInstances?.(new Date(8.64e15)) ?? []).length;
  const visibleNamespaces = async (service: ReactoryWorkflowService, scope = 'ALL') =>
    (await service.getWorkflows({ scope } as any, { page: 1, limit: 100 })).workflows.map((w: any) => w.nameSpace);

  beforeAll(async () => {
    process.env.APP_DATA_ROOT = dataRoot;
    delete process.env.REACTORY_DATA;
    mockContextFactory.mockImplementation(async () => ({ id: 'rebuilt-context', log: jest.fn() }));
    setWorkflowIdentityLoaders({
      findUserById: async (id: string) => (USERS.find((u) => u._id === id) as any) || null,
      findUserByEmail: async (email: string) => (USERS.find((u) => u.email === email) as any) || null,
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    setScheduleOwnerLookups({ findTeamIds: teamIdsOf, findBusinessUnits: async () => [] });
    setOwnerSecretNameLookup(async () => []);
    setWorkflowSharingLookups({
      findOrganizations: async (ids) => ids.filter((id) => id === ORG).map((id) => ({ id, activeClients: [CLIENT.key] })),
      findTeams: async (ids) => ids.filter((id) => id === TEAM).map((id) => ({ id, organizationId: ORG })),
    });
    clearWorkflowContextCache();

    runner = new WorkflowRunner(
      { workflows: [], userDefinitions: { model: definitionModel, now, syncIntervalMs: 0, catalogRoot: null } },
      { modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() } as any,
    );
    (runner as any).getPersistenceProvider = async () => persistence;
    await runner.initialize();

    // The scheduler the runner started reads the schedule folder; put one in
    // its place over the in-memory schedule store, with the real firing checks.
    await runner.getScheduler()?.stop();
    scheduler = new WorkflowScheduler(runner, {
      fileStore: new FakeFileScheduleStore(),
      databaseStore: new MongoScheduleStore({ model: scheduleModel, now: clock.now }),
      lockModel: createInMemorySchedulerLockModel(),
      onScheduleDisabled,
      syncIntervalMs: 0,
      now: clock.now,
      podId: 'pod-1',
    });
    (runner as any).scheduler = scheduler;
    await scheduler.initialize();
  });

  afterAll(async () => {
    await scheduler?.stop();
    await runner?.stop?.();
    resetWorkflowIdentityLoaders();
    resetScheduleOwnerLookups();
    setOwnerSecretNameLookup(null);
    setWorkflowSharingLookups(null);
    if (previousEnv.APP_DATA_ROOT === undefined) delete process.env.APP_DATA_ROOT;
    else process.env.APP_DATA_ROOT = previousEnv.APP_DATA_ROOT;
    if (previousEnv.REACTORY_DATA !== undefined) process.env.REACTORY_DATA = previousEnv.REACTORY_DATA;
    (fs as any).rmSync(dataRoot, { recursive: true, force: true });
  });

  it('lets an author create a draft, publish it and run it as themselves', async () => {
    const draft = await author().createUserWorkflow({ name: 'Greeter', yaml: greeterYaml });
    expect(draft).toMatchObject({ nameSpace: NAMESPACE, status: 'DRAFT', problems: [] });

    const published = await author().publishUserWorkflow(NAMESPACE, 'Greeter');
    expect(published).toMatchObject({ published: true, workflowId: GREETER, registered: true });
    expect(runner.getWorkflowWithId(GREETER)).toMatchObject({ origin: 'user', trustTier: 'restricted' });

    const started = await author().startWorkflow(GREETER, { input: {} } as any);
    const instance = await finished(started.id);
    expect(instance.status).toBe(COMPLETE);
    expect((instance.data as any).__identity).toMatchObject({ userId: AUTHOR._id, partnerKey: CLIENT.key });
    expect((instance.data as any).variables?.greeting ?? (instance.data as any).greeting).toBe('hello');
  });

  it('keeps it from another user, who can neither see nor start it', async () => {
    for (const caller of [MEMBER, STRANGER]) {
      const service = serviceFor(caller);
      expect(await visibleNamespaces(service)).not.toContain(NAMESPACE);
      expect((await service.getWorkflowYamlDefinition(NAMESPACE, 'Greeter')).loadStatus).toBe('NOT_FOUND');
      await expect(service.startWorkflow(GREETER, { input: {} } as any)).rejects.toThrow(/not registered/);
      await expect(service.getUserWorkflow(NAMESPACE, 'Greeter')).rejects.toBeInstanceOf(RecordNotFoundError);
    }
  });

  let memberSchedule: string;

  it('shared with a team, lets a member see, start and schedule it, never change it or read the draft', async () => {
    const shared = await author().setUserWorkflowAccess(NAMESPACE, 'Greeter', { visibility: 'SHARED', teams: [TEAM] });
    expect(shared.versions.map((v: any) => v.version)).toEqual(['1.0.0']);

    expect(await visibleNamespaces(member(), 'SHARED_WITH_ME')).toEqual([NAMESPACE]);
    expect(await visibleNamespaces(serviceFor(STRANGER))).not.toContain(NAMESPACE);
    expect((await member().getWorkflowYamlDefinition(NAMESPACE, 'Greeter')).loadStatus).toBe('SUCCESS');

    const started = await member().startWorkflow(GREETER, { input: {} } as any);
    const run = await finished(started.id);
    expect(run.status).toBe(COMPLETE);
    expect((run.data as any).__identity).toMatchObject({ userId: MEMBER._id, partnerKey: CLIENT.key });

    const schedule = await member().createWorkflowSchedule({
      name: 'Every Monday', workflow: { id: `${NAMESPACE}.Greeter` }, schedule: { cron: '0 9 * * 1' },
    } as any);
    expect(schedule).toMatchObject({ kind: 'PERSONAL', isMine: true, ownerId: MEMBER._id });
    memberSchedule = schedule.id;
    await fire(memberSchedule);
    const [stored] = scheduleModel.all().filter((doc: any) => String(doc._id) === memberSchedule.replace('db:', ''));
    expect(stored).toMatchObject({ runCount: 1, errorCount: 0, disabledReason: null });
    const scheduled = await finished(stored.lastInstanceId);
    expect(scheduled.status).toBe(COMPLETE);
    expect((scheduled.data as any).__identity).toMatchObject({ userId: MEMBER._id, partnerKey: CLIENT.key });
    expect((scheduled.data as any).__origin).toEqual({ kind: 'schedule', scheduleId: memberSchedule });

    // Never the draft, never a change: the same "not found" as a stranger gets.
    for (const attempt of [
      () => member().getUserWorkflow(NAMESPACE, 'Greeter'),
      () => member().saveUserWorkflowDraft(NAMESPACE, 'Greeter', { yaml: greeterYaml.replace('hello', 'changed') }),
      () => member().publishUserWorkflow(NAMESPACE, 'Greeter'),
      () => member().disableUserWorkflow(NAMESPACE, 'Greeter'),
      () => member().setUserWorkflowAccess(NAMESPACE, 'Greeter', { visibility: 'PRIVATE' }),
      () => member().deleteUserWorkflow(NAMESPACE, 'Greeter'),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(RecordNotFoundError);
    }
    expect((await author().getUserWorkflow(NAMESPACE, 'Greeter')).yaml).toBe(greeterYaml);
  });

  it('unshared, hides it from the member, refuses their start, and disables their schedule at its next firing', async () => {
    await author().setUserWorkflowAccess(NAMESPACE, 'Greeter', { visibility: 'PRIVATE' });

    expect(await visibleNamespaces(member())).not.toContain(NAMESPACE);
    await expect(member().startWorkflow(GREETER, { input: {} } as any)).rejects.toThrow(/not registered/);

    const before = scheduleModel.all().find((doc: any) => String(doc._id) === memberSchedule.replace('db:', ''));
    const runsBefore = before.runCount;
    await fire(memberSchedule);
    const after = scheduleModel.all().find((doc: any) => String(doc._id) === memberSchedule.replace('db:', ''));
    expect(after.runCount).toBe(runsBefore);
    expect(after.disabledReason).toMatch(/may no longer run/);
    expect(after.schedule.enabled).toBe(false);
    expect(onScheduleDisabled).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: memberSchedule, ownerId: MEMBER._id }));
  });

  it('deleted, disables a schedule on it at its next firing, and nothing runs', async () => {
    // The author's own schedule, while the workflow is still there.
    const own = await author().createWorkflowSchedule({
      name: 'Author weekly', workflow: { id: `${NAMESPACE}.Greeter` }, schedule: { cron: '0 9 * * 1' },
    } as any);
    expect(await author().deleteUserWorkflow(NAMESPACE, 'Greeter')).toMatchObject({ success: true });
    expect(await visibleNamespaces(author())).not.toContain(NAMESPACE);
    await expect(author().startWorkflow(GREETER, { input: {} } as any)).rejects.toThrow(/not registered/);

    await fire(own.id);
    const stored = scheduleModel.all().find((doc: any) => String(doc._id) === own.id.replace('db:', ''));
    expect(stored).toMatchObject({ runCount: 0, lastInstanceId: null });
    expect(stored.disabledReason).toBe(`The owner may no longer run workflow ${NAMESPACE}.Greeter: it was deleted`);
    expect(stored.schedule.enabled).toBe(false);
  });
});

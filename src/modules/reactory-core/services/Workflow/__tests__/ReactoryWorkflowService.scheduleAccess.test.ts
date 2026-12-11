/**
 * Who sees which schedules, and their settings, through ReactoryWorkflowService.
 *
 * A schedule is returned only to callers who may view the workflow it starts.
 * Its `properties` (and `runAs`) are returned only to callers the access
 * service's schedule rule allows: today, for schedules loaded from files, the
 * workflow administrators (ADMIN, WORKFLOW_ADMIN) of the caller's client and
 * holders of a platform role. Everyone else gets the schedule without them.
 *
 * The runner and scheduler are stand-ins; the access decisions are made by a
 * real `core.WorkflowAccessService`.
 */
const mockRunner: any = {};

jest.mock('../../../workflow/WorkflowRunner/WorkflowRunner', () => ({
  WorkflowRunner: { getInstance: jest.fn(() => mockRunner) },
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import ReactoryWorkflowService from '../ReactoryWorkflowService';
import { selectWorkflowByName } from '../workflowAccess';
import {
  scheduleAccessResource,
  scheduleTargetWorkflow,
  unversionedWorkflowIdParts,
  withoutAdminOnlySettings,
} from '../scheduleAccess';
import mongoose from 'mongoose';
import { toStoredSchedule } from '../../../workflow/Scheduler/MongoScheduleStore';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../workflow/access/WorkflowAccessService';

const CLIENT_A = { _id: 'ca0000000000000000000000', key: 'client-a' };
const CLIENT_B = { _id: 'cb0000000000000000000000', key: 'client-b' };

const membership = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});

const USER = { _id: 'a00000000000000000000001', email: 'user@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const OPERATOR = { _id: 'a00000000000000000000002', email: 'operator@example.test', memberships: [membership(CLIENT_A, ['USER', 'WORKFLOW_OPERATOR'])] };
const WORKFLOW_ADMIN = { _id: 'a00000000000000000000003', email: 'wfadmin@example.test', memberships: [membership(CLIENT_A, ['USER', 'WORKFLOW_ADMIN'])] };
const ADMIN = { _id: 'a00000000000000000000004', email: 'admin@example.test', memberships: [membership(CLIENT_A, ['USER', 'ADMIN'])] };
/** Administers workflows in client B only. */
const ADMIN_B = { _id: 'a00000000000000000000005', email: 'admin-b@example.test', memberships: [membership(CLIENT_B, ['USER', 'WORKFLOW_ADMIN'])] };
const SYSADMIN = { _id: 'a00000000000000000000006', email: 'root@example.test', roles: ['SYSADMIN'], memberships: [] as any[] };

const SECRET = { apiKey: 'sk-schedule-secret', endpoint: 'https://example.test/hook' };
const RUN_AS = { email: 'robot@example.test', partnerKey: 'client-a' };

/** A scheduler entry as `WorkflowScheduler` keeps it. */
const scheduled = (id: string, workflowId: string, extra: Record<string, any> = {}) => ({
  config: {
    id,
    name: `Schedule ${id}`,
    workflow: { id: workflowId },
    schedule: { cron: '0 * * * *', enabled: true },
    properties: { ...SECRET },
    runAs: { ...RUN_AS },
    ...extra,
  },
  task: { stop: jest.fn() },
  runCount: 2,
  errorCount: 0,
  isRunning: false,
});

/**
 * A database schedule as the scheduler holds it: the configuration and the
 * owner and client exactly as `MongoScheduleStore.toStoredSchedule` produces
 * them (its `workflow.id` is `nameSpace.name`, or `nameSpace.name@version`
 * when a version is pinned), plus the scheduler's run state.
 */
const databaseScheduled = (
  workflow: { nameSpace: string; name: string; version?: string },
  options: { ownerId?: string | null; client?: { _id: string; key: string } } = {},
) => {
  const client = options.client ?? CLIENT_A;
  const stored = toStoredSchedule({
    _id: new mongoose.Types.ObjectId(),
    name: `${workflow.name} from the database`,
    workflow,
    schedule: { cron: '0 * * * *', enabled: true },
    properties: { ...SECRET },
    ownerId: options.ownerId ? new mongoose.Types.ObjectId(options.ownerId) : null,
    clientId: new mongoose.Types.ObjectId(client._id),
    clientKey: client.key,
    revision: 1,
  } as any);
  return { ...stored, task: { stop: jest.fn() }, runCount: 0, errorCount: 0, isRunning: false };
};

describe('ReactoryWorkflowService: access to schedules', () => {
  let registry: any[];
  let entries: any[];

  const contextFor = (user: any, partner: any = CLIENT_A): any => {
    const context: any = {
      user,
      partner,
      log: jest.fn(),
      hasRole: () => true,
      colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
    };
    context.getService = (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
      ? new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [] }, context)
      : undefined);
    return context;
  };

  const serviceFor = (user: any, partner?: any) => new ReactoryWorkflowService({}, contextFor(user, partner));

  beforeEach(() => {
    registry = [
      { nameSpace: 'core', name: 'Open', version: '1.0.0', category: 'workflow', component: { id: 'core.Open@1.0.0' } },
      { nameSpace: 'core', name: 'Locked', version: '1.0.0', category: 'workflow', roles: ['ADMIN'], component: { id: 'core.Locked@1.0.0' } },
    ];
    entries = [
      scheduled('open-hourly', 'core.Open@1.0.0'),
      scheduled('locked-hourly', 'core.Locked@1.0.0'),
      scheduled('ghost-hourly', 'core.NotRegistered@1.0.0'),
      // Matched through nameSpace/name/version rather than the id.
      scheduled('open-by-name', 'Open', { workflow: { id: 'Open', nameSpace: 'core', name: 'Open', version: '1.0.0' } }),
    ];
    const byWorkflowId = (workflowId: string) => entries.filter((e) => e.config.workflow.id === workflowId);
    Object.assign(mockRunner, {
      isInitialized: () => true,
      initialize: jest.fn(),
      getRegisteredWorkflows: () => [...registry],
      getWorkflowByName: (nameSpace: string, name: string, version?: string) => selectWorkflowByName(registry, nameSpace, name, version),
      getWorkflowWithId: (id: string) => registry.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id),
      getAllWorkflowInstances: () => [],
      getConfiguration: () => undefined,
      getLifecycleManager: () => null,
      getScheduler: () => ({
        getSchedules: () => new Map(entries.map((e) => [e.config.id, e])),
        getSchedule: (id: string) => entries.find((e) => e.config.id === id),
        getSchedulesForWorkflow: byWorkflowId,
        filterSchedulesByWorkflowProperties: (nameSpace?: string, name?: string) => entries.filter((e) => {
          const [ns, rest] = String(e.config.workflow.id).split('.');
          const workflowName = rest?.split('@')[0];
          return (!nameSpace || ns === nameSpace) && (!name || workflowName === name);
        }),
      }),
    });
  });

  const everyPath = async (user: any, partner?: any) => {
    const service = serviceFor(user, partner);
    const list = (await service.getWorkflowSchedules({ page: 1, limit: 50 })).schedules as any[];
    const forOpen = await service.getWorkflowSchedulesForWorkflowId('core.Open@1.0.0');
    const forLocked = await service.getWorkflowSchedulesForWorkflowId('core.Locked@1.0.0');
    const filtered = (await service.filterSchedulesByWorkflowProperties('core', undefined, undefined, { page: 1, limit: 50 })).schedules as any[];
    const statusOpen = await service.getWorkflowStatus('core.Open@1.0.0');
    const statusLocked = await service.getWorkflowStatus('core.Locked@1.0.0');
    const statusGhost = await service.getWorkflowStatus('core.NotRegistered@1.0.0');
    const single = await service.getWorkflowSchedule('open-hourly');
    return { list, forOpen, forLocked, filtered, statusOpen, statusLocked, statusGhost, single };
  };

  /** Every schedule a path returned, as `{ id, properties, runAs }`, whatever its shape. */
  const settingsOf = (schedules: any[]) => schedules.map((s) => {
    const config = s.config ?? s;
    return { id: config.id, properties: config.properties ?? null, runAs: config.runAs ?? null };
  });

  const idsOf = (schedules: any[]) => schedules.map((s) => (s.config ?? s).id).sort();

  describe.each([
    ['an ordinary user', USER],
    ['a workflow operator', OPERATOR],
  ])('%s', (_label, caller) => {
    it('gets no properties or runAs through any path', async () => {
      const paths = await everyPath(caller);
      const all = [
        ...paths.list, ...paths.forOpen, ...paths.forLocked, ...paths.filtered,
        ...(paths.statusOpen.schedules ?? []), ...(paths.statusLocked.schedules ?? []), ...(paths.statusGhost.schedules ?? []),
        paths.single,
      ];
      expect(all.length).toBeGreaterThan(0);
      for (const schedule of settingsOf(all)) {
        expect(schedule.properties).toBeNull();
        expect(schedule.runAs).toBeNull();
      }
      expect(JSON.stringify(paths)).not.toContain('sk-schedule-secret');
      expect(JSON.stringify(paths)).not.toContain('robot@example.test');
    });

    it('gets no schedules of a workflow it may not view, or of an unregistered one', async () => {
      const paths = await everyPath(caller);
      expect(idsOf(paths.list)).toEqual(['open-by-name', 'open-hourly']);
      // The scheduler filters on the parsed `workflow.id`, which a bare name does not match.
      expect(idsOf(paths.filtered)).toEqual(['open-hourly']);
      expect(idsOf(paths.forOpen)).toEqual(['open-hourly']);
      expect(paths.forLocked).toEqual([]);
      expect(idsOf(paths.statusOpen.schedules ?? [])).toEqual(['open-hourly']);
      expect(paths.statusLocked.schedules).toEqual([]);
      expect(paths.statusGhost.schedules).toEqual([]);
    });

    it('gets "not found" for a single schedule of a workflow it may not view', async () => {
      await expect(serviceFor(caller).getWorkflowSchedule('locked-hourly')).rejects.toThrow('Workflow schedule locked-hourly not found');
      await expect(serviceFor(caller).getWorkflowSchedule('ghost-hourly')).rejects.toThrow('Workflow schedule ghost-hourly not found');
    });

    it('still sees the rest of a visible schedule', async () => {
      const [schedule] = await serviceFor(caller).getWorkflowSchedulesForWorkflowId('core.Open@1.0.0');
      expect(schedule).toMatchObject({
        id: 'open-hourly',
        name: 'Schedule open-hourly',
        workflow: { id: 'core.Open@1.0.0' },
        schedule: { cron: '0 * * * *', enabled: true },
        runCount: 2,
        enabled: true,
        properties: null,
      });
      expect(schedule).not.toHaveProperty('runAs');
    });
  });

  describe.each([
    ['a workflow admin of the client', WORKFLOW_ADMIN],
    ['an admin of the client', ADMIN],
    ['a platform administrator', SYSADMIN],
  ])('%s', (_label, caller) => {
    it('gets every schedule with its properties and runAs, through every path', async () => {
      const paths = await everyPath(caller);
      expect(idsOf(paths.list)).toEqual(['ghost-hourly', 'locked-hourly', 'open-by-name', 'open-hourly']);
      expect(idsOf(paths.forLocked)).toEqual(['locked-hourly']);
      expect(idsOf(paths.statusLocked.schedules ?? [])).toEqual(['locked-hourly']);
      expect(idsOf(paths.statusGhost.schedules ?? [])).toEqual(['ghost-hourly']);
      const all = [...paths.list, ...paths.forOpen, ...paths.forLocked, ...paths.filtered, ...(paths.statusOpen.schedules ?? []), paths.single];
      for (const schedule of settingsOf(all)) {
        expect(schedule.properties).toEqual(SECRET);
      }
      expect(settingsOf([...paths.forOpen, paths.single]).map((s) => s.runAs)).toEqual([RUN_AS, RUN_AS]);
    });
  });

  it('a workflow admin of another client sees unrestricted schedules but not locked ones of this client\'s locks', async () => {
    // File schedules belong to no client, so the schedule rule lets a workflow
    // admin of whichever client they act in see the settings. The workflow rule
    // still decides which schedules they see.
    const paths = await everyPath(ADMIN_B, CLIENT_B);
    expect(idsOf(paths.list)).toEqual(['ghost-hourly', 'locked-hourly', 'open-by-name', 'open-hourly']);
    expect(settingsOf(paths.forOpen)[0].properties).toEqual(SECRET);
  });

  it('a stored schedule of another client keeps its settings from a workflow admin of this client', async () => {
    entries.push(scheduled('owned', 'core.Open@1.0.0', { ownerId: USER._id, clientId: CLIENT_B._id }));
    const [, owned] = await serviceFor(WORKFLOW_ADMIN).getWorkflowSchedulesForWorkflowId('core.Open@1.0.0');
    // Not a database schedule, so not a personal one: listed like any platform
    // schedule, with the settings kept from a client it does not name.
    expect(owned).toMatchObject({ id: 'owned', properties: null, kind: 'PLATFORM', ownerId: null });
  });

  it('does not change the scheduler\'s own entries', async () => {
    await everyPath(USER);
    for (const entry of entries) {
      expect(entry.config.properties).toEqual(SECRET);
      expect(entry.config.runAs).toEqual(RUN_AS);
    }
  });

  it('counts only the visible schedules in the list pagination', async () => {
    const page = await serviceFor(USER).getWorkflowSchedules({ page: 1, limit: 1 });
    expect(page.pagination).toEqual({ page: 1, pages: 2, limit: 1, total: 2 });
    const filtered = await serviceFor(USER).filterSchedulesByWorkflowProperties('core', undefined, undefined, { page: 1, limit: 10 });
    expect(filtered.pagination.total).toBe(1);
  });

  it('an anonymous caller sees nothing', async () => {
    const service = serviceFor(null);
    expect((await service.getWorkflowSchedules()).schedules).toEqual([]);
    expect(await service.getWorkflowSchedulesForWorkflowId('core.Open@1.0.0')).toEqual([]);
  });
});

describe('ReactoryWorkflowService: the workflow a schedule starts, by id shape', () => {
  /** Version 1.0.0 is open; the newest, 2.0.0, is locked to administrators. */
  const registry = [
    { nameSpace: 'core', name: 'Sample', version: '1.0.0', category: 'workflow', component: { id: 'core.Sample@1.0.0' } },
    { nameSpace: 'core', name: 'Sample', version: '2.0.0', category: 'workflow', roles: ['ADMIN'], component: { id: 'core.Sample@2.0.0' } },
  ];
  let entries: any[];

  const contextFor = (user: any, partner: any = CLIENT_A): any => {
    const context: any = { user, partner, log: jest.fn(), hasRole: () => true, colors: { green: (t: string) => t } };
    context.getService = (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
      ? new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async (): Promise<string[]> => [], findBusinessUnits: async (): Promise<any[]> => [] }, context)
      : undefined);
    return context;
  };

  beforeEach(() => {
    entries = [];
    Object.assign(mockRunner, {
      isInitialized: () => true,
      initialize: jest.fn(),
      getRegisteredWorkflows: () => [...registry],
      getWorkflowByName: (nameSpace: string, name: string, version?: string) => selectWorkflowByName(registry, nameSpace, name, version),
      getWorkflowWithId: (id: string) => registry.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id),
      getScheduler: () => ({
        getSchedules: () => new Map(entries.map((e) => [e.config.id, e])),
        getSchedule: (id: string) => entries.find((e) => e.config.id === id),
      }),
    });
  });

  /** The ids of the schedules `user` is listed, and whether each came with its properties. */
  const listed = async (user: any, partner?: any) => {
    const service = new ReactoryWorkflowService({}, contextFor(user, partner));
    const { schedules } = await service.getWorkflowSchedules({ page: 1, limit: 50 });
    return Object.fromEntries((schedules as any[]).map((s) => [s.id, s.properties !== null]));
  };

  it.each([
    ['a full versioned id', { id: 'core.Sample@1.0.0' }, true],
    ['a bare name', { id: 'Sample' }, true],
    ['nameSpace.name with the version pinned and no name field', { id: 'core.Sample', nameSpace: 'core', version: '1.0.0' }, true],
    ['nameSpace.name with nothing else: the newest version, locked', { id: 'core.Sample' }, false],
    ['nameSpace.name pinned to the locked newest version', { id: 'core.Sample', version: '2.0.0' }, false],
    ['nameSpace.name pinned to a version that is not registered', { id: 'core.Sample', version: '9.9.9' }, false],
    ['a workflow that is not registered', { id: 'core.Missing' }, false],
  ])('%s: an operator sees it only when it resolves to a workflow it may view', async (_label, workflow, visible) => {
    entries = [scheduled('s', 'unused', { workflow })];
    expect(await listed(OPERATOR)).toEqual(visible ? { s: false } : {});
    // A workflow admin sees it in every case, with its properties.
    expect(await listed(WORKFLOW_ADMIN)).toEqual({ s: true });
  });

  it('resolves a database schedule without a pinned version to the newest registered version', async () => {
    const unpinned = databaseScheduled({ nameSpace: 'core', name: 'Sample' });
    const pinned = databaseScheduled({ nameSpace: 'core', name: 'Sample', version: '1.0.0' });
    expect(unpinned.config.workflow.id).toBe('core.Sample');
    expect(pinned.config.workflow.id).toBe('core.Sample@1.0.0');
    entries = [unpinned, pinned];

    // The newest version is locked, so an operator sees only the pinned one.
    expect(await listed(OPERATOR)).toEqual({ [pinned.config.id]: false });
    expect(await listed(WORKFLOW_ADMIN)).toEqual({ [unpinned.config.id]: true, [pinned.config.id]: true });
  });

  it('keeps a database schedule unpinned to an open workflow visible to an operator', async () => {
    registry.splice(1, 1);
    try {
      const unpinned = databaseScheduled({ nameSpace: 'core', name: 'Sample' });
      entries = [unpinned];
      expect(await listed(OPERATOR)).toEqual({ [unpinned.config.id]: false });
    } finally {
      registry.push({ nameSpace: 'core', name: 'Sample', version: '2.0.0', category: 'workflow', roles: ['ADMIN'], component: { id: 'core.Sample@2.0.0' } });
    }
  });

  it('shows an owned database schedule, with its settings, only to its owner and the workflow admins of its client', async () => {
    const ownedInA = databaseScheduled({ nameSpace: 'core', name: 'Sample', version: '1.0.0' }, { ownerId: USER._id });
    const ownedInB = databaseScheduled({ nameSpace: 'core', name: 'Sample', version: '1.0.0' }, { ownerId: ADMIN_B._id, client: CLIENT_B });
    entries = [ownedInA, ownedInB];

    // The owner sees their own schedule with its settings, and not another one.
    expect(await listed(USER)).toEqual({ [ownedInA.config.id]: true });
    // Another user of the client, an operator included, does not learn it exists.
    expect(await listed(OPERATOR)).toEqual({});
    // A workflow admin sees their own client's schedule only.
    expect(await listed(WORKFLOW_ADMIN)).toEqual({ [ownedInA.config.id]: true });
    expect(await listed(ADMIN_B, CLIENT_B)).toEqual({ [ownedInB.config.id]: true });
  });
});

describe('scheduleAccess helpers', () => {
  it('describes a file schedule as a schedule with no owner and no client', () => {
    expect(scheduleAccessResource(scheduled('s1', 'core.Open@1.0.0'))).toEqual({ kind: 'schedule', id: 's1', ownerId: null, clientId: null });
    expect(scheduleAccessResource({ id: 's2', ownerId: 'u1', clientId: 'c1' })).toEqual({ kind: 'schedule', id: 's2', ownerId: 'u1', clientId: 'c1' });
  });

  it('describes a database schedule with the owner and client the scheduler entry carries', () => {
    const entry = databaseScheduled({ nameSpace: 'core', name: 'Open' }, { ownerId: USER._id });
    expect(scheduleAccessResource(entry)).toEqual({ kind: 'schedule', id: entry.config.id, ownerId: USER._id, clientId: CLIENT_A._id });
  });

  it('reads nameSpace and name from an unversioned id only', () => {
    expect(unversionedWorkflowIdParts('core.Sample')).toEqual({ nameSpace: 'core', name: 'Sample' });
    expect(unversionedWorkflowIdParts('reactory-dev.Some.Name')).toEqual({ nameSpace: 'reactory-dev', name: 'Some.Name' });
    expect(unversionedWorkflowIdParts('core.Sample@1.0.0')).toBeNull();
    expect(unversionedWorkflowIdParts('Sample')).toBeNull();
    expect(unversionedWorkflowIdParts('.Sample')).toBeNull();
    expect(unversionedWorkflowIdParts('core.')).toBeNull();
    expect(unversionedWorkflowIdParts(null)).toBeNull();
  });

  it('finds the target of an unversioned id: the pinned version, else the newest', () => {
    const registry = [
      { nameSpace: 'core', name: 'Open', version: '1.0.0' },
      { nameSpace: 'core', name: 'Open', version: '2.0.0' },
    ];
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'core.Open' } })?.version).toBe('2.0.0');
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'core.Open', version: '1.0.0' } })?.version).toBe('1.0.0');
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'core.Open', nameSpace: 'core', version: '1.0.0' } })?.version).toBe('1.0.0');
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'core.Open', version: '3.0.0' } })).toBeUndefined();
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'core.Missing' } })).toBeUndefined();
  });

  it('finds the target workflow by id, by bare name, and by nameSpace and name', () => {
    const registry = [
      { nameSpace: 'core', name: 'Open', version: '1.0.0' },
      { nameSpace: 'core', name: 'Open', version: '2.0.0' },
    ];
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'core.Open@2.0.0' } })?.version).toBe('2.0.0');
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'x', nameSpace: 'core', name: 'Open' } })?.version).toBe('2.0.0');
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'Open' } })?.version).toBe('1.0.0');
    expect(scheduleTargetWorkflow(registry, { workflow: { id: 'core.Missing@1.0.0' } })).toBeUndefined();
    expect(scheduleTargetWorkflow(registry, {})).toBeUndefined();
  });

  it('removes the settings from both shapes without touching the original', () => {
    const entry = scheduled('s1', 'core.Open@1.0.0');
    const redacted = withoutAdminOnlySettings(entry);
    expect(redacted.config.properties).toBeNull();
    expect(redacted.config).not.toHaveProperty('runAs');
    expect(redacted.task).toBe(entry.task);
    expect(entry.config.properties).toEqual(SECRET);

    const flat = withoutAdminOnlySettings({ id: 's1', properties: { a: 1 }, runAs: RUN_AS, name: 'n' });
    expect(flat).toEqual({ id: 's1', name: 'n', properties: null });
  });
});

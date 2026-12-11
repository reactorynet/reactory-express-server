/**
 * The `/workflow` REST router: sign-in, roles, and the workflow service's checks.
 *
 * The router is driven end to end over HTTP: passport's `jwt` strategy (a test
 * strategy with the same contract as the server's), the real
 * `ReactoryWorkflowService` and `WorkflowAccessService`, a real lifecycle
 * manager over a MongoDB-shaped provider, and a real `WorkflowRunner` whose
 * engine host is a stub. Only the scheduler and the configuration manager are
 * stand-ins.
 *
 * Callers, in client A unless named otherwise:
 * - Alice and Bob: ordinary users;
 * - an operator (WORKFLOW_OPERATOR);
 * - a workflow administrator (WORKFLOW_ADMIN);
 * - an administrator of client B.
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

import express from 'express';
import request from 'supertest';
import passport from 'passport';
import jwt from 'jsonwebtoken';
import { Strategy as JwtStrategy, ExtractJwt } from 'passport-jwt';
import WorkflowRouter, { REST_START_ORIGIN, WORKFLOW_SERVICE_ID } from '../Workflow';
import { isSignedInUser, WORKFLOW_ROUTE_ROLES } from '../workflowRouteAccess';
import ReactoryWorkflowService from '../../../services/Workflow/ReactoryWorkflowService';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../workflow/access/WorkflowAccessService';
import { WorkflowRunner } from '../../../workflow/WorkflowRunner/WorkflowRunner';
import { WorkflowLifecycleManager } from '../../../workflow/LifecycleManager/LifecycleManager';
import { fakeMongoInstanceProvider, IFakeInstanceDoc } from '../../../workflow/LifecycleManager/__tests__/support/fakeMongoInstanceProvider';
import { MongoScheduleStore } from '../../../workflow/Scheduler/MongoScheduleStore';
import { createInMemoryWorkflowScheduleModel } from '../../../workflow/Scheduler/__tests__/support/inMemoryScheduleModels';
import { storedAsEntry } from '../../../services/Workflow/ownedSchedules';

const SECRET = 'workflow-route-test-secret';

const CLIENT_A = { _id: 'ca0000000000000000000000', key: 'client-a' };
const CLIENT_B = { _id: 'cb0000000000000000000000', key: 'client-b' };

const membership = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});

const ALICE = { _id: 'a00000000000000000000001', email: 'alice@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const BOB = { _id: 'a00000000000000000000002', email: 'bob@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const OPERATOR = { _id: 'a00000000000000000000003', email: 'operator@example.test', memberships: [membership(CLIENT_A, ['USER', 'WORKFLOW_OPERATOR'])] };
const WF_ADMIN = { _id: 'a00000000000000000000004', email: 'wf-admin@example.test', memberships: [membership(CLIENT_A, ['USER', 'WORKFLOW_ADMIN'])] };
const ADMIN_B = { _id: 'a00000000000000000000005', email: 'admin-b@example.test', memberships: [membership(CLIENT_B, ['USER', 'ADMIN', 'WORKFLOW_ADMIN'])] };
const SYSTEM = { _id: 'eeeeeeeeeeeeeeeeeeeeeeee', email: 'system@example.test', memberships: [] as any[] };
const USERS = [ALICE, BOB, OPERATOR, WF_ADMIN, ADMIN_B];

const identity = (user: { _id: string; email: string }, client = CLIENT_A) => ({ userId: user._id, userEmail: user.email, partnerKey: client.key });

const run = (id: string, data: Record<string, any>): IFakeInstanceDoc => ({
  _id: id,
  workflowDefinitionId: 'core.Sample@1.0.0',
  version: '1.0.0',
  status: 1,
  createTime: new Date(Date.UTC(2026, 11, 1, 12, 0)),
  tenantId: 'client-a',
  data,
  executionPointers: [],
});

const RUNS: IFakeInstanceDoc[] = [
  run('run-alice', { inputs: { note: 'alice-input' }, __identity: identity(ALICE) }),
  run('run-bob', { inputs: { note: 'bob-input' }, __identity: identity(BOB) }),
];

const REGISTRY = [
  { nameSpace: 'core', name: 'Sample', version: '1.0.0', category: 'workflow', component: { id: 'core.Sample@1.0.0' } },
  { nameSpace: 'core', name: 'Locked', version: '1.0.0', category: 'workflow', roles: ['WORKFLOW_ADMIN'], component: { id: 'core.Locked@1.0.0' } },
];

const SCHEDULE = {
  config: {
    id: 'nightly',
    name: 'Nightly',
    workflow: { id: 'core.Sample', nameSpace: 'core', version: '1.0.0' },
    schedule: { cron: '0 0 * * *', enabled: true },
    properties: {},
  },
  runCount: 0,
};

/** Every route, with a request that reaches its handler. */
const ROUTES: Array<[method: 'get' | 'post' | 'put' | 'delete', path: string]> = [
  ['get', '/status'],
  ['get', '/workflows'],
  ['get', '/workflows/core/Sample'],
  ['post', '/start/core.Sample@1.0.0'],
  ['get', '/instance/run-alice'],
  ['post', '/instance/run-alice/pause'],
  ['post', '/instance/run-alice/resume'],
  ['delete', '/instance/run-alice'],
  ['get', '/schedules'],
  ['post', '/schedules'],
  ['post', '/schedules/reload'],
  ['get', '/schedules/nightly'],
  ['put', '/schedules/nightly'],
  ['delete', '/schedules/nightly'],
  ['post', '/schedules/nightly/start'],
  ['post', '/schedules/nightly/stop'],
  ['get', '/audit'],
  ['get', '/metrics'],
  ['get', '/configs'],
];

/** The routes for workflow administrators only, and those for administrators and operators. */
const ADMIN_ROUTES = ROUTES.filter(([, path]) => path.startsWith('/schedules') || path === '/audit' || path === '/configs')
  .filter(([method, path]) => !(method === 'get' && (path === '/schedules' || path === '/schedules/nightly')));
const MONITOR_ROUTES: typeof ROUTES = [['get', '/status'], ['get', '/metrics'], ['get', '/schedules'], ['get', '/schedules/nightly']];
const CONTROL_ROUTES: typeof ROUTES = [['post', '/instance/run-alice/pause'], ['post', '/instance/run-alice/resume'], ['delete', '/instance/run-alice']];

describe('/workflow REST router', () => {
  let app: express.Express;
  let runner: WorkflowRunner;
  let lifecycleManager: WorkflowLifecycleManager;
  let hostStart: jest.Mock;
  let scheduler: any;
  /** The schedules the scheduler stand-in holds, by id. */
  let heldSchedules: Map<string, any>;
  /** Database schedules, on the in-memory model. */
  let scheduleModel: ReturnType<typeof createInMemoryWorkflowScheduleModel>;
  let scheduleStore: MongoScheduleStore;

  const contextFor = (partner: any): any => {
    const context: any = {
      user: null,
      partner,
      log: jest.fn(),
      colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
      hasRole(role: string) {
        return (this.user?.memberships || []).some((m: any) =>
          m.enabled !== false && String(m.clientId) === String(this.partner?._id) && (m.roles || []).includes(role));
      },
    };
    context.getService = (id: string) => {
      if (id === WORKFLOW_ACCESS_SERVICE_ID) {
        return new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [] }, context);
      }
      if (id === WORKFLOW_SERVICE_ID) return new ReactoryWorkflowService({ scheduleStore }, context);
      return undefined;
    };
    return context;
  };

  const token = (userId: string, secret = SECRET) => jwt.sign({ userId }, secret, { expiresIn: '1h' });

  const call = (method: string, path: string, user?: { _id: string } | null, client = CLIENT_A) => {
    const req = (request(app) as any)[method](`/workflow${path}`).set('x-test-client', client.key);
    return user ? req.set('Authorization', `Bearer ${token(user._id)}`) : req;
  };

  beforeAll(() => {
    // The server's `jwt` strategy, reduced to its contract: the anonymous token
    // (userId "-1") yields a guest user; a known user is put on the request and
    // on its context; anything else fails.
    passport.use('jwt', new JwtStrategy({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: SECRET,
      passReqToCallback: true,
    }, (req: any, payload: any, done: any) => {
      if (payload.userId === '-1') return done(null, { _id: 'ANON', id: -1, roles: ['ANON'], memberships: [], anon: true });
      const user = USERS.find((u) => u._id === payload.userId);
      if (!user) return done(null, false);
      req.context.user = user;
      return done(null, user);
    }));
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    lifecycleManager = new WorkflowLifecycleManager();
    lifecycleManager.setPersistence(fakeMongoInstanceProvider(RUNS));

    runner = new WorkflowRunner({ workflows: REGISTRY.map((w) => ({ ...w })) } as any, {
      modules: [], user: SYSTEM, partner: { key: 'system-client' },
    } as any);
    hostStart = jest.fn(async () => 'instance-new');
    (runner as any).state.host = { startWorkflow: hostStart, registerWorkflow: jest.fn() };
    (runner as any).trackInFlightInstance = jest.fn();

    heldSchedules = new Map<string, any>([['nightly', SCHEDULE]]);
    scheduleModel = createInMemoryWorkflowScheduleModel();
    scheduleStore = new MongoScheduleStore({ model: scheduleModel });
    scheduler = {
      getSchedules: jest.fn(() => new Map(heldSchedules)),
      getSchedule: jest.fn((id: string) => heldSchedules.get(id)),
      refreshDatabaseSchedule: jest.fn(async (id: string) => heldSchedules.get(id)),
      getSchedulesForWorkflow: jest.fn(() => []),
      getStats: jest.fn(() => ({ activeSchedules: 1, totalSchedules: 1, totalRuns: 0, totalErrors: 0 })),
      startSchedule: jest.fn(async () => undefined),
      stopSchedule: jest.fn(async () => undefined),
      reloadSchedules: jest.fn(async () => undefined),
      removeSchedule: jest.fn(async () => undefined),
    };

    Object.assign(runner as any, {
      isInitialized: () => true,
      initialize: jest.fn(),
      getLifecycleManager: () => lifecycleManager,
      getScheduler: () => scheduler,
      getWorkflowInstance: (): any => undefined,
      getAllErrorStats: () => new Map([['core.Sample@1.0.0', { count: 2, lastError: 'boom' }]]),
      getConfigurationStats: () => ({ totalConfigurations: 1 }),
      getSecurityStats: () => ({ authenticatedRequests: 0, unauthorizedAttempts: 0, permissionDenials: 0, activePermissions: [], securityEvents: [] }),
      getConfigurationManager: () => ({
        getAllConfigurations: () => new Map([['core.Sample@1.0.0', { workflowId: 'core.Sample', version: '1.0.0' }]]),
        validateConfiguration: () => ({ isValid: true, errors: [], warnings: [] }),
      }),
      pauseWorkflowInstance: jest.fn(async () => undefined),
      resumeWorkflowInstance: jest.fn(async () => undefined),
      cancelWorkflowInstance: jest.fn(async () => undefined),
    });
    jest.spyOn(WorkflowRunner, 'getInstance').mockReturnValue(runner);

    app = express();
    app.use(express.json());
    // What the server's context and client middleware do before any route.
    app.use((req: any, _res, next) => {
      const partner = req.headers['x-test-client'] === CLIENT_B.key ? CLIENT_B : CLIENT_A;
      req.partner = partner;
      req.context = contextFor(partner);
      next();
    });
    app.use('/workflow', WorkflowRouter);
  });

  afterEach(async () => {
    await lifecycleManager.stop();
  });

  describe('sign-in', () => {
    it('covers every route the router declares', () => {
      const declared = (WorkflowRouter as any).stack
        .filter((layer: any) => layer.route)
        .flatMap((layer: any) => Object.keys(layer.route.methods).map((method) => `${method} ${layer.route.path}`))
        .sort();
      const tested = ROUTES.map(([method, path]) => `${method} ${path
        .replace('/workflows/core/Sample', '/workflows/:nameSpace/:name')
        .replace('/start/core.Sample@1.0.0', '/start/:workflowId')
        .replace('/instance/run-alice', '/instance/:instanceId')
        .replace(/\/schedules\/nightly/, '/schedules/:scheduleId')}`).sort();
      expect(tested).toEqual(declared);
    });

    const anonymousCallers: Array<[string, (req: request.Test) => request.Test]> = [
      ['no token', (req) => req],
      ['the anonymous token', (req) => req.set('Authorization', `Bearer ${token('-1')}`)],
      ['a token signed with another key', (req) => req.set('Authorization', `Bearer ${token(ALICE._id, 'another-key')}`)],
      ['an expired token', (req) => req.set('Authorization', `Bearer ${jwt.sign({ userId: ALICE._id, exp: Math.floor(Date.now() / 1000) - 60 }, SECRET)}`)],
      ['a token for an unknown user', (req) => req.set('Authorization', `Bearer ${token('a0000000000000000000ffff')}`)],
    ];

    describe.each(anonymousCallers)('with %s', (_label, authenticate) => {
      it.each(ROUTES)('refuses %s %s with 401', async (method, path) => {
        const res = await authenticate(call(method, path));
        expect(res.status).toBe(401);
        expect(res.body.error).toBe('Unauthorized');
        expect(hostStart).not.toHaveBeenCalled();
        expect(scheduler.startSchedule).not.toHaveBeenCalled();
        expect(scheduler.stopSchedule).not.toHaveBeenCalled();
        expect(scheduler.reloadSchedules).not.toHaveBeenCalled();
      });
    });

    it('does not take the guest user for a signed-in one', () => {
      expect(isSignedInUser({ _id: 'ANON', id: -1, anon: true })).toBe(false);
      expect(isSignedInUser({ id: -1 })).toBe(false);
      expect(isSignedInUser({ id: '-1' })).toBe(false);
      expect(isSignedInUser({})).toBe(false);
      expect(isSignedInUser(null)).toBe(false);
      expect(isSignedInUser(ALICE)).toBe(true);
    });
  });

  describe('roles, as the GraphQL resolver has them', () => {
    it('names the same role sets as WorkflowResolver', () => {
      expect(WORKFLOW_ROUTE_ROLES.user).toEqual(['USER']);
      expect(WORKFLOW_ROUTE_ROLES.monitor).toEqual(['ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR']);
      expect(WORKFLOW_ROUTE_ROLES.controlRun).toEqual(['WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR']);
      expect(WORKFLOW_ROUTE_ROLES.admin).toEqual(['ADMIN', 'WORKFLOW_ADMIN']);
    });

    it.each([...ADMIN_ROUTES, ...MONITOR_ROUTES, ...CONTROL_ROUTES])('refuses an ordinary user %s %s with 403', async (method, path) => {
      const res = await call(method, path, ALICE);
      expect(res.status).toBe(403);
      expect(scheduler.startSchedule).not.toHaveBeenCalled();
      expect(scheduler.stopSchedule).not.toHaveBeenCalled();
      expect(scheduler.reloadSchedules).not.toHaveBeenCalled();
      expect((runner as any).pauseWorkflowInstance).not.toHaveBeenCalled();
      expect((runner as any).resumeWorkflowInstance).not.toHaveBeenCalled();
      expect((runner as any).cancelWorkflowInstance).not.toHaveBeenCalled();
    });

    it.each(ADMIN_ROUTES)('refuses an operator %s %s with 403', async (method, path) => {
      expect((await call(method, path, OPERATOR)).status).toBe(403);
    });

    it.each(MONITOR_ROUTES)('lets an operator %s %s', async (method, path) => {
      expect((await call(method, path, OPERATOR)).status).toBe(200);
    });

    it('checks roles in the client the caller acts in', async () => {
      // An administrator of client B has no role in client A.
      expect((await call('get', '/audit', ADMIN_B, CLIENT_A)).status).toBe(403);
      expect((await call('get', '/audit', ADMIN_B, CLIENT_B)).status).toBe(200);
    });
  });

  describe('workflows', () => {
    it('lists to an ordinary user only the workflows they may see', async () => {
      const res = await call('get', '/workflows', ALICE);
      expect(res.status).toBe(200);
      expect(res.body.workflows.map((w: any) => `${w.nameSpace}.${w.name}`)).toEqual(['core.Sample']);
      expect(res.body.stats).toEqual({ total: 1 });
    });

    it('lists the role-locked workflow to a workflow administrator', async () => {
      const res = await call('get', '/workflows', WF_ADMIN);
      expect(res.body.workflows.map((w: any) => `${w.nameSpace}.${w.name}`).sort()).toEqual(['core.Locked', 'core.Sample']);
    });

    it('answers for a workflow the caller may not see as for an unknown one', async () => {
      const locked = await call('get', '/workflows/core/Locked', ALICE);
      const unknown = await call('get', '/workflows/core/Nothing', ALICE);
      expect(locked.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect((await call('get', '/workflows/core/Locked', WF_ADMIN)).status).toBe(200);
      expect((await call('get', '/workflows/core/Sample', ALICE)).body.fullId).toBe('core.Sample@1.0.0');
    });
  });

  describe('starting a workflow', () => {
    it('does not let an ordinary user start a role-locked workflow', async () => {
      const res = await call('post', '/start/core.Locked@1.0.0', ALICE).send({});
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Workflow not registered: id="core.Locked@1.0.0" version="1.0.0"');
      expect(hostStart).not.toHaveBeenCalled();
    });

    it('lets a workflow administrator start it', async () => {
      const res = await call('post', '/start/core.Locked@1.0.0', WF_ADMIN).send({});
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ instanceId: 'instance-new', workflowId: 'core.Locked@1.0.0', version: '1.0.0', status: 'started' });
      expect(hostStart).toHaveBeenCalledTimes(1);
    });

    it('records the start as an API start by the caller, never as a schedule or the system', async () => {
      const res = await call('post', '/start/core.Sample@1.0.0', ALICE).send({
        payload: 42,
        scheduleId: 'nightly',
        scheduledAt: '2026-12-01T00:00:00Z',
        __origin: { kind: 'schedule', scheduleId: 'nightly' },
        __identity: { userId: SYSTEM._id, userEmail: SYSTEM.email, partnerKey: 'system-client' },
      });
      expect(res.status).toBe(201);
      expect(hostStart).toHaveBeenCalledTimes(1);
      const [id, version, data, tenantId] = hostStart.mock.calls[0];
      expect([id, version]).toEqual(['core.Sample@1.0.0', '1.0.0']);
      expect(data.__origin).toEqual({ kind: 'api' });
      expect(data.__identity).toEqual(identity(ALICE));
      expect(tenantId).toBe('client-a');
      expect(data.payload).toBe(42);
      expect(REST_START_ORIGIN).toEqual({ kind: 'api' });
    });

    it('adds a separately given version to the id', async () => {
      await call('post', '/start/core.Sample?version=1.0.0', ALICE).send({});
      expect(hostStart.mock.calls[0].slice(0, 2)).toEqual(['core.Sample@1.0.0', '1.0.0']);
    });
  });

  describe('runs', () => {
    it('lets a user read their own run but not another user\'s', async () => {
      const own = await call('get', '/instance/run-alice', ALICE);
      expect(own.status).toBe(200);
      expect(own.body.id).toBe('run-alice');

      const other = await call('get', '/instance/run-bob', ALICE);
      const unknown = await call('get', '/instance/run-nobody', ALICE);
      expect(other.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(other.body.message).toBe(unknown.body.message.replace('run-nobody', 'run-bob'));
    });

    it('lets an operator and a workflow administrator of the client control any run of it', async () => {
      expect((await call('post', '/instance/run-bob/pause', OPERATOR)).status).toBe(200);
      expect((runner as any).pauseWorkflowInstance).toHaveBeenCalledWith('run-bob');

      expect((await call('post', '/instance/run-bob/resume', WF_ADMIN)).status).toBe(200);
      expect((runner as any).resumeWorkflowInstance).toHaveBeenCalledWith('run-bob');

      const cancelled = await call('delete', '/instance/run-bob', WF_ADMIN).send({ reason: 'no longer needed' });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.reason).toBe('no longer needed');
      expect((runner as any).cancelWorkflowInstance).toHaveBeenCalledWith('run-bob', 'no longer needed');
    });

    it('does not let an administrator of another client read or control a run', async () => {
      expect((await call('get', '/instance/run-bob', ADMIN_B, CLIENT_B)).status).toBe(404);
      expect((await call('post', '/instance/run-bob/pause', ADMIN_B, CLIENT_B)).status).toBe(404);
      expect((await call('delete', '/instance/run-bob', ADMIN_B, CLIENT_B)).status).toBe(404);
      expect((runner as any).pauseWorkflowInstance).not.toHaveBeenCalled();
      expect((runner as any).cancelWorkflowInstance).not.toHaveBeenCalled();
    });
  });

  describe('a personal schedule', () => {
    let ownedId: string;

    beforeEach(async () => {
      const stored = await scheduleStore.create({
        name: 'Alice\'s report',
        workflow: { nameSpace: 'core', name: 'Sample' },
        schedule: { cron: '0 9 * * 1' },
        properties: { token: { $secret: 'report.token' } },
        ownerId: ALICE._id,
        clientId: CLIENT_A._id,
        clientKey: CLIENT_A.key,
        secretRefs: ['report.token'],
      });
      ownedId = stored.config.id;
      heldSchedules.set(ownedId, storedAsEntry(stored));
    });

    const storedDoc = () => scheduleModel.all()[0];

    it('is not listed or readable for an operator of the client', async () => {
      const list = await call('get', '/schedules', OPERATOR);
      expect(list.status).toBe(200);
      expect(list.body.schedules.map((s: any) => s.id)).toEqual(['nightly']);
      expect((await call('get', `/schedules/${ownedId}`, OPERATOR)).status).toBe(404);
    });

    it('is listed with its properties for a workflow administrator of the client, who may stop it', async () => {
      const list = await call('get', '/schedules', WF_ADMIN);
      const owned = list.body.schedules.find((s: any) => s.id === ownedId);
      expect(owned).toMatchObject({ ownerId: ALICE._id, kind: 'PERSONAL', source: 'DATABASE', isMine: false, secretNames: ['report.token'] });
      expect(owned.properties).toEqual({ token: { $secret: 'report.token' } });
      expect((await call('get', `/schedules/${ownedId}`, WF_ADMIN)).body.id).toBe(ownedId);

      expect((await call('post', `/schedules/${ownedId}/stop`, WF_ADMIN)).status).toBe(200);
      // A database schedule is disabled in the store, not only on this server.
      expect(storedDoc().schedule.enabled).toBe(false);
      expect(scheduler.refreshDatabaseSchedule).toHaveBeenCalledWith(ownedId);
      expect(scheduler.stopSchedule).not.toHaveBeenCalled();
      expect((await call('delete', `/schedules/${ownedId}`, WF_ADMIN)).body.status).toBe('stopped');
    });

    it('is not found for an administrator of another client, who can neither read, start, stop nor delete it', async () => {
      expect((await call('get', '/schedules', ADMIN_B, CLIENT_B)).body.schedules.map((s: any) => s.id)).not.toContain(ownedId);
      for (const [method, path] of [
        ['get', `/schedules/${ownedId}`],
        ['post', `/schedules/${ownedId}/start`],
        ['post', `/schedules/${ownedId}/stop`],
        ['delete', `/schedules/${ownedId}`],
      ] as const) {
        expect((await call(method, path, ADMIN_B, CLIENT_B)).status).toBe(404);
      }
      expect(storedDoc()).toMatchObject({ revision: 1, deletedAt: null, schedule: expect.objectContaining({ enabled: true }) });
      expect(scheduler.refreshDatabaseSchedule).not.toHaveBeenCalled();
    });

    it('keeps the REST schedule routes\' roles: other users, its owner included, use GraphQL', async () => {
      expect((await call('get', '/schedules', BOB)).status).toBe(403);
      expect((await call('post', `/schedules/${ownedId}/stop`, ALICE)).status).toBe(403);
      expect(storedDoc().schedule.enabled).toBe(true);
    });
  });

  describe('schedules, audit and configuration', () => {
    it('lets a workflow administrator list, read, start, stop and reload schedules', async () => {
      const list = await call('get', '/schedules', WF_ADMIN);
      expect(list.status).toBe(200);
      expect(list.body.schedules.map((s: any) => s.id)).toEqual(['nightly']);
      expect(list.body.stats).toMatchObject({ totalSchedules: 1 });

      expect((await call('get', '/schedules/nightly', WF_ADMIN)).body.id).toBe('nightly');
      expect((await call('get', '/schedules/other', WF_ADMIN)).status).toBe(404);

      expect((await call('post', '/schedules/nightly/start', WF_ADMIN)).status).toBe(200);
      expect(scheduler.startSchedule).toHaveBeenCalledWith('nightly');
      expect((await call('post', '/schedules/nightly/stop', WF_ADMIN)).status).toBe(200);
      expect((await call('delete', '/schedules/nightly', WF_ADMIN)).body.status).toBe('stopped');
      expect(scheduler.stopSchedule).toHaveBeenCalledTimes(2);
      expect(scheduler.removeSchedule).not.toHaveBeenCalled();
      expect((await call('post', '/schedules/reload', WF_ADMIN)).status).toBe(200);
      expect(scheduler.reloadSchedules).toHaveBeenCalledTimes(1);

      expect((await call('post', '/schedules/other/start', WF_ADMIN)).status).toBe(404);
      expect(scheduler.startSchedule).toHaveBeenCalledTimes(1);
    });

    it('still answers "not implemented" to creating and changing a schedule', async () => {
      const created = await call('post', '/schedules', WF_ADMIN).send({ id: 'x', name: 'X', workflowId: 'core.Sample', cron: '* * * * *' });
      expect(created.status).toBe(501);
      expect((await call('post', '/schedules', WF_ADMIN).send({})).status).toBe(400);
      expect((await call('put', '/schedules/nightly', WF_ADMIN).send({ name: 'Y' })).status).toBe(501);
    });

    it('lets a workflow administrator read the audit log, metrics, status and configurations', async () => {
      const audit = await call('get', '/audit?page=2&limit=5', WF_ADMIN);
      expect(audit.status).toBe(200);
      expect(audit.body).toMatchObject({ logs: [], pagination: { page: 2, limit: 5 } });

      const status = await call('get', '/status', WF_ADMIN);
      expect(status.body.system).toMatchObject({ initialized: true, status: 'healthy' });
      expect(status.body.errors).toEqual([{ workflowId: 'core.Sample@1.0.0', errorCount: 2, lastError: 'boom' }]);

      const metrics = await call('get', '/metrics', WF_ADMIN);
      expect(metrics.body.workflows.scheduler).toMatchObject({ totalSchedules: 1 });

      const configs = await call('get', '/configs', WF_ADMIN);
      expect(configs.body.configurations).toEqual({ 'core.Sample@1.0.0': { workflowId: 'core.Sample', version: '1.0.0' } });
      expect((await call('get', '/configs?workflowId=core.Sample&version=1.0.0', WF_ADMIN)).body.workflowId).toBe('core.Sample');
      expect((await call('get', '/configs?workflowId=core.Other&version=1.0.0', WF_ADMIN)).status).toBe(404);
      const asYaml = await call('get', '/configs?format=yaml', WF_ADMIN);
      expect(asYaml.headers['content-type']).toContain('text/yaml');
      expect(asYaml.text).toContain('core.Sample@1.0.0');
    });
  });

  describe('no handler reaches the runner or scheduler around the service', () => {
    it('imports neither the runner singleton nor the scheduler', () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const source = require('fs').readFileSync(require.resolve('../Workflow.ts'), 'utf8');
      expect(source).not.toMatch(/WorkflowRunner\/WorkflowRunner'/);
      expect(source).not.toMatch(/Scheduler/);
      expect(source).not.toMatch(/workflowRunner\./);
    });
  });
});

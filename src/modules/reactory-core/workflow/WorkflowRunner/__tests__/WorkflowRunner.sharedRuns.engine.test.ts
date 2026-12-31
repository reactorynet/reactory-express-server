/**
 * Shared runs end to end, on a real engine host.
 *
 * Real: the runner on a workflow-es host with in-memory persistence, its
 * user-owned definition loader over the definition store (in-memory model),
 * the workflow and access services as GraphQL and the engine call them, the
 * keychain (in-memory model), the schedule store and the scheduler with its
 * real firing checks. Each step's context is rebuilt from the run's identity
 * and reaches the same services. The outbound policy's resolver and transport
 * are faked, so nothing reaches the network. The tests run in order, each on
 * what the last left.
 *
 * - Publishing: a secret marker written in a definition stops it; a
 *   `${secrets.NAME}` reference publishes with a warning.
 * - Every run is stamped with whether it is shared: the owner's own run is
 *   not; a run by someone it is shared with, or by a workflow administrator,
 *   is, and names the owner. A start names the version that ran.
 * - Secrets: a written reference fails in a shared run and resolves in the
 *   owner's; a marker the starter passes reaches the api_call.
 * - invoke_workflow: a shared run starts only user-owned workflows and
 *   platform workflows marked `startFromSharedRuns` (on the registration or in
 *   the YAML's `metadata.security`); an unmarked one is refused before it
 *   starts, at every depth, also below a user-owned child; the refusal names
 *   the reason only to a starter who may see the target. A target the starter
 *   may start and the owner may not is refused; one both may start runs, and
 *   is itself a shared run; the rule holds one level further down, and no
 *   secret resolves down there; an owner who has been deleted may start
 *   nothing. A literal target a shared run may not start is a warning when
 *   the workflow is published, and the owner's own runs still start it.
 * - Schedules: a schedule by someone other than the owner is stored pinned
 *   and keeps its version after a new publish; the owner's own follows the
 *   newest; one without a version is disabled when it fires; only the
 *   schedule's owner moves it; the version fields are right. Someone other
 *   than the owner needs only the secrets their schedule hands over, not the
 *   ones the workflow declares; the owner still needs those.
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

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MemoryPersistenceProvider, WorkflowInstance } from '@reactorynet/workflow-es';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import { WorkflowRunner } from '../WorkflowRunner';
import ReactoryWorkflowService from '../../../services/Workflow/ReactoryWorkflowService';
import { setOwnerSecretNameLookup } from '../../../services/Workflow/ownedSchedules';
import { setWorkflowSharingLookups } from '../../../services/Workflow/userDefinitionSharing';
import UserKeychainService from '../../../services/Keychain/UserKeychainService';
import { USER_KEYCHAIN_SERVICE_ID } from '../../../services/Keychain/errors';
import { createInMemoryUserSecretModel } from '../../../services/Keychain/__tests__/support/inMemoryUserSecretModel';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../access/WorkflowAccessService';
import { clearWorkflowContextCache } from '../../YamlFlow/execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';
import { RUN_AUTHORITY_KEY } from '../../YamlFlow/execution/RunAuthority';
import { OutboundTransport, TransportRequest, configureOutboundPolicy, resetOutboundPolicy } from '../../YamlFlow/policy/OutboundPolicy';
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
  applicationRoles: ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_AUTHOR'],
  getSetting: (_name: string, defaultValue: any) => ({ data: defaultValue }),
};
const ORG = 'b80000000000000000000001';
const TEAM = 'b80000000000000000000002';
const membership = (roles: string[]) => ({
  clientId: CLIENT._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});
const user = (id: string, name: string, roles: string[]) => ({ _id: id, email: `${name}@example.test`, deleted: false, memberships: [membership(roles)] });
const OWNER = user('a80000000000000000000001', 'owner', ['USER', 'WORKFLOW_AUTHOR']);
const MEMBER = user('a80000000000000000000002', 'member', ['USER']);
const ADMIN = user('a80000000000000000000003', 'admin', ['USER', 'WORKFLOW_ADMIN']);
const USERS = [OWNER, MEMBER, ADMIN];
const TEAM_MEMBERS = [OWNER._id, MEMBER._id];
const teamIdsOf = async (userId: string) => (TEAM_MEMBERS.includes(userId) ? [TEAM] : []);

const SECRET_NAME = 'svc.token';
const TOKENS: Record<string, string> = Object.fromEntries(USERS.map((u) => [u._id, `${u.email.split('@')[0]}-${crypto.randomBytes(12).toString('hex')}`]));
const PUBLIC_V4 = '93.184.215.14';

const NAMESPACE = `user-${OWNER._id}`;
const id = (name: string, version = '1.0.0') => `${NAMESPACE}.${name}@${version}`;

const yaml = (body: string) => `nameSpace: ignored\nname: ignored\nversion: 1.0.0\n${body}`;
const SENDER = yaml(`inputs:
  token:
    type: object
steps:
  - id: send
    type: api_call
    config:
      url: https://api.example.com/hook
      method: POST
      headers:
        X-Api-Token: \${input.token}
`);
const WRITTEN_SECRET = yaml(`secrets:
  - name: svc.token
steps:
  - id: send
    type: api_call
    continueOnError: true
    config:
      url: https://api.example.com/hook
      method: POST
      headers:
        X-Api-Token: \${secrets.svc.token}
`);
const LAUNCHER = yaml(`inputs:
  target:
    type: string
steps:
  - id: launch
    type: invoke_workflow
    continueOnError: true
    config:
      workflowId: \${input.target}
`);
/** A user-owned workflow that starts the owner's Launcher: a shared run's user-owned child. */
const CHAIN = (ownerNameSpace: string) => yaml(`inputs:
  target:
    type: string
steps:
  - id: chain
    type: invoke_workflow
    continueOnError: true
    config:
      workflowId: ${ownerNameSpace}.Launcher@1.0.0
      input:
        target: \${input.target}
`);
/** Literal targets: an unmarked platform workflow, a marked one, and one that does not exist. */
const LITERAL_TARGETS = yaml(`steps:
  - id: toOpen
    type: invoke_workflow
    continueOnError: true
    config:
      workflowId: test.Open@1.0.0
  - id: toMarked
    type: invoke_workflow
    continueOnError: true
    dependsOn: [toOpen]
    config:
      workflowNameSpace: test
      workflowName: MarkedOpen
  - id: toNowhere
    type: invoke_workflow
    continueOnError: true
    dependsOn: [toMarked]
    config:
      workflowId: test.Nowhere@1.0.0
`);
const LITERAL_MARKER = yaml(`steps:
  - id: launch
    type: invoke_workflow
    config:
      workflowId: test.UseToken@1.0.0
      input:
        token:
          $secret: svc.token
`);

/** Platform YAML workflows the runner registers, as a module would. */
const platform = (name: string, steps: any[], extra: Record<string, any> = {}) => ({
  nameSpace: 'test', name, version: '1.0.0', category: 'workflow', workflowType: 'YAML', component: null as unknown, ...extra,
  props: { nameSpace: 'test', name, version: '1.0.0', steps, ...(extra.props || {}) },
});
const MARK_RUN = [{ id: 'mark', type: 'set_variable', config: { action: 'set', key: 'ran', value: true } }];
/** Marked in the YAML, as a catalog or module file would be. */
const MARKED_IN_YAML = { props: { metadata: { security: { startFromSharedRuns: true } } } };
/** Unmarked: a shared run may not start it. */
const OPEN = platform('Open', MARK_RUN);
const MARKED_OPEN = platform('MarkedOpen', MARK_RUN, MARKED_IN_YAML);
/** Marked on the registration, as a module's code would mark it; the owner may not start it. */
const ADMIN_ONLY = platform('AdminOnly', MARK_RUN, { roles: ['ADMIN'], startFromSharedRuns: true });
/** Unmarked, and only administrators may see it. */
const ADMIN_TOOL = platform('AdminTool', MARK_RUN, { roles: ['ADMIN'] });
/** A mark of any value but `true` marks nothing. */
const ALMOST_MARKED = platform('AlmostMarked', MARK_RUN, { startFromSharedRuns: 'true', props: { metadata: { security: { startFromSharedRuns: 'yes' } } } });
const USE_TOKEN = platform('UseToken', [
  { id: 'send', type: 'api_call', config: { url: 'https://api.example.com/hook', headers: { 'X-Api-Token': '${input.token}' } }, continueOnError: true },
], { startFromSharedRuns: true });
/** Marked in its YAML; starts a marked workflow, an unmarked one, and one the owner may not start. */
const RELAY = platform('Relay', [
  { id: 'toAdminOnly', type: 'invoke_workflow', config: { workflowId: 'test.AdminOnly@1.0.0' }, continueOnError: true },
  { id: 'toOpen', type: 'invoke_workflow', dependsOn: ['toAdminOnly'], config: { workflowId: 'test.MarkedOpen@1.0.0' } },
  { id: 'toUnmarked', type: 'invoke_workflow', dependsOn: ['toOpen'], config: { workflowId: 'test.Open@1.0.0' }, continueOnError: true },
  {
    id: 'toUseToken',
    type: 'invoke_workflow',
    dependsOn: ['toUnmarked'],
    config: { workflowId: 'test.UseToken@1.0.0', input: { token: { $secret: SECRET_NAME } } },
  },
], MARKED_IN_YAML);

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe('shared runs through the runner, on a real engine host', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wp35-engine-'));
  const previousEnv = { APP_DATA_ROOT: process.env.APP_DATA_ROOT, REACTORY_DATA: process.env.REACTORY_DATA };
  const definitionModel = createInMemoryWorkflowDefinitionModel() as any;
  const scheduleModel = createInMemoryWorkflowScheduleModel();
  const secretModel = createInMemoryUserSecretModel();
  const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
  const keychainFor = (context: any) =>
    new UserKeychainService({ model: secretModel as any, keyring, auditService: { logAuditEvent: jest.fn(async (p: unknown) => p) } }, context);
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 13, 9, 0, 0) + 1000 * tick++);
  const persistence = new MemoryPersistenceProvider();
  const persisted: string[] = [];
  const requests: TransportRequest[] = [];
  const transport: OutboundTransport = async (req) => {
    requests.push(req);
    return { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
  };
  let runner: WorkflowRunner;
  let scheduler: WorkflowScheduler;
  const clock = createClock(new Date('2026-12-14T09:00:10.000Z'));
  const fire = async (scheduleId: string) => {
    clock.advance(7 * 24 * 60 * 60 * 1000);
    await scheduler.getSchedule(scheduleId)?.task.fire();
  };
  let resolveSpy: jest.SpyInstance;
  let fetchSpy: jest.SpyInstance;

  const accessFor = (context: any) =>
    new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: teamIdsOf, findBusinessUnits: async () => [] }, context);
  const serviceIn = (context: any): ReactoryWorkflowService => {
    const service = new ReactoryWorkflowService({ scheduleStore: new MongoScheduleStore({ model: scheduleModel }) }, context);
    (service as any).workflowRunner = runner;
    return service;
  };
  /** A context with getService, as a request or a rebuilt step context has. */
  const contextWith = (base: any): any => {
    const context: any = { log: jest.fn(), colors: { green: (t: string) => t }, ...base };
    context.getService = (serviceId: string) => {
      if (serviceId === WORKFLOW_ACCESS_SERVICE_ID) return accessFor(context);
      if (serviceId === USER_KEYCHAIN_SERVICE_ID) return keychainFor(context);
      if (serviceId === 'core.ReactoryWorkflowService@1.0.0') return serviceIn(context);
      return undefined;
    };
    return context;
  };
  const serviceFor = (caller: any) => serviceIn(contextWith({ user: caller, partner: CLIENT }));
  const owner = () => serviceFor(OWNER);
  const member = () => serviceFor(MEMBER);
  const admin = () => serviceFor(ADMIN);

  const finished = async (instanceId: string): Promise<WorkflowInstance> => {
    let instance: WorkflowInstance | undefined;
    await waitFor(async () => {
      instance = await persistence.getWorkflowInstance(instanceId);
      return !!instance && [COMPLETE, TERMINATED].includes(instance.status);
    }, 20000, `instance ${instanceId} to finish`);
    return instance!;
  };
  const errorsOf = (instance: WorkflowInstance) => ((instance.data as any).__errors || []) as Array<{ stepId: string; message: string }>;
  const authorityOf = (instance: WorkflowInstance) => (instance.data as any)[RUN_AUTHORITY_KEY];
  const OWNER_BOUND = { shared: true, owners: [{ userId: OWNER._id, clientKey: CLIENT.key }] };
  const storedSchedule = (scheduleId: string) => scheduleModel.all().find((doc: any) => String(doc._id) === scheduleId.replace('db:', ''));

  beforeAll(async () => {
    process.env.APP_DATA_ROOT = dataRoot;
    delete process.env.REACTORY_DATA;
    // Each step's context is rebuilt from the run's identity; it reaches the same services.
    mockContextFactory.mockImplementation(async () => contextWith({ id: 'rebuilt-context' }));
    setWorkflowIdentityLoaders({
      findUserById: async (userId: string) => (USERS.find((u) => u._id === userId) as any) || null,
      findUserByEmail: async (email: string) => (USERS.find((u) => u.email === email) as any) || null,
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    setScheduleOwnerLookups({ findTeamIds: teamIdsOf, findBusinessUnits: async () => [] });
    setOwnerSecretNameLookup(async () => [SECRET_NAME]);
    setWorkflowSharingLookups({
      findOrganizations: async (ids) => ids.filter((orgId) => orgId === ORG).map((orgId) => ({ id: orgId, activeClients: [CLIENT.key] })),
      findTeams: async (ids) => ids.filter((teamId) => teamId === TEAM).map((teamId) => ({ id: teamId, organizationId: ORG })),
    });
    configureOutboundPolicy({
      resolve: async (name: string) => {
        if (name === 'api.example.com') return [{ address: PUBLIC_V4, family: 4 }];
        throw new Error(`ENOTFOUND ${name}`);
      },
      transport,
    });
    fetchSpy = jest.spyOn(globalThis as any, 'fetch').mockImplementation(async () =>
      new Response('{"via":"fetch"}', { status: 200, headers: { 'content-type': 'application/json' } }));
    clearWorkflowContextCache();
    for (const u of USERS) {
      await keychainFor({ user: { _id: u._id }, partner: { _id: CLIENT._id, key: CLIENT.key } }).set(SECRET_NAME, TOKENS[u._id]);
    }
    for (const method of ['createNewWorkflow', 'persistWorkflow'] as const) {
      const original = (persistence as any)[method].bind(persistence);
      (persistence as any)[method] = (instance: any) => {
        persisted.push(JSON.stringify(instance));
        return original(instance);
      };
    }

    runner = new WorkflowRunner(
      {
        workflows: [OPEN, MARKED_OPEN, ADMIN_ONLY, ADMIN_TOOL, ALMOST_MARKED, USE_TOKEN, RELAY] as any[],
        userDefinitions: { model: definitionModel, now, syncIntervalMs: 0, catalogRoot: null },
      },
      { modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() } as any,
    );
    (runner as any).getPersistenceProvider = async () => persistence;
    await runner.initialize();

    await runner.getScheduler()?.stop();
    scheduler = new WorkflowScheduler(runner, {
      fileStore: new FakeFileScheduleStore(),
      databaseStore: new MongoScheduleStore({ model: scheduleModel, now: clock.now }),
      lockModel: createInMemorySchedulerLockModel(),
      onScheduleDisabled: jest.fn(async () => undefined),
      syncIntervalMs: 0,
      now: clock.now,
      podId: 'pod-1',
    });
    (runner as any).scheduler = scheduler;
    await scheduler.initialize();
  });

  beforeEach(() => {
    requests.length = 0;
    resolveSpy = jest.spyOn(UserKeychainService.prototype, 'resolve');
  });

  afterEach(() => {
    resolveSpy.mockRestore();
  });

  afterAll(async () => {
    await scheduler?.stop();
    await runner?.stop?.();
    fetchSpy?.mockRestore();
    resetOutboundPolicy();
    resetWorkflowIdentityLoaders();
    resetScheduleOwnerLookups();
    setOwnerSecretNameLookup(null);
    setWorkflowSharingLookups(null);
    if (previousEnv.APP_DATA_ROOT === undefined) delete process.env.APP_DATA_ROOT;
    else process.env.APP_DATA_ROOT = previousEnv.APP_DATA_ROOT;
    if (previousEnv.REACTORY_DATA !== undefined) process.env.REACTORY_DATA = previousEnv.REACTORY_DATA;
    (fs as any).rmSync(dataRoot, { recursive: true, force: true });
  });

  it('refuses to publish a definition that writes a secret marker, and warns about a written reference', async () => {
    await owner().createUserWorkflow({ name: 'Literal', yaml: LITERAL_MARKER });
    const refused = await owner().publishUserWorkflow(NAMESPACE, 'Literal');
    expect(refused.published).toBe(false);
    expect(refused.problems).toEqual([expect.objectContaining({ code: 'SECRET_MARKER_IN_DEFINITION', stepId: 'launch' })]);

    await owner().createUserWorkflow({ name: 'WrittenSecret', yaml: WRITTEN_SECRET });
    const published = await owner().publishUserWorkflow(NAMESPACE, 'WrittenSecret');
    expect(published).toMatchObject({ published: true, registered: true });
    expect(published.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SECRET_REFERENCE_OWNER_ONLY', stepId: 'send', message: expect.stringMatching(/resolves only in runs you start yourself/) }),
    ]));

    for (const [name, source] of [['Sender', SENDER], ['Launcher', LAUNCHER], ['Chain', CHAIN(NAMESPACE)]]) {
      await owner().createUserWorkflow({ name, yaml: source });
      const result = await owner().publishUserWorkflow(NAMESPACE, name);
      expect(result).toMatchObject({ published: true, registered: true });
      // A template target, and a user-owned one, are not warned about.
      expect(result.warnings.filter((w: any) => w.code === 'INVOKE_TARGET_OWNER_ONLY')).toEqual([]);
    }
    for (const name of ['WrittenSecret', 'Sender', 'Launcher', 'Chain']) {
      await owner().setUserWorkflowAccess(NAMESPACE, name, { visibility: 'SHARED', teams: [TEAM] });
    }
  });

  it('stamps whether a run is shared, and the start names the version that ran', async () => {
    const own = await owner().startWorkflow(id('Sender'), { input: {} } as any);
    const byMember = await member().startWorkflow(id('Sender'), { input: {} } as any);
    const byAdmin = await admin().startWorkflow(id('Sender'), { input: {} } as any);
    for (const started of [own, byMember, byAdmin]) expect(started.version).toBe('1.0.0');

    expect(authorityOf(await finished(own.id))).toEqual({ shared: false, owners: [], starterSecrets: [], startedByRun: false });
    expect(authorityOf(await finished(byMember.id))).toEqual({ ...OWNER_BOUND, starterSecrets: [], startedByRun: false });
    expect(authorityOf(await finished(byAdmin.id))).toEqual({ ...OWNER_BOUND, starterSecrets: [], startedByRun: false });
  });

  it('resolves a written ${secrets.NAME} for the owner only, and never asks the keychain for anyone else', async () => {
    const own = await finished((await owner().startWorkflow(id('WrittenSecret'), { input: {} } as any)).id);
    expect(own.status).toBe(COMPLETE);
    expect(requests.map((r) => r.headers['x-api-token'] ?? r.headers['X-Api-Token'])).toEqual([TOKENS[OWNER._id]]);
    resolveSpy.mockClear();
    requests.length = 0;

    const shared = await finished((await member().startWorkflow(id('WrittenSecret'), { input: {} } as any)).id);
    expect((shared.data as any).stepResults.send.success).toBe(false);
    expect(errorsOf(shared)[0]).toEqual({ stepId: 'send', message: expect.stringMatching(/Secret "svc\.token" is written in the workflow definition/) });
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it('sends a marker the starter passes, from their own keychain, and saves no value', async () => {
    const started = await member().startWorkflow(id('Sender'), { input: { token: { $secret: SECRET_NAME } } } as any);
    const run = await finished(started.id);
    expect(run.status).toBe(COMPLETE);
    expect(authorityOf(run).starterSecrets).toEqual([{ path: ['token'], name: SECRET_NAME }]);
    expect(requests.map((r) => r.headers['x-api-token'] ?? r.headers['X-Api-Token'])).toEqual([TOKENS[MEMBER._id]]);
    const saved = [JSON.stringify(run), ...persisted].join('\n');
    expect(saved).not.toContain(TOKENS[MEMBER._id]);
  });

  describe('invoke_workflow from a shared run', () => {
    const launchAs = async (starter: () => ReactoryWorkflowService, target: string) => {
      const parent = await finished((await starter().startWorkflow(id('Launcher'), { input: { target } } as any)).id);
      return { parent, launched: (parent.data as any).stepResults?.launch };
    };
    const launch = (target: string) => launchAs(admin, target);
    let startSpy: jest.SpyInstance;
    const childStarts = (workflowId: string) => startSpy.mock.calls.filter((call) => call[0] === workflowId).length;

    beforeEach(() => {
      startSpy = jest.spyOn(runner, 'startWorkflow');
    });
    afterEach(() => {
      startSpy.mockRestore();
    });

    it('refuses an unmarked platform workflow before it starts, and says why to a starter who may see it', async () => {
      for (const target of ['test.Open@1.0.0', 'test.AlmostMarked@1.0.0']) {
        const { parent, launched } = await launch(target);
        expect(launched.success).toBe(false);
        expect(errorsOf(parent)[0].message).toMatch(
          /cannot be started from this run: .*may start only workflows owned by a person, or platform workflows an operator marked as safe to start from shared runs/,
        );
        expect(childStarts(target)).toBe(0);
      }
    });

    it('answers a starter who may not see an unmarked target as it answers for one that does not exist', async () => {
      const hidden = await launchAs(member, 'test.AdminTool@1.0.0');
      const missing = await launchAs(member, 'test.Nowhere@1.0.0');
      expect(hidden.launched.success).toBe(false);
      expect(missing.launched.success).toBe(false);
      const message = (parent: WorkflowInstance, target: string) => errorsOf(parent)[0].message.split(target).join('<target>');
      expect(message(hidden.parent, 'test.AdminTool')).toBe(message(missing.parent, 'test.Nowhere'));
      expect(errorsOf(hidden.parent)[0].message).toMatch(/Workflow not registered/);
      // An administrator who may not start a missing workflow gets the same answer.
      const byAdmin = await launch('test.Nowhere@1.0.0');
      expect(message(byAdmin.parent, 'test.Nowhere')).toBe(message(missing.parent, 'test.Nowhere'));
      expect(childStarts('test.AdminTool@1.0.0')).toBe(0);
    });

    it('starts a platform workflow marked in its YAML or on its registration, as a shared run', async () => {
      const { parent, launched } = await launch('test.MarkedOpen@1.0.0');
      expect(parent.status).toBe(COMPLETE);
      const child = await finished(launched.outputs.instanceId);
      expect(child.status).toBe(COMPLETE);
      expect(authorityOf(child)).toEqual({ ...OWNER_BOUND, starterSecrets: [], startedByRun: true });
    });

    it('refuses a marked target the starter may start and the owner may not', async () => {
      const { parent, launched } = await launch('test.AdminOnly@1.0.0');
      expect(launched.success).toBe(false);
      expect(errorsOf(parent)[0].message).toMatch(/cannot be started from this run: it runs a workflow shared by its owner, and that owner may not start this one/);
      expect(childStarts('test.AdminOnly@1.0.0')).toBe(0);
    });

    it('starts a marked target both may start, as a shared run, and the rules hold one level further down', async () => {
      const { parent, launched } = await launch('test.Relay@1.0.0');
      expect(parent.status).toBe(COMPLETE);
      const relay = await finished(launched.outputs.instanceId);
      expect(authorityOf(relay)).toEqual({ ...OWNER_BOUND, starterSecrets: [], startedByRun: true });
      expect((relay.data as any).__identity.userId).toBe(ADMIN._id);

      const results = (relay.data as any).stepResults;
      expect(results.toAdminOnly.success).toBe(false);
      expect(errorsOf(relay).find((e) => e.stepId === 'toAdminOnly')?.message).toMatch(/that owner may not start this one/);
      expect(results.toOpen.success).toBe(true);
      const open = await finished(results.toOpen.outputs.instanceId);
      expect(open.status).toBe(COMPLETE);
      expect(authorityOf(open)).toEqual({ ...OWNER_BOUND, starterSecrets: [], startedByRun: true });
      expect(results.toUnmarked.success).toBe(false);
      expect(errorsOf(relay).find((e) => e.stepId === 'toUnmarked')?.message).toMatch(/platform workflows an operator marked/);
      expect(childStarts('test.Open@1.0.0')).toBe(0);

      // A marker a definition put in a child's input resolves nowhere down the chain.
      const useToken = await finished(results.toUseToken.outputs.instanceId);
      expect(errorsOf(useToken)).toEqual([{ stepId: 'send', message: expect.stringMatching(/no secret resolves in a run started that way/) }]);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('holds the same rule in a user-owned child of a shared run', async () => {
      const startChain = async (target: string) => {
        const parent = await finished((await admin().startWorkflow(id('Chain'), { input: { target } } as any)).id);
        expect((parent.data as any).stepResults.chain.success).toBe(true);
        const launcher = await finished((parent.data as any).stepResults.chain.outputs.instanceId);
        expect(authorityOf(launcher)).toEqual({ ...OWNER_BOUND, starterSecrets: [], startedByRun: true });
        return { launcher, launched: (launcher.data as any).stepResults.launch };
      };

      const refused = await startChain('test.Open@1.0.0');
      expect(refused.launched.success).toBe(false);
      expect(errorsOf(refused.launcher)[0].message).toMatch(/platform workflows an operator marked/);
      expect(childStarts('test.Open@1.0.0')).toBe(0);

      const allowed = await startChain('test.MarkedOpen@1.0.0');
      expect(allowed.launched.success).toBe(true);
      expect(authorityOf(await finished(allowed.launched.outputs.instanceId))).toEqual({ ...OWNER_BOUND, starterSecrets: [], startedByRun: true });
    });

    it('lets the same chain start nothing once the owner is deleted', async () => {
      OWNER.deleted = true;
      try {
        const { launched, parent } = await launch('test.MarkedOpen@1.0.0');
        expect(launched.success).toBe(false);
        expect(errorsOf(parent)[0].message).toMatch(/the owner of a workflow this run is part of has been deleted/);
      } finally {
        OWNER.deleted = false;
      }
    });

    it('in the owner\'s own run, starts what the owner may start, marked or not', async () => {
      const parent = await finished((await owner().startWorkflow(id('Launcher'), { input: { target: 'test.Relay@1.0.0' } } as any)).id);
      const relay = await finished((parent.data as any).stepResults.launch.outputs.instanceId);
      expect(authorityOf(relay)).toEqual({ shared: false, owners: [], starterSecrets: [], startedByRun: true });

      const unmarked = await finished((await owner().startWorkflow(id('Launcher'), { input: { target: 'test.Open@1.0.0' } } as any)).id);
      const open = await finished((unmarked.data as any).stepResults.launch.outputs.instanceId);
      expect(open.status).toBe(COMPLETE);
      expect(authorityOf(open).shared).toBe(false);
    });

    it('warns at publish about a literal target a shared run may not start, and the owner\'s own run still starts it', async () => {
      await owner().createUserWorkflow({ name: 'LiteralTargets', yaml: LITERAL_TARGETS });
      const published = await owner().publishUserWorkflow(NAMESPACE, 'LiteralTargets');
      expect(published).toMatchObject({ published: true, registered: true });
      const warned = published.warnings.filter((w: any) => w.code === 'INVOKE_TARGET_OWNER_ONLY');
      expect(warned.map((w: any) => w.stepId)).toEqual(['toOpen', 'toNowhere']);
      expect(warned[0].message).toMatch(/test\.Open@1\.0\.0 starts only in runs you start yourself/);
      // A missing target is warned about in the same words as an unmarked one.
      expect(warned[1].message.split('test.Nowhere').join('<t>').split('toNowhere').join('<s>'))
        .toBe(warned[0].message.split('test.Open').join('<t>').split('toOpen').join('<s>'));

      const own = await finished((await owner().startWorkflow(id('LiteralTargets'), { input: {} } as any)).id);
      expect((own.data as any).stepResults.toOpen.success).toBe(true);
    });
  });

  describe('schedules', () => {
    let memberSchedule: string;
    let ownerSchedule: string;

    it('stores a schedule by someone other than the owner pinned to the newest version', async () => {
      const created = await member().createWorkflowSchedule({
        name: 'Member weekly', workflow: { id: `${NAMESPACE}.Sender` }, schedule: { cron: '0 9 * * 1' },
        properties: { token: { $secret: SECRET_NAME } },
      } as any);
      memberSchedule = created.id;
      expect(created).toMatchObject({ pinnedVersion: '1.0.0', latestVersion: '1.0.0', newerVersionAvailable: false });
      expect(storedSchedule(memberSchedule).workflow).toMatchObject({ nameSpace: NAMESPACE, name: 'Sender', version: '1.0.0' });

      const own = await owner().createWorkflowSchedule({
        name: 'Owner weekly', workflow: { id: `${NAMESPACE}.Sender` }, schedule: { cron: '0 9 * * 1' },
      } as any);
      ownerSchedule = own.id;
      expect(own).toMatchObject({ pinnedVersion: null, latestVersion: '1.0.0', newerVersionAvailable: false });
    });

    it('keeps the pinned version after a new publish, while the owner\'s own schedule follows it', async () => {
      await owner().saveUserWorkflowDraft(NAMESPACE, 'Sender', { yaml: SENDER.replace('/hook', '/hook2') });
      expect(await owner().publishUserWorkflow(NAMESPACE, 'Sender')).toMatchObject({ published: true, version: '1.0.1' });

      await fire(memberSchedule);
      const memberRun = await finished(storedSchedule(memberSchedule).lastInstanceId);
      expect((memberRun.data as any).__workflow.version).toBe('1.0.0');
      expect(authorityOf(memberRun)).toMatchObject({ ...OWNER_BOUND, starterSecrets: [{ path: ['token'], name: SECRET_NAME }] });
      expect(requests.map((r) => [r.url.pathname, r.headers['x-api-token'] ?? r.headers['X-Api-Token']])).toEqual([['/hook', TOKENS[MEMBER._id]]]);

      await fire(ownerSchedule);
      const ownerRun = await finished(storedSchedule(ownerSchedule).lastInstanceId);
      expect((ownerRun.data as any).__workflow.version).toBe('1.0.1');
      expect(authorityOf(ownerRun).shared).toBe(false);

      expect(await member().getMyWorkflowSchedule(memberSchedule)).toMatchObject({
        pinnedVersion: '1.0.0', latestVersion: '1.0.1', newerVersionAvailable: true,
      });
      expect(await owner().getMyWorkflowSchedule(ownerSchedule)).toMatchObject({
        pinnedVersion: null, latestVersion: '1.0.1', newerVersionAvailable: false,
      });
    });

    it('is moved to another version only by the schedule\'s owner', async () => {
      const move = { workflow: { id: `${NAMESPACE}.Sender@1.0.1` } } as any;
      await expect(admin().updateWorkflowSchedule(memberSchedule, move)).rejects.toThrow(/Only the schedule's owner moves it/);
      expect(storedSchedule(memberSchedule).workflow.version).toBe('1.0.0');

      expect(await member().updateWorkflowSchedule(memberSchedule, move)).toMatchObject({ pinnedVersion: '1.0.1', newerVersionAvailable: false });
      // Naming the workflow without a version pins the newest again rather than following it.
      expect(await member().updateWorkflowSchedule(memberSchedule, { workflow: { id: `${NAMESPACE}.Sender` } } as any))
        .toMatchObject({ pinnedVersion: '1.0.1' });
    });

    it('disables a schedule by someone other than the owner that names no version, and runs nothing', async () => {
      const store = new MongoScheduleStore({ model: scheduleModel, now: clock.now });
      const stored = await store.create({
        name: 'Unpinned', description: null,
        workflow: { nameSpace: NAMESPACE, name: 'Sender', version: null },
        schedule: { cron: '0 9 * * 1', timezone: null, enabled: true },
        properties: {}, propertiesFormId: null,
        ownerId: MEMBER._id, clientId: CLIENT._id, clientKey: CLIENT.key,
        retry: null, timeout: null, maxConcurrent: 1, secretRefs: [],
      } as any, MEMBER._id);
      await scheduler.refreshDatabaseSchedule(stored.config.id);

      await fire(stored.config.id);
      const after = storedSchedule(stored.config.id);
      expect(after).toMatchObject({ runCount: 0, lastInstanceId: null });
      expect(after.schedule.enabled).toBe(false);
      expect(after.disabledReason).toMatch(/belongs to someone else and this schedule names no version of it/);
    });

    it('needs from someone other than the owner only the secrets the schedule hands over, and from the owner the declared ones', async () => {
      const target = { id: `${NAMESPACE}.WrittenSecret` };
      const weekly = { cron: '0 9 * * 1' };
      setOwnerSecretNameLookup(async () => []);
      try {
        const shared = await member().createWorkflowSchedule({ name: 'Member, declared secret', workflow: target, schedule: weekly } as any);
        expect(shared).toMatchObject({ secretNames: [], pinnedVersion: '1.0.0' });
        expect(await member().updateWorkflowSchedule(shared.id, { properties: { note: 'weekly' } } as any)).toMatchObject({ secretNames: [] });

        await expect(member().createWorkflowSchedule({
          name: 'Member, handed over', workflow: target, schedule: weekly, properties: { token: { $secret: SECRET_NAME } },
        } as any)).rejects.toThrow(/the properties refer to secret\(s\) not in the owner's keychain: svc\.token/);
        await expect(member().updateWorkflowSchedule(shared.id, { properties: { token: { $secret: SECRET_NAME } } } as any))
          .rejects.toThrow(/the properties refer to secret\(s\) not in the owner's keychain: svc\.token/);

        await expect(owner().createWorkflowSchedule({ name: 'Owner, declared secret', workflow: target, schedule: weekly } as any))
          .rejects.toThrow(/the workflow requires secret\(s\) not in the owner's keychain: svc\.token/);
      } finally {
        setOwnerSecretNameLookup(async () => [SECRET_NAME]);
      }
      const handedOver = await member().createWorkflowSchedule({
        name: 'Member, handed over', workflow: target, schedule: weekly, properties: { token: { $secret: SECRET_NAME } },
      } as any);
      expect(handedOver.secretNames).toEqual([SECRET_NAME]);
    });
  });
});

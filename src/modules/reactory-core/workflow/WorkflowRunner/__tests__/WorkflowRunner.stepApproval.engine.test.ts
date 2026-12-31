/**
 * WP-37 end to end: a run of a promoted user-owned workflow, started by
 * someone other than its owner, waits at each privileged step for an
 * approval, on a real engine host.
 *
 * Real: the runner, initialised as the server does it, on a workflow-es host
 * with in-memory persistence; its loader over the definition store (in-memory
 * model); the workflow service and the access service, called as GraphQL
 * calls them; the step approval service and gate, over an in-memory request
 * store, with the runner's own wake publishing. Stand-ins: tasks,
 * notifications and audit are recorded; the keychain is a stub that records
 * whose keychain was read, except in "an approved step cannot reach the
 * keychain", where it is the real service over an in-memory model.
 *
 * The test replaces two registered step types with steps that record what
 * they ran with, each the user of the context it ran in: `custom`
 * (privileged) and `todo` (safe).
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
import { BadRequestError, InsufficientPermissions } from '@reactory/server-core/exceptions';
import { WorkflowRunner } from '../WorkflowRunner';
import ReactoryWorkflowService from '../../../services/Workflow/ReactoryWorkflowService';
import { setOwnerSecretNameLookup } from '../../../services/Workflow/ownedSchedules';
import { setWorkflowSharingLookups } from '../../../services/Workflow/userDefinitionSharing';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../access/WorkflowAccessService';
import { clearWorkflowContextCache } from '../../YamlFlow/execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';
import { BaseYamlStep } from '../../YamlFlow/steps/base/BaseYamlStep';
import { createInMemoryWorkflowDefinitionModel } from '../../definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import { resetScheduleOwnerLookups, setScheduleOwnerLookups } from '../../Scheduler/scheduleOwner';
import { setUserWorkflowsSwitchLookup } from '../../definitions/userWorkflowsSwitch';
import crypto from 'crypto';
import { USER_KEYCHAIN_SERVICE_ID } from '../../../services/Keychain/errors';
import UserKeychainService, { AUDIT_SERVICE_ID } from '../../../services/Keychain/UserKeychainService';
import { issueUserKeychainCapability } from '../../../services/Keychain/capability';
import { createInMemoryUserSecretModel } from '../../../services/Keychain/__tests__/support/inMemoryUserSecretModel';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import { InMemoryStepApprovalStore } from '../../approvals/__tests__/support/InMemoryStepApprovalStore';
import { getStepApprovals } from '../../approvals/runtime';
import { StepApprovalNotFoundError, StepApprovalService } from '../../approvals/StepApprovalService';
import { STEP_APPROVAL_EVENT, STEP_APPROVAL_QUEUE_EVENT, type IStepApprovalRequest } from '../../approvals/types';

let switchOn = true;
beforeAll(() => setUserWorkflowsSwitchLookup(async () => switchOn));
afterAll(() => setUserWorkflowsSwitchLookup(null));

jest.setTimeout(90000);

const RUNNABLE = 0;
const COMPLETE = 2;
const TERMINATED = 3;
const HOUR = 60 * 60 * 1000;

const CLIENT = {
  _id: 'ca3700000000000000000000',
  key: 'tenant-a',
  applicationRoles: ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_AUTHOR'],
  getSetting: (_name: string, defaultValue: any) => ({ data: defaultValue }),
};
const CLIENT_B = {
  _id: 'cb3700000000000000000000',
  key: 'tenant-b',
  applicationRoles: ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_AUTHOR'],
  getSetting: (_name: string, defaultValue: any) => ({ data: defaultValue }),
};
const ORG = 'b37000000000000000000001';
const TEAM = 'b37000000000000000000002';
const membershipIn = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});
const user = (id: string, name: string, roles: string[], extra: Record<string, any> = {}) => ({
  _id: id, email: `${name}@example.test`, firstName: name, lastName: 'Tester', deleted: false, roles: [] as string[],
  memberships: [membershipIn(CLIENT, roles)], ...extra,
});
const OWNER = user('a37000000000000000000011', 'owner', ['USER', 'WORKFLOW_AUTHOR']);
const MEMBER = user('a37000000000000000000012', 'member', ['USER']);
const MEMBER2 = user('a37000000000000000000013', 'colleague', ['USER']);
const ADMIN = user('a37000000000000000000014', 'admin', ['USER', 'WORKFLOW_ADMIN']);
const ADMIN2 = user('a37000000000000000000015', 'admin2', ['USER', 'ADMIN']);
const ADMIN_B = { ...user('a37000000000000000000016', 'adminb', []), memberships: [membershipIn(CLIENT_B, ['USER', 'ADMIN', 'WORKFLOW_ADMIN'])] };
const PLATFORM = user('a37000000000000000000017', 'platform', ['USER'], { roles: ['SYSADMIN'] });
const USERS: any[] = [OWNER, MEMBER, MEMBER2, ADMIN, ADMIN2, ADMIN_B, PLATFORM];
const TEAM_MEMBERS = [OWNER._id, MEMBER._id, MEMBER2._id];
const teamIdsOf = async (userId: string) => (TEAM_MEMBERS.includes(userId) ? [TEAM] : []);
const findUser = (id: string) => USERS.find((candidate) => candidate._id === id);

const NAMESPACE = `user-${OWNER._id}`;
const id = (name: string, version = '1.0.0') => `${NAMESPACE}.${name}@${version}`;

/** What the test steps ran with. */
interface IProbeCall { stepId: string; type: string; userId: string; config: Record<string, any>; instanceId: string }
const probeCalls: IProbeCall[] = [];

const resolvedConfigOf = (step: BaseYamlStep & { config: any }, context: any): Record<string, any> =>
  Object.fromEntries(Object.entries(step.config || {}).map(([key, value]) => [key, (step as any).resolveTemplateValue(value, context)]));

class ProbeWhoAmIStep extends BaseYamlStep {
  public readonly stepType = 'custom';

  protected async executeStep(context: any): Promise<any> {
    const userId = String(context.reactoryContext?.user?._id ?? '');
    probeCalls.push({ stepId: this.id, type: this.stepType, userId, config: resolvedConfigOf(this as any, context), instanceId: context.workflow?.instanceId });
    return { success: true, outputs: { contextUser: userId } };
  }
}

class SafeWhoAmIStep extends BaseYamlStep {
  public readonly stepType = 'todo';

  protected async executeStep(context: any): Promise<any> {
    const userId = String(context.reactoryContext?.user?._id ?? '');
    probeCalls.push({ stepId: this.id, type: this.stepType, userId, config: {}, instanceId: context.workflow?.instanceId });
    return { success: true, outputs: { contextUser: userId } };
  }
}

/** The real keychain, used by the keychain describe block only. */
const secretModel = createInMemoryUserSecretModel();
const secretKeyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
const keychainAudits: Array<Record<string, any>> = [];
const keychainAuditWriter = { logAuditEvent: async (params: Record<string, any>) => { keychainAudits.push(params); } };
const TEST_CAPABILITY = issueUserKeychainCapability('test.engine-check');

interface IKeychainProbe { instanceId: string; userId: string; token: unknown; outcomes: Record<string, { ok: boolean; code?: string; value?: unknown }> }
const keychainProbes: IKeychainProbe[] = [];

/**
 * A privileged step type of the kind a module could register: it asks the
 * keychain service for each operation, through its context and through
 * contexts derived from it, and records what happened. Definitions may only
 * name listed step types, so it is registered in place of `telemetry`, which
 * this suite does not otherwise use.
 */
const KEYCHAIN_PROBE_TYPE = 'telemetry';
class KeychainProbeStep extends BaseYamlStep {
  public readonly stepType = KEYCHAIN_PROBE_TYPE;

  protected async executeStep(context: any): Promise<any> {
    const ctx = context.reactoryContext;
    const config = resolvedConfigOf(this as any, context);
    const outcomes: IKeychainProbe['outcomes'] = {};
    const attempt = async (label: string, run: () => Promise<unknown>) => {
      try {
        outcomes[label] = { ok: true, value: await run() };
      } catch (error) {
        outcomes[label] = { ok: false, code: (error as any)?.code ?? String((error as Error)?.message) };
      }
    };
    const keychainOf = (from: any): UserKeychainService => from.getService(USER_KEYCHAIN_SERVICE_ID);
    const capability = issueUserKeychainCapability('test.module-step');
    await attempt('list', async () => (await keychainOf(ctx).list()).map((entry) => entry.name));
    await attempt('set', async () => (await keychainOf(ctx).set('PLANTED', 'planted-by-the-step')).name);
    await attempt('remove', () => keychainOf(ctx).remove(String(config.remove)));
    await attempt('resolve', () => keychainOf(ctx).resolve(capability, {
      owner: { userId: String(ctx.user._id), clientId: String(ctx.partner._id) }, name: 'MINE', purpose: { reason: 'probe' },
    }));
    await attempt('copy.list', async () => (await keychainOf({ ...ctx }).list()).map((entry) => entry.name));
    await attempt('derived.set', async () =>
      (await new UserKeychainService({ model: secretModel as any, keyring: secretKeyring }, Object.create(ctx)).set('PLANTED', 'planted-by-the-step')).name);
    keychainProbes.push({ instanceId: context.workflow?.instanceId, userId: String(ctx?.user?._id ?? ''), token: config.token, outcomes });
    return { success: true, outputs: { probed: true } };
  }
}

const KEYCHAIN_PROBE_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
secrets:
  - name: API_TOKEN
steps:
  - id: probe
    type: telemetry
    config:
      token: "\${input.token}"
      remove: "\${input.remove}"
  - id: after
    type: todo
    config: {}
`;

const PROBE_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: mark
    type: set_variable
    config:
      action: set
      key: target
      value: first
  - id: probe
    type: custom
    config:
      greeting: "\${input.greeting}"
      target: "\${variables.target}"
  - id: after
    type: todo
    config: {}
`;

/** A privileged step with a retry policy and continueOnError, then a safe one. */
const GUARDED_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: probe
    type: custom
    continueOnError: true
    retryPolicy:
      maxAttempts: 3
      backoffStrategy: fixed
      initialDelay: 1500
    config:
      said: hello
  - id: after
    type: todo
    config: {}
`;

const MULTI_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: p1
    type: custom
    config:
      said: one
  - id: pause
    type: delay
    config:
      duration: 1200
  - id: p2
    type: custom
    config:
      said: two
  - id: after
    type: todo
    config: {}
`;

const LOOP_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: loop
    type: for_each
    config:
      items: inputs.items
      steps:
        - id: each
          type: custom
          config:
            said: each
`;

const SECRET_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
secrets:
  - name: API_TOKEN
steps:
  - id: probe
    type: custom
    config:
      token: "\${input.token}"
`;

const WRITTEN_SECRET_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
secrets:
  - name: API_TOKEN
steps:
  - id: probe
    type: custom
    continueOnError: true
    config:
      token: "\${secrets.API_TOKEN}"
`;

const PARENT_YAML = (target: string) => `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: p1
    type: custom
    config:
      said: parent
  - id: call
    type: invoke_workflow
    config:
      workflowId: ${target}
`;

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('step approval in shared runs of a promoted workflow, on a real engine host', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wp37-engine-'));
  const previousEnv = { APP_DATA_ROOT: process.env.APP_DATA_ROOT, REACTORY_DATA: process.env.REACTORY_DATA };
  const definitionModel = createInMemoryWorkflowDefinitionModel() as any;
  const store = new InMemoryStepApprovalStore();
  let clockMs = Date.now();
  const clock = () => new Date(clockMs);
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 31, 9, 0, 0) + 1000 * tick++);
  const persistence = new MemoryPersistenceProvider();
  let runner: WorkflowRunner;
  let runnerB: WorkflowRunner | null = null;

  const tasks: Array<{ id: string; userId: string; requestId: string; status: string }> = [];
  const notices: Array<{ userId: string; kind: unknown }> = [];
  const audits: Array<Record<string, any>> = [];
  const keychainReads: Array<{ userId: string; name: string }> = [];
  const published: Array<{ key: string }> = [];
  let holdWakes = false;
  let openLimit = 10;

  const approvalOptions = () => ({
    store,
    now: clock,
    sweepIntervalMs: 0,
    expiryMs: async () => HOUR,
    openRequestLimit: async () => openLimit,
    publish: async (eventName: string, eventKey: string, eventData: unknown, tenantId: string | null) => {
      if (holdWakes) throw new Error('wakes are held by the test');
      published.push({ key: eventKey });
      const target = runnerB && getStepApprovals() === (runnerB as any).stepApprovals ? runnerB : runner;
      await target.publishEvent(eventName, eventKey, eventData, undefined, tenantId || undefined);
    },
    listClientAdministrators: async () => [ADMIN._id, ADMIN2._id],
    createTask: async (task: any) => {
      const taskId = `task-${tasks.length + 1}`;
      tasks.push({ id: taskId, userId: task.userId, requestId: task.requestId, status: 'pending' });
      return taskId;
    },
    closeTask: async (taskId: string, outcome: string) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (task) task.status = outcome;
    },
    notify: async (userId: string, notice: any) => { notices.push({ userId, kind: notice.details?.kind }); },
    audit: { logAuditEvent: async (params: Record<string, any>) => { audits.push(params); } },
  });

  let realKeychain = false;
  /** The real service, recording whose keychain a successful resolve read. */
  class RecordingKeychain extends UserKeychainService {
    async resolve(capability: any, request: any): Promise<string> {
      const value = await super.resolve(capability, request);
      keychainReads.push({ userId: String(request.owner.userId), name: request.name });
      return value;
    }
  }

  const keychain = {
    resolve: async (_capability: unknown, request: { owner: { userId: string }; name: string }) => {
      keychainReads.push({ userId: String(request.owner.userId), name: request.name });
      return `${request.owner.userId}-secret-value`;
    },
  };

  const contextWith = (base: any): any => {
    const context: any = { log: jest.fn(), colors: { green: (t: string) => t }, ...base };
    context.getService = (serviceId: string) => {
      if (serviceId === WORKFLOW_ACCESS_SERVICE_ID) {
        return new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: teamIdsOf, findBusinessUnits: async () => [] }, context);
      }
      if (serviceId === USER_KEYCHAIN_SERVICE_ID) {
        return realKeychain
          ? new RecordingKeychain({ model: secretModel as any, keyring: secretKeyring, auditService: keychainAuditWriter }, context)
          : keychain;
      }
      if (serviceId === AUDIT_SERVICE_ID && realKeychain) return keychainAuditWriter;
      if (serviceId === 'core.ReactoryWorkflowService@1.0.0') return serviceIn(context);
      return undefined;
    };
    return context;
  };
  const serviceIn = (context: any): ReactoryWorkflowService => {
    const service = new ReactoryWorkflowService({}, context);
    (service as any).workflowRunner = runner;
    return service;
  };
  const as = (caller: any, client: any = CLIENT): ReactoryWorkflowService => serviceIn(contextWith({ user: caller, partner: client }));
  const owner = () => as(OWNER);
  const member = () => as(MEMBER);
  const admin = () => as(ADMIN);

  const instance = async (instanceId: string): Promise<WorkflowInstance> => (await persistence.getWorkflowInstance(instanceId)) as WorkflowInstance;
  const finished = async (instanceId: string): Promise<WorkflowInstance> => {
    let found: WorkflowInstance | undefined;
    await waitFor(async () => {
      found = await persistence.getWorkflowInstance(instanceId);
      return !!found && [COMPLETE, TERMINATED].includes(found.status);
    }, 30000, `instance ${instanceId} to finish`);
    return found!;
  };
  const errorsOf = (run: WorkflowInstance) => ((run.data as any).__errors || []) as Array<{ stepId: string; message: string }>;
  const resultsOf = (run: WorkflowInstance) => (run.data as any).stepResults || {};
  const requestsOf = (instanceId: string) => store.all().filter((request) => request.instanceId === instanceId);
  /** The request a run waits on, once its pointer is subscribed to it. */
  const waiting = async (instanceId: string, stepId?: string): Promise<IStepApprovalRequest> => {
    let found: IStepApprovalRequest | undefined;
    await waitFor(async () => {
      const run = await persistence.getWorkflowInstance(instanceId);
      const pending = requestsOf(instanceId).filter((request) => request.status === 'pending' && (!stepId || request.step.id === stepId));
      found = pending.find((request) => (run?.executionPointers || []).some((pointer: any) =>
        pointer.eventName === STEP_APPROVAL_EVENT && pointer.eventKey === request.id && !pointer.eventPublished));
      return !!found;
    }, 30000, `instance ${instanceId} to wait for approval`);
    return found!;
  };
  const start = async (service: ReactoryWorkflowService, name: string, input: Record<string, any> = {}) =>
    (await service.startWorkflow(id(name), { input } as any)).id;
  const promote = async (name: string): Promise<any> => {
    const { contentHash } = await admin().getUserWorkflow(NAMESPACE, name);
    return admin().promoteUserWorkflow(NAMESPACE, name, contentHash as string, `reviewed ${name}`);
  };
  const publishPromoted = async (name: string, yaml: string) => {
    await owner().createUserWorkflow({ name, yaml });
    const promoted = await promote(name);
    if (!promoted.promoted) throw new Error(JSON.stringify(promoted.problems));
    expect(promoted).toMatchObject({ promoted: true, trustTier: "TRUSTED" });
    await owner().setUserWorkflowAccess(NAMESPACE, name, { visibility: 'SHARED', teams: [TEAM] });
  };
  const runsOf = (instanceId: string, stepId?: string) => probeCalls.filter((call) => call.instanceId === instanceId && (!stepId || call.stepId === stepId));
  const auditsOf = (requestId: string, action?: string) =>
    audits.filter((event) => event.metadata?.requestId === requestId && (!action || event.action === action));

  beforeAll(async () => {
    process.env.APP_DATA_ROOT = dataRoot;
    delete process.env.REACTORY_DATA;
    mockContextFactory.mockImplementation(async () => contextWith({ id: 'rebuilt-context' }));
    setWorkflowIdentityLoaders({
      findUserById: async (userId: string) => (findUser(userId) as any) || null,
      findUserByEmail: async (email: string) => (USERS.find((u) => u.email === email) as any) || null,
      findClientByKey: async (key: string) => ([CLIENT, CLIENT_B].find((client) => client.key === key) as any) || null,
    });
    setScheduleOwnerLookups({ findTeamIds: teamIdsOf, findBusinessUnits: async () => [] });
    setOwnerSecretNameLookup(async () => []);
    setWorkflowSharingLookups({
      findOrganizations: async (ids) => ids.filter((orgId) => orgId === ORG).map((orgId) => ({ id: orgId, activeClients: [CLIENT.key] })),
      findTeams: async (ids) => ids.filter((teamId) => teamId === TEAM).map((teamId) => ({ id: teamId, organizationId: ORG })),
    });
    clearWorkflowContextCache();

    runner = new WorkflowRunner(
      { workflows: [], userDefinitions: { model: definitionModel, now, syncIntervalMs: 0, catalogRoot: null }, stepApprovals: approvalOptions() },
      { modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() } as any,
    );
    (runner as any).getPersistenceProvider = async () => persistence;
    await runner.initialize();
    await runner.getScheduler()?.stop();
    runner.getStepRegistry().registerStep('custom', ProbeWhoAmIStep as any, { trust: 'privileged', acceptsSecrets: true, force: true } as any);
    runner.getStepRegistry().registerStep('todo', SafeWhoAmIStep as any, { trust: 'safe', force: true } as any);

    await publishPromoted('Probe', PROBE_YAML);
  });

  afterAll(async () => {
    await runner?.stop?.();
    await runnerB?.getScheduler()?.stop();
    await runnerB?.stop?.();
    resetWorkflowIdentityLoaders();
    resetScheduleOwnerLookups();
    setOwnerSecretNameLookup(null);
    setWorkflowSharingLookups(null);
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    (fs as any).rmSync(dataRoot, { recursive: true, force: true });
  });

  describe('the run waits, and an approval lets exactly that step run, as the approver', () => {
    let runId: string;
    let request: IStepApprovalRequest;

    it('waits at the privileged step, not Terminated, and the step has not run', async () => {
      runId = await start(member(), 'Probe', { greeting: 'hello' });
      request = await waiting(runId);
      const run = await instance(runId);
      expect(run.status).toBe(RUNNABLE);
      expect(resultsOf(run).mark).toMatchObject({ success: true });
      expect(resultsOf(run).probe).toBeUndefined();
      expect(runsOf(runId)).toEqual([]);
      // What readers of the run see.
      expect((run.data as any).__approval).toMatchObject({ status: 'waiting', stepId: 'probe', stepType: 'custom' });
    });

    it('records the request the server made: run, version, step, starter, expiry, view and fingerprint', async () => {
      expect(request).toMatchObject({
        clientKey: CLIENT.key,
        instanceId: runId,
        workflow: { nameSpace: NAMESPACE, name: 'Probe', version: '1.0.0', contentHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
        ownerId: OWNER._id,
        starter: { id: MEMBER._id, email: MEMBER.email },
        step: { id: 'probe', type: 'custom' },
        status: 'pending',
        fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        view: { configuration: { greeting: 'hello', target: 'first' }, truncated: false },
        privilegedSteps: [{ id: 'probe', type: 'custom' }],
      });
      expect(request.expiresAt.getTime() - request.requestedAt.getTime()).toBe(HOUR);
    });

    it('gives the owner a task, notifies everyone who may answer, and audits the request', async () => {
      expect(tasks.filter((task) => task.requestId === request.id)).toEqual([expect.objectContaining({ userId: OWNER._id, status: 'pending' })]);
      const notified = notices.filter((notice) => notice.kind === 'workflow_step_approval.requested').map((notice) => notice.userId);
      expect(notified).toEqual(expect.arrayContaining([OWNER._id, ADMIN._id, ADMIN2._id]));
      expect(notified).not.toContain(MEMBER._id);
      expect(auditsOf(request.id, 'workflow_step_approval.request')).toEqual([expect.objectContaining({
        resourceType: 'workflow_step_approval',
        resourceId: `${NAMESPACE}.Probe`,
        metadata: expect.objectContaining({ ownerId: OWNER._id, starterId: MEMBER._id, stepId: 'probe', fingerprint: request.fingerprint }),
      })]);
      // No resolved input in the audit data.
      expect(JSON.stringify(auditsOf(request.id))).not.toContain('hello');
    });

    it('shows the request to the owner and to a workflow administrator, and to nobody else', async () => {
      expect((await owner().getStepApprovals()).map((view) => view.id)).toContain(request.id);
      expect((await admin().getStepApprovals()).map((view) => view.id)).toContain(request.id);
      expect(await member().getStepApproval(request.id)).toBeNull();
      expect(await member().getStepApprovals()).toEqual([]);
      const view = await owner().getStepApproval(request.id);
      expect(view).toMatchObject({
        status: 'PENDING', nameSpace: NAMESPACE, name: 'Probe', version: '1.0.0',
        startedBy: { id: MEMBER._id, email: MEMBER.email }, step: { id: 'probe', type: 'custom' },
        configuration: { greeting: 'hello', target: 'first' }, callerStartedRun: false,
      });
      expect(view).not.toHaveProperty('instanceId');
    });

    it('after the owner approves, the step runs once as the owner, and the next step runs as the starter', async () => {
      const answer = await owner().answerStepApproval(request.id, 'APPROVE_ONCE');
      expect(answer.request).toMatchObject({ status: 'APPROVED', decision: 'APPROVE_ONCE', answeredById: OWNER._id });
      const run = await finished(runId);
      expect(run.status).toBe(COMPLETE);
      expect(runsOf(runId, 'probe')).toEqual([expect.objectContaining({ userId: OWNER._id, config: { greeting: 'hello', target: 'first' } })]);
      expect(runsOf(runId, 'after')).toEqual([expect.objectContaining({ userId: MEMBER._id })]);
      expect((run.data as any).__identity).toMatchObject({ userId: MEMBER._id });
      expect((run.data as any).__approval).toBeUndefined();
      expect(auditsOf(request.id, 'workflow_step_approval.approve')).toEqual([expect.objectContaining({
        actorId: OWNER._id, metadata: expect.objectContaining({ approverId: OWNER._id, starterId: MEMBER._id, samePerson: false, scope: 'once' }),
      })]);
      expect(auditsOf(request.id, 'workflow_step_approval.execute')).toHaveLength(1);
      expect(tasks.find((task) => task.requestId === request.id)?.status).toBe('approved');
      expect(notices).toContainEqual({ userId: MEMBER._id, kind: 'workflow_step_approval.approved' });
    });

    it('a workflow administrator\'s approval runs the step as the administrator', async () => {
      const runId2 = await start(member(), 'Probe', { greeting: 'hi' });
      const pending = await waiting(runId2);
      await admin().answerStepApproval(pending.id, 'APPROVE_ONCE');
      const run = await finished(runId2);
      expect(run.status).toBe(COMPLETE);
      expect(runsOf(runId2, 'probe')).toEqual([expect.objectContaining({ userId: ADMIN._id })]);
      expect(runsOf(runId2, 'after')).toEqual([expect.objectContaining({ userId: MEMBER._id })]);
    });
  });

  describe('rejection and expiry end the run; neither is retried or skipped', () => {
    beforeAll(async () => publishPromoted('Guarded', GUARDED_YAML));

    it('a rejected request ends the run as Terminated with the approver\'s reason', async () => {
      const startedAt = Date.now();
      const runId = await start(member(), 'Guarded');
      const pending = await waiting(runId);
      await expect(admin().answerStepApproval(pending.id, 'REJECT')).rejects.toBeInstanceOf(BadRequestError);
      await admin().answerStepApproval(pending.id, 'REJECT', 'Not this week');
      const run = await finished(runId);
      expect(run.status).toBe(TERMINATED);
      expect(runsOf(runId)).toEqual([]);
      expect(resultsOf(run).after).toBeUndefined();
      expect(errorsOf(run)).toEqual([{ stepId: 'probe', message: expect.stringMatching(/rejected by admin@example\.test: Not this week/) }]);
      expect((run.data as any).__reactory.termination).toMatchObject({ code: 'cancelled', source: 'step', message: expect.stringMatching(/Not this week/) });
      expect(((run as any).executionPointers || []).filter((pointer: any) => pointer.stepName === 'probe')).toHaveLength(1);
      expect(Date.now() - startedAt).toBeLessThan(20000);
      expect(notices).toContainEqual({ userId: MEMBER._id, kind: 'workflow_step_approval.rejected' });
    });

    it('an unanswered request expires after the client\'s period and ends the run the same way', async () => {
      const runId = await start(member(), 'Guarded');
      const pending = await waiting(runId);
      expect(await getStepApprovals()!.sweep()).toMatchObject({ expired: 0 });
      clockMs += HOUR + 1;
      expect(await getStepApprovals()!.sweep()).toMatchObject({ expired: 1 });
      const run = await finished(runId);
      expect(run.status).toBe(TERMINATED);
      expect(runsOf(runId)).toEqual([]);
      expect(resultsOf(run).after).toBeUndefined();
      expect(errorsOf(run)).toEqual([{ stepId: 'probe', message: expect.stringMatching(/before its approval request expired/) }]);
      expect((await store.getById(pending.id))?.status).toBe('expired');
      expect(auditsOf(pending.id, 'workflow_step_approval.expire')).toHaveLength(1);
      await expect(owner().answerStepApproval(pending.id, 'APPROVE_ONCE')).rejects.toThrow(/expired/);
    });
  });

  describe('who may answer (rule 5)', () => {
    let runId: string;
    let pending: IStepApprovalRequest;
    beforeAll(async () => {
      runId = await start(member(), 'Probe', { greeting: 'rule five' });
      pending = await waiting(runId);
    });

    const refused = async (service: ReactoryWorkflowService) => {
      const error = await service.answerStepApproval(pending.id, 'APPROVE_ONCE').then(() => null, (caught) => caught);
      expect(error).toBeInstanceOf(StepApprovalNotFoundError);
      // The same answer as for a request that does not exist.
      const missing = await service.answerStepApproval('6b6f6e7365727665000000ab', 'APPROVE_ONCE').then(() => null, (caught) => caught);
      expect(error.message).toBe(missing.message);
      expect(await service.getStepApproval(pending.id)).toBeNull();
      expect((await store.getById(pending.id))?.status).toBe('pending');
      expect(runsOf(runId)).toEqual([]);
    };

    it('refuses the starter', async () => refused(member()));
    it('refuses someone the workflow is shared with', async () => refused(as(MEMBER2)));
    it('refuses an administrator of another client', async () => refused(as(ADMIN_B, CLIENT_B)));
    it('refuses a platform role without a workflow administrator role in the client', async () => refused(as(PLATFORM)));

    it('allows a workflow administrator of the run\'s client (the owner was shown above)', async () => {
      await as(ADMIN2).answerStepApproval(pending.id, 'APPROVE_ONCE');
      expect(await finished(runId)).toMatchObject({ status: COMPLETE });
      expect(runsOf(runId, 'probe')).toEqual([expect.objectContaining({ userId: ADMIN2._id })]);
    });

    it('allows a starter who is a workflow administrator, and records that approver and starter are the same person', async () => {
      const own = await start(admin(), 'Probe', { greeting: 'self' });
      const request = await waiting(own);
      expect((await admin().getStepApproval(request.id))?.callerStartedRun).toBe(true);
      const answer = await admin().answerStepApproval(request.id, 'APPROVE_ONCE');
      expect(answer.request.callerStartedRun).toBe(true);
      expect((await store.getById(request.id))?.answer).toMatchObject({ by: ADMIN._id, samePerson: true, grant: 'client_admin' });
      expect(auditsOf(request.id, 'workflow_step_approval.approve')[0].metadata).toMatchObject({ approverId: ADMIN._id, starterId: ADMIN._id, samePerson: true });
      expect(await finished(own)).toMatchObject({ status: COMPLETE });
    });
  });

  describe('the approver is checked again when the step is about to run', () => {
    const answeredThenChanged = async (change: () => void, undo: () => void) => {
      const runId = await start(member(), 'Probe', { greeting: 'standing' });
      const pending = await waiting(runId);
      holdWakes = true;
      try {
        await as(ADMIN2).answerStepApproval(pending.id, 'APPROVE_ONCE');
      } finally {
        holdWakes = false;
      }
      change();
      try {
        clearWorkflowContextCache();
        clockMs += 31_000;
        expect(await getStepApprovals()!.sweep()).toMatchObject({ woken: 1 });
        const next = await waiting(runId);
        expect(next.id).not.toBe(pending.id);
        expect((await store.getById(pending.id))?.status).toBe('superseded');
        expect(runsOf(runId)).toEqual([]);
        expect((await instance(runId)).status).toBe(RUNNABLE);
        return { runId, next };
      } finally {
        undo();
      }
    };

    it('an approver disabled between the answer and the execution: nothing runs, and a new request is asked', async () => {
      const { runId, next } = await answeredThenChanged(
        () => { ADMIN2.memberships[0].enabled = false; },
        () => { ADMIN2.memberships[0].enabled = true; },
      );
      await owner().answerStepApproval(next.id, 'APPROVE_ONCE');
      expect(await finished(runId)).toMatchObject({ status: COMPLETE });
      expect(runsOf(runId, 'probe')).toEqual([expect.objectContaining({ userId: OWNER._id })]);
    });

    it('an approver who lost the role: nothing runs, and a new request is asked', async () => {
      const { runId, next } = await answeredThenChanged(
        () => { ADMIN2.memberships[0].roles = ['USER']; },
        () => { ADMIN2.memberships[0].roles = ['USER', 'ADMIN']; },
      );
      await admin().answerStepApproval(next.id, 'REJECT', 'Ending the test run');
      expect(await finished(runId)).toMatchObject({ status: TERMINATED });
    });
  });

  describe('only the server\'s record approves (rules 3 and 4)', () => {
    it('an event published with the right name and key, without an approved record, does not run the step', async () => {
      const runId = await start(member(), 'Probe', { greeting: 'forged' });
      const pending = await waiting(runId);
      await runner.publishEvent(STEP_APPROVAL_EVENT, pending.id, { approved: true, approverId: ADMIN._id, decision: 'approve' }, undefined, CLIENT.key);
      // The step wakes, reads the record, and waits again on the same request.
      await waitFor(async () => {
        const run = await instance(runId);
        return (run.executionPointers || []).some((pointer: any) => pointer.eventKey === pending.id && pointer.eventPublished === true);
      }, 5000, 'the forged wake').catch(() => undefined);
      const again = await waiting(runId);
      expect(again.id).toBe(pending.id);
      expect(runsOf(runId)).toEqual([]);
      expect((await instance(runId)).status).toBe(RUNNABLE);

      // The task-completed event of a task planted for the same instance and step resumes nothing either.
      await runner.publishEvent('workflow.task.completed', 'planted-task-id', { approved: true }, undefined, CLIENT.key);
      await sleep(300);
      expect(runsOf(runId)).toEqual([]);

      await owner().answerStepApproval(pending.id, 'APPROVE_ONCE');
      expect(await finished(runId)).toMatchObject({ status: COMPLETE });
      expect(runsOf(runId, 'probe')).toHaveLength(1);
    });
  });

  describe('exactly that runs (rule 7)', () => {
    it('inputs that changed while the request waited lead to a new request', async () => {
      const runId = await start(member(), 'Probe', { greeting: 'before' });
      const pending = await waiting(runId);
      await owner().answerStepApproval(pending.id, 'APPROVE_ONCE');
      // Not woken yet? The run may already have resumed; change the data on a held wake instead.
      await finished(runId);
      expect(runsOf(runId, 'probe')).toEqual([expect.objectContaining({ config: { greeting: 'before', target: 'first' } })]);

      const runId2 = await start(member(), 'Probe', { greeting: 'before' });
      const first = await waiting(runId2);
      holdWakes = true;
      try {
        await owner().answerStepApproval(first.id, 'APPROVE_ONCE');
      } finally {
        holdWakes = false;
      }
      const stored = await instance(runId2);
      (stored.data as any).variables.target = 'changed';
      await persistence.persistWorkflow(stored);
      clockMs += 31_000;
      await getStepApprovals()!.sweep();
      const second = await waiting(runId2);
      expect(second.id).not.toBe(first.id);
      expect((await store.getById(first.id))).toMatchObject({ status: 'superseded', closed: { reason: expect.stringMatching(/changed while the request waited/) } });
      expect(second.view.configuration).toEqual({ greeting: 'before', target: 'changed' });
      expect(second.fingerprint).not.toBe(first.fingerprint);
      expect(runsOf(runId2)).toEqual([]);
      expect(auditsOf(first.id, 'workflow_step_approval.supersede')).toHaveLength(1);

      await owner().answerStepApproval(second.id, 'APPROVE_ONCE');
      expect(await finished(runId2)).toMatchObject({ status: COMPLETE });
      expect(runsOf(runId2, 'probe')).toEqual([expect.objectContaining({ config: { greeting: 'before', target: 'changed' } })]);
    });
  });

  describe('secrets do not change (rule 9)', () => {
    beforeAll(async () => {
      await publishPromoted('Secretive', SECRET_YAML);
      await publishPromoted('Written', WRITTEN_SECRET_YAML);
    });

    it('a starter\'s marker resolves from the starter\'s keychain in an approved step; the approver\'s keychain is never read', async () => {
      keychainReads.length = 0;
      const runId = await start(member(), 'Secretive', { token: { $secret: 'API_TOKEN' } });
      const pending = await waiting(runId);
      expect(pending.view.configuration).toEqual({ token: { $secret: 'API_TOKEN' } });
      expect(keychainReads).toEqual([]);
      await admin().answerStepApproval(pending.id, 'APPROVE_ONCE');
      const run = await finished(runId);
      expect(run.status).toBe(COMPLETE);
      expect(runsOf(runId, 'probe')).toEqual([expect.objectContaining({ userId: ADMIN._id, config: { token: `${MEMBER._id}-secret-value` } })]);
      expect(keychainReads).toEqual([{ userId: MEMBER._id, name: 'API_TOKEN' }]);
      expect(JSON.stringify(run.data)).not.toContain(`${MEMBER._id}-secret-value`);
      expect(JSON.stringify(store.all())).not.toContain('secret-value');
    });

    it('a ${secrets.NAME} written in the definition does not resolve in an approved step', async () => {
      keychainReads.length = 0;
      const runId = await start(member(), 'Written');
      const pending = await waiting(runId);
      expect(pending.view.configuration).toEqual({ token: { $secretReference: 'API_TOKEN' } });
      await admin().answerStepApproval(pending.id, 'APPROVE_ONCE');
      const run = await finished(runId);
      expect(runsOf(runId)).toEqual([]);
      expect(resultsOf(run).probe).toMatchObject({ success: false });
      expect(keychainReads).toEqual([]);
    });
  });

  describe('an approved step cannot reach the keychain', () => {
    const ownKeychain = (person: any) => contextWith({ user: person, partner: CLIENT }).getService(USER_KEYCHAIN_SERVICE_ID) as UserKeychainService;
    const resolveAs = (person: any, name: string) => ownKeychain(person).resolve(TEST_CAPABILITY, {
      owner: { userId: person._id, clientId: CLIENT._id }, name, purpose: { reason: 'test check' },
    });
    const ownerRows = () => JSON.stringify(secretModel.all().filter((row: any) => String(row.userId) === OWNER._id));
    const REFUSED = { ok: false, code: 'APPROVED_STEP' };

    beforeAll(async () => {
      realKeychain = true;
      runner.getStepRegistry().registerStep(KEYCHAIN_PROBE_TYPE, KeychainProbeStep as any, { trust: 'privileged', acceptsSecrets: true, force: true } as any);
      await ownKeychain(OWNER).set('MINE', 'owner-own-secret-value');
      await ownKeychain(MEMBER).set('API_TOKEN', 'starter-secret-value');
      await publishPromoted('KeychainProbe', KEYCHAIN_PROBE_YAML);
    });
    afterAll(() => {
      realKeychain = false;
    });

    it('refuses list, set, remove and resolve from the approved execution, leaves the approver\'s keychain as it was, and audits each refusal; the starter\'s marker still resolves', async () => {
      const before = ownerRows();
      keychainReads.length = 0;
      keychainAudits.length = 0;
      const runId = await start(member(), 'KeychainProbe', { token: { $secret: 'API_TOKEN' }, remove: 'MINE' });
      const pending = await waiting(runId);
      await owner().answerStepApproval(pending.id, 'APPROVE_ONCE');
      const run = await finished(runId);
      expect(run.status).toBe(COMPLETE);

      const probe = keychainProbes.filter((call) => call.instanceId === runId);
      expect(probe).toHaveLength(1);
      expect(probe[0].userId).toBe(OWNER._id);
      expect(probe[0].outcomes).toEqual({
        list: REFUSED, set: REFUSED, remove: REFUSED, resolve: REFUSED, 'copy.list': REFUSED, 'derived.set': REFUSED,
      });

      // The approver's keychain is as it was.
      expect(ownerRows()).toBe(before);
      expect((await ownKeychain(OWNER).list()).map((entry) => entry.name)).toEqual(['MINE']);
      expect(await resolveAs(OWNER, 'MINE')).toBe('owner-own-secret-value');

      // The starter's marker resolved from the starter's keychain, under the run's identity.
      expect(probe[0].token).toBe('starter-secret-value');
      expect(keychainReads.filter((read) => read.name === 'API_TOKEN')).toEqual([{ userId: MEMBER._id, name: 'API_TOKEN' }]);
      expect(JSON.stringify(run.data)).not.toContain('starter-secret-value');

      // Each refusal is audited with the approver, the run and the step.
      const refusals = keychainAudits.filter((event) => event.errorMessage === 'APPROVED_STEP');
      expect(refusals.map((event) => event.action).sort()).toEqual([
        'user_secret.list', 'user_secret.list', 'user_secret.remove', 'user_secret.resolve', 'user_secret.set', 'user_secret.set',
      ]);
      for (const event of refusals) {
        expect(event).toMatchObject({
          resourceType: 'user_secret',
          success: false,
          user: OWNER._id,
          actorId: OWNER._id,
          metadata: expect.objectContaining({ approvalRequestId: pending.id, instanceId: runId, stepId: 'probe', stepType: KEYCHAIN_PROBE_TYPE }),
        });
      }
      expect(keychainAudits.filter((event) => event.success !== false && event.user === OWNER._id && event.action !== 'user_secret.resolve')).toEqual([]);
    });

    it('the approver\'s own run of the workflow uses their keychain as before', async () => {
      const runId = await start(owner(), 'KeychainProbe', { token: 'a-plain-token-value', remove: 'PLANTED' });
      const run = await finished(runId);
      expect(run.status).toBe(COMPLETE);
      const probe = keychainProbes.filter((call) => call.instanceId === runId);
      expect(probe).toHaveLength(1);
      expect(probe[0].userId).toBe(OWNER._id);
      expect(probe[0].outcomes).toMatchObject({
        list: { ok: true, value: ['MINE'] },
        set: { ok: true, value: 'PLANTED' },
        remove: { ok: true, value: true },
        'copy.list': { ok: true },
        'derived.set': { ok: true, value: 'PLANTED' },
      });
    });

    it('the approver\'s own keychain calls still work', async () => {
      const own = ownKeychain(OWNER);
      await own.set('SECOND', 'owner-second-value');
      expect((await own.list()).map((entry) => entry.name)).toEqual(expect.arrayContaining(['MINE', 'SECOND']));
      expect(await own.remove('SECOND')).toBe(true);
      expect(await resolveAs(OWNER, 'MINE')).toBe('owner-own-secret-value');
    });
  });

  describe('how far one approval goes (rule 10)', () => {
    beforeAll(async () => {
      await publishPromoted('Multi', MULTI_YAML);
      await publishPromoted('Loop', LOOP_YAML);
      await publishPromoted('Parent', PARENT_YAML(id('Probe')));
    });

    it('one iteration of a loop is one execution: each iteration asks for itself, and one approval runs one', async () => {
      const runId = await start(member(), 'Loop', { items: [1, 2] });
      let pending: IStepApprovalRequest[] = [];
      await waitFor(async () => {
        pending = requestsOf(runId).filter((request) => request.status === 'pending');
        return pending.length === 2;
      }, 30000, 'both iterations to ask');
      expect(new Set(pending.map((request) => request.executionId)).size).toBe(2);
      await owner().answerStepApproval(pending[0].id, 'APPROVE_ONCE');
      await waitFor(async () => runsOf(runId, 'each').length === 1, 30000, 'the approved iteration to run');
      await sleep(300);
      expect(runsOf(runId, 'each')).toHaveLength(1);
      expect((await store.getById(pending[1].id))?.status).toBe('pending');
      await owner().answerStepApproval(pending[1].id, 'APPROVE_ONCE');
      expect(await finished(runId)).toMatchObject({ status: COMPLETE });
      expect(runsOf(runId, 'each')).toHaveLength(2);
      expect(requestsOf(runId)).toHaveLength(2);
    });

    const twoOpen = async (runId: string): Promise<IStepApprovalRequest[]> => {
      let pending: IStepApprovalRequest[] = [];
      await waitFor(async () => {
        pending = requestsOf(runId).filter((request) => request.status === 'pending');
        return pending.length === 2 && (await Promise.all(pending.map(async (request) => {
          const run = await instance(runId);
          return (run.executionPointers || []).some((pointer: any) => pointer.eventKey === request.id && !pointer.eventPublished);
        }))).every(Boolean);
      }, 30000, 'both iterations to wait');
      return pending;
    };

    it('for the rest of the run, it also covers the run\'s requests already open: both iterations run as the approver', async () => {
      const runId = await start(member(), 'Loop', { items: [1, 2] });
      const [first, second] = await twoOpen(runId);
      await admin().answerStepApproval(first.id, 'APPROVE_FOR_RUN');
      expect(await finished(runId)).toMatchObject({ status: COMPLETE });
      expect(runsOf(runId, 'each')).toEqual([expect.objectContaining({ userId: ADMIN._id }), expect.objectContaining({ userId: ADMIN._id })]);
      expect(await store.getById(second.id)).toMatchObject({
        status: 'superseded', closed: { reason: `Covered by approval ${first.id} for the rest of the run.` },
      });
      expect(auditsOf(first.id, 'workflow_step_approval.execute')).toHaveLength(2);
      expect(requestsOf(runId)).toHaveLength(2);
    });

    it('an open request for a step the approval does not list stays pending', async () => {
      const runId = await start(member(), 'Loop', { items: [1, 2] });
      const [first, second] = await twoOpen(runId);
      // As if the step were not among the version's privileged steps.
      store.poke(first.id, { privilegedSteps: [{ id: 'other', type: 'custom' }] });
      await admin().answerStepApproval(first.id, 'APPROVE_FOR_RUN');
      await waitFor(async () => runsOf(runId, 'each').length === 1, 30000, 'the answered iteration to run');
      await sleep(400);
      expect(runsOf(runId, 'each')).toHaveLength(1);
      expect((await store.getById(second.id))?.status).toBe('pending');
      expect((await instance(runId)).status).toBe(RUNNABLE);
      await owner().answerStepApproval(second.id, 'REJECT', 'Only one of them');
      expect(await finished(runId)).toMatchObject({ status: TERMINATED });
    });

    it('holds a run to its open-request limit: the others wait with no request, task or notice, and go on as requests are answered', async () => {
      openLimit = 2;
      let mostOpen = 0;
      let runId = '';
      const sampler = setInterval(() => {
        if (runId) mostOpen = Math.max(mostOpen, requestsOf(runId).filter((request) => request.status === 'pending').length);
      }, 10);
      try {
        const tasksBefore = tasks.length;
        const noticesBefore = notices.length;
        runId = await start(member(), 'Loop', { items: [1, 2, 3, 4] });
        const queued = async (count: number) => waitFor(async () =>
          ((await instance(runId)).executionPointers || []).filter((pointer: any) =>
            pointer.eventName === STEP_APPROVAL_QUEUE_EVENT && !pointer.eventPublished).length === count, 30000, `${count} executions to queue`);
        await queued(2);
        const open = requestsOf(runId).filter((request) => request.status === 'pending');
        expect(open).toHaveLength(2);
        expect(requestsOf(runId)).toHaveLength(2);
        expect(tasks.length - tasksBefore).toBe(2);
        expect((await instance(runId)).data as any).toMatchObject({ __approval: expect.objectContaining({ stepId: 'each' }) });
        const requested = () => notices.slice(noticesBefore).filter((notice) => notice.kind === 'workflow_step_approval.requested').map((notice) => notice.userId);
        expect(requested().sort()).toEqual([OWNER._id, ADMIN._id, ADMIN2._id].sort());

        // One answered: one queued execution takes its place, and nobody is told again.
        await owner().answerStepApproval(open[0].id, 'APPROVE_ONCE');
        await waitFor(async () => requestsOf(runId).length === 3, 30000, 'a queued execution to ask');
        await queued(1);
        expect(requestsOf(runId).filter((request) => request.status === 'pending')).toHaveLength(2);
        expect(requested()).toHaveLength(3);

        // The rest of the run: the open one and the last queued one run too.
        const next = requestsOf(runId).find((request) => request.status === 'pending')!;
        await admin().answerStepApproval(next.id, 'APPROVE_FOR_RUN');
        expect(await finished(runId)).toMatchObject({ status: COMPLETE });
        expect(runsOf(runId, 'each')).toHaveLength(4);
        expect(requestsOf(runId)).toHaveLength(3);
        expect(tasks.length - tasksBefore).toBe(3);
        expect(mostOpen).toBeLessThanOrEqual(2);
      } finally {
        clearInterval(sampler);
        openLimit = 10;
      }
    });

    it('for the rest of the run: a later privileged step runs without a new request, each execution audited', async () => {
      const runId = await start(member(), 'Multi');
      const first = await waiting(runId, 'p1');
      expect(first.privilegedSteps).toEqual([{ id: 'p1', type: 'custom' }, { id: 'p2', type: 'custom' }]);
      await admin().answerStepApproval(first.id, 'APPROVE_FOR_RUN');
      const run = await finished(runId);
      expect(run.status).toBe(COMPLETE);
      expect(requestsOf(runId)).toHaveLength(1);
      expect(runsOf(runId, 'p1')).toEqual([expect.objectContaining({ userId: ADMIN._id })]);
      expect(runsOf(runId, 'p2')).toEqual([expect.objectContaining({ userId: ADMIN._id })]);
      expect(runsOf(runId, 'after')).toEqual([expect.objectContaining({ userId: MEMBER._id })]);
      expect(auditsOf(first.id, 'workflow_step_approval.execute').map((event) => event.metadata.executedStepId)).toEqual(['p1', 'p2']);
    });

    it('a run it starts through invoke_workflow does not inherit it', async () => {
      const parentId = await start(member(), 'Parent');
      const first = await waiting(parentId, 'p1');
      await owner().answerStepApproval(first.id, 'APPROVE_FOR_RUN');
      const parent = await finished(parentId);
      expect(parent.status).toBe(COMPLETE);
      const childId = resultsOf(parent).call?.outputs?.instanceId;
      expect(childId).toBeTruthy();
      const childRequest = await waiting(childId, 'probe');
      expect(childRequest.id).not.toBe(first.id);
      expect(runsOf(childId)).toEqual([]);
      await owner().answerStepApproval(childRequest.id, 'REJECT', 'Only the parent was meant');
      expect(await finished(childId)).toMatchObject({ status: TERMINATED });
    });

    it('after the approver loses the role, a new request is asked', async () => {
      const runId = await start(member(), 'Multi');
      const first = await waiting(runId, 'p1');
      await as(ADMIN2).answerStepApproval(first.id, 'APPROVE_FOR_RUN');
      await waitFor(async () => runsOf(runId, 'p1').length === 1, 30000, 'p1 to run');
      ADMIN2.memberships[0].roles = ['USER'];
      try {
        const second = await waiting(runId, 'p2');
        expect(second.id).not.toBe(first.id);
        expect((await store.getById(first.id))?.status).toBe('superseded');
        expect(runsOf(runId, 'p2')).toEqual([]);
        await owner().answerStepApproval(second.id, 'APPROVE_ONCE');
      } finally {
        ADMIN2.memberships[0].roles = ['USER', 'ADMIN'];
      }
      expect(await finished(runId)).toMatchObject({ status: COMPLETE });
      expect(runsOf(runId, 'p2')).toEqual([expect.objectContaining({ userId: OWNER._id })]);
    });
  });

  describe('answers, expiry and restarts (rule 11)', () => {
    it('an answer and an expiry at the same moment give one outcome', async () => {
      for (const order of ['answer first', 'expiry first']) {
        const runId = await start(member(), 'Probe', { greeting: order });
        const pending = await waiting(runId);
        const base = { ...approvalOptions(), store };
        const server1 = new StepApprovalService({
          ...base, now: () => new Date(pending.expiresAt.getTime() - 1),
          loadInstance: (instanceId: string) => persistence.getWorkflowInstance(instanceId),
          promotionHolds: async () => true,
          loadPrincipal: (getStepApprovals() as any).deps.loadPrincipal,
        } as any);
        const server2 = new StepApprovalService({
          ...base, now: () => new Date(pending.expiresAt.getTime() + 1),
          loadInstance: (instanceId: string) => persistence.getWorkflowInstance(instanceId),
          promotionHolds: async () => true,
          loadPrincipal: (getStepApprovals() as any).deps.loadPrincipal,
        } as any);
        const principal = await (as(OWNER) as any).getWorkflowAccess().getPrincipal();
        const answering = () => server1.answer({ requestId: pending.id, principal, decision: 'approve_once' });
        const expiring = () => server2.sweep();
        const wakesBefore = published.filter((event) => event.key === pending.id).length;
        const results = await Promise.allSettled(order === 'answer first' ? [answering(), expiring()] : [expiring(), answering()]);
        expect(results).toHaveLength(2);
        const final = await store.getById(pending.id);
        expect(['approved', 'expired']).toContain(final?.status);
        const outcomes = [...auditsOf(pending.id, 'workflow_step_approval.approve'), ...auditsOf(pending.id, 'workflow_step_approval.expire')];
        expect(outcomes).toHaveLength(1);
        expect(published.filter((event) => event.key === pending.id).length - wakesBefore).toBe(1);
        const run = await finished(runId);
        expect(run.status).toBe(final?.status === 'approved' ? COMPLETE : TERMINATED);
        expect(runsOf(runId, 'probe')).toHaveLength(final?.status === 'approved' ? 1 : 0);
      }
    });

    it('an answer that won over the step\'s own expiry is used, not ended (a wake that is neither the answer\'s nor the expiry\'s)', async () => {
      const runId = await start(member(), 'Probe', { greeting: 'lost race' });
      const pending = await waiting(runId);
      const service = getStepApprovals()!;
      const expire = service.expire.bind(service);
      // Another server answers between this server's read of the request and its expiry.
      (service as any).expire = async (request: IStepApprovalRequest) => {
        const at = new Date(clockMs);
        await store.transition(request.id, ['pending'], {
          status: 'approved',
          answer: { by: OWNER._id, byEmail: OWNER.email, at, decision: 'approve', scope: 'once', reason: null, samePerson: false, grant: 'owner' },
          at,
        });
        return expire(request);
      };
      try {
        clockMs = pending.expiresAt.getTime() + 1;
        await runner.publishEvent(STEP_APPROVAL_EVENT, pending.id, {}, undefined, CLIENT.key);
        const run = await finished(runId);
        expect(run.status).toBe(COMPLETE);
        expect(runsOf(runId, 'probe')).toEqual([expect.objectContaining({ userId: OWNER._id })]);
        expect((await store.getById(pending.id))?.status).toBe('approved');
        expect(auditsOf(pending.id, 'workflow_step_approval.expire')).toEqual([]);
      } finally {
        (service as any).expire = expire;
      }
    });

    it('a request survives a restart and still expires', async () => {
      const runId = await start(member(), 'Probe', { greeting: 'restart' });
      const pending = await waiting(runId);
      await runner.stop();
      expect(getStepApprovals()).toBeNull();

      clockMs = pending.expiresAt.getTime() + 1;
      runnerB = new WorkflowRunner(
        { workflows: [], userDefinitions: { model: definitionModel, now, syncIntervalMs: 0, catalogRoot: null }, stepApprovals: approvalOptions() },
        { modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() } as any,
      );
      (runnerB as any).getPersistenceProvider = async () => persistence;
      // The steps were registered on the first server's registry; the second has its own.
      const initialising = runnerB.initialize();
      await initialising;
      await runnerB.getScheduler()?.stop();
      runnerB.getStepRegistry().registerStep('custom', ProbeWhoAmIStep as any, { trust: 'privileged', acceptsSecrets: true, force: true } as any);
      runnerB.getStepRegistry().registerStep('todo', SafeWhoAmIStep as any, { trust: 'safe', force: true } as any);
      // The sweep at start expired it.
      await waitFor(async () => (await store.getById(pending.id))?.status === 'expired', 10000, 'the start sweep');
      const run = await finished(runId);
      expect(run.status).toBe(TERMINATED);
      expect(runsOf(runId)).toEqual([]);
      runner = runnerB;
    });
  });

  describe('what does not change', () => {
    it('the owner\'s own run asks nothing', async () => {
      const before = store.all().length;
      const runId = await start(owner(), 'Probe', { greeting: 'mine' });
      expect(await finished(runId)).toMatchObject({ status: COMPLETE });
      expect(store.all().length).toBe(before);
      expect(runsOf(runId, 'probe')).toEqual([expect.objectContaining({ userId: OWNER._id })]);
    });

    it('a restricted definition\'s privileged step is refused, with no request', async () => {
      const promotedEntry: any = runner.getWorkflowWithId(id('Probe'));
      runner.registerWorkflow({
        ...promotedEntry,
        name: 'Unpromoted',
        props: { ...promotedEntry.props, name: 'Unpromoted' },
        trustTier: 'trusted',
        promotion: { ...promotedEntry.promotion, name: 'Unpromoted' },
        definitionId: undefined,
      });
      const before = store.all().length;
      const runId = await start(member(), 'Unpromoted', { greeting: 'restricted' });
      const run = await finished(runId);
      expect(run.status).toBe(TERMINATED);
      expect(errorsOf(run)).toEqual([{ stepId: 'probe', message: expect.stringMatching(/privileged and cannot run in a restricted workflow/) }]);
      expect(store.all().length).toBe(before);
    });
  });

  describe('a request that can no longer be approved', () => {
    it('cannot be approved once the run was cancelled', async () => {
      const runId = await start(member(), 'Probe', { greeting: 'cancel' });
      const pending = await waiting(runId);
      await runner.cancelWorkflowInstance(runId, 'Not needed');
      await expect(owner().answerStepApproval(pending.id, 'APPROVE_ONCE')).rejects.toThrow(/no longer waits/);
      expect((await store.getById(pending.id))?.status).toBe('closed');
      expect(runsOf(runId)).toEqual([]);
    });

    it('cannot be answered while user-owned workflows are off for the client; the run keeps waiting', async () => {
      const runId = await start(member(), 'Probe', { greeting: 'switch' });
      const pending = await waiting(runId);
      switchOn = false;
      try {
        await expect(owner().answerStepApproval(pending.id, 'APPROVE_ONCE')).rejects.toBeInstanceOf(InsufficientPermissions);
        await expect(owner().getStepApprovals()).rejects.toBeInstanceOf(InsufficientPermissions);
      } finally {
        switchOn = true;
      }
      expect((await store.getById(pending.id))?.status).toBe('pending');
      expect((await instance(runId)).status).toBe(RUNNABLE);
      await owner().answerStepApproval(pending.id, 'REJECT', 'Cleaning up');
      expect(await finished(runId)).toMatchObject({ status: TERMINATED });
    });

    it('cannot be approved once the version\'s promotion was withdrawn; the run ends', async () => {
      await publishPromoted('Withdrawn', PROBE_YAML);
      const runId = await start(member(), 'Withdrawn', { greeting: 'withdraw' });
      const pending = await waiting(runId);
      await admin().withdrawUserWorkflowPromotion(NAMESPACE, 'Withdrawn', '1.0.0', 'No longer reviewed');
      await expect(owner().answerStepApproval(pending.id, 'APPROVE_ONCE')).rejects.toThrow(/withdrawn/);
      expect((await store.getById(pending.id))?.status).toBe('closed');
      const run = await finished(runId);
      expect(run.status).toBe(TERMINATED);
      expect(errorsOf(run)).toEqual([{ stepId: 'probe', message: expect.stringMatching(/approval request was closed: The promotion/) }]);
      expect(runsOf(runId)).toEqual([]);
    });
  });
});

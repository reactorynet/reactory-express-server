/**
 * WP-41 end to end: a user's own schedule fires as its owner, and a secret
 * from the owner's keychain reaches the step that asked for it, without its
 * value being saved anywhere.
 *
 * Real: the workflow service (the schedule is created through it, as GraphQL
 * would), the access service, the schedule store (in-memory model), the
 * scheduler with its real firing checks, the runner and a workflow-es host
 * with in-memory persistence, the YAML step engine with its secret resolution
 * and redaction, and the keychain service with real encryption (in-memory
 * model). The cron fires when the test says so.
 */
const mockContextFactory = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

/** Every line written to an instance log or the server log. */
const mockLogLines: string[] = [];
const mockRecord = (level: string, message: unknown, meta?: unknown) => {
  let text = `${level} ${String(message)}`;
  if (meta !== undefined) {
    try {
      text += ` ${JSON.stringify(meta)}`;
    } catch {
      text += ' [unserialisable meta]';
    }
  }
  mockLogLines.push(text);
};

jest.mock('@reactory/server-modules/reactory-core/workflow/InstanceResourceManager', () => {
  const registry = new Map<string, any>();
  class InstanceResourceManager {
    constructor(_ns: string, _name: string, _version: string, private readonly instanceId: string) {}
    static register(id: string, manager: any) { registry.set(id, manager); }
    static forInstance(id: string) { return registry.get(id) || null; }
    static unregister(id: string) { registry.delete(id); }
    debug(message: unknown, meta?: unknown) { mockRecord('debug', message, meta); }
    info(message: unknown, meta?: unknown) { mockRecord('info', message, meta); }
    warn(message: unknown, meta?: unknown) { mockRecord('warn', message, meta); }
    error(message: unknown, meta?: unknown) { mockRecord('error', message, meta); }
    async close() { registry.delete(this.instanceId); }
  }
  return { __esModule: true, InstanceResourceManager };
});

jest.mock('../../../../../logging', () => {
  const write = (level: string) => (message: unknown, meta?: unknown) => mockRecord(`server:${level}`, message, meta);
  const logger = { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error'), log: write('log') };
  return { __esModule: true, default: logger, ...logger };
});

jest.mock('node-cron', () => require('./support/fakes').fakeCron);
jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));
jest.mock('@reactorynet/workflow-es-mongodb', () => ({
  MongoDBPersistence: jest.fn(() => ({ connect: jest.fn(), close: jest.fn() })),
}));
jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

import crypto from 'crypto';
import { configureWorkflow, MemoryPersistenceProvider, WorkflowInstance } from '@reactorynet/workflow-es';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import { WorkflowRunner, IWorkflow } from '../../WorkflowRunner/WorkflowRunner';
import { WorkflowScheduler } from '../Scheduler';
import { MongoScheduleStore } from '../MongoScheduleStore';
import { resetScheduleOwnerLookups, setScheduleOwnerLookups } from '../scheduleOwner';
import ReactoryWorkflowService from '../../../services/Workflow/ReactoryWorkflowService';
import { setOwnerSecretNameLookup } from '../../../services/Workflow/ownedSchedules';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../access/WorkflowAccessService';
import { YamlStepRegistry } from '../../YamlFlow/steps/registry/YamlStepRegistry';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../YamlFlow/execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';
import UserKeychainService from '../../../services/Keychain/UserKeychainService';
import { USER_KEYCHAIN_SERVICE_ID } from '../../../services/Keychain/errors';
import { createInMemoryUserSecretModel } from '../../../services/Keychain/__tests__/support/inMemoryUserSecretModel';
import { createClock, FakeFileScheduleStore } from './support/fakes';
import { createInMemorySchedulerLockModel, createInMemoryWorkflowScheduleModel } from './support/inMemoryScheduleModels';

jest.setTimeout(45_000);

const COMPLETE = 2;
const TERMINATED = 3;

const CLIENT = { _id: 'ca3000000000000000000000', key: 'client-a', getSetting: (_name: string, defaultValue: any) => ({ data: defaultValue }) };
const membership = (roles: string[]) => ({
  clientId: CLIENT._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});
const ALICE = { _id: 'a30000000000000000000001', email: 'alice@example.test', memberships: [membership(['USER', 'REPORTER'])] };
const USERS = [ALICE];
const SYSTEM_CONTEXT: any = { modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() };

/** Generated per run, so nothing in the source is a real secret. */
const TOKEN = `report-${crypto.randomBytes(16).toString('hex')}`;
const SECRET_NAME = 'report.token';

/** What steps received, kept in the test only. */
const received: string[] = [];

/** A module step that accepts secrets and records the value it was given. */
class CaptureSecretStep {
  public readonly stepType = 'capture_secret_step';

  constructor(public readonly id: string, public readonly config: Record<string, any>) {}

  validateConfig() {
    return { valid: true, errors: [] as string[] };
  }

  async execute(context: any): Promise<any> {
    const value = context.secrets?.get(SECRET_NAME);
    received.push(value);
    return { success: true, outputs: { length: String(value ?? '').length } };
  }
}

const REPORT: IWorkflow = {
  nameSpace: 'team', name: 'Report', version: '1.0.0', category: 'workflow', workflowType: 'YAML', component: null,
  // Locked to REPORTER holders: they may view, run and schedule it.
  roles: ['REPORTER'],
  props: {
    nameSpace: 'team', name: 'Report', version: '1.0.0',
    steps: [
      { id: 'send', type: 'capture_secret_step', config: { token: '${input.credentials.token}' } },
      { id: 'after', type: 'log', dependsOn: ['send'], config: { message: 'Sent report for ${input.label}' } },
    ],
  },
} as any;

describe('an owned schedule on the engine', () => {
  const secretModel = createInMemoryUserSecretModel();
  const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
  const keychainAudit = { logAuditEvent: jest.fn(async (params: unknown) => params) };
  const keychainFor = (context: any) => new UserKeychainService({ model: secretModel as any, keyring, auditService: keychainAudit }, context);

  let persistence: MemoryPersistenceProvider;
  /** Every state the engine persisted, as written. */
  const persisted: string[] = [];
  let host: any;
  let runner: WorkflowRunner;
  let scheduler: WorkflowScheduler;
  let scheduleModel: ReturnType<typeof createInMemoryWorkflowScheduleModel>;

  const finished = async (id: string): Promise<WorkflowInstance> => {
    const start = Date.now();
    while (Date.now() - start < 20_000) {
      const instance = await persistence.getWorkflowInstance(id);
      if (instance && [COMPLETE, TERMINATED].includes(instance.status)) return instance;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`instance ${id} did not finish`);
  };

  beforeAll(async () => {
    await keychainFor({ user: { _id: ALICE._id }, partner: { _id: CLIENT._id, key: CLIENT.key } }).set(SECRET_NAME, TOKEN);
  });

  beforeEach(async () => {
    received.length = 0;
    persisted.length = 0;
    mockLogLines.length = 0;
    keychainAudit.logAuditEvent.mockClear();

    // Each step rebuilds its context from the run's identity; the keychain it
    // finds there resolves secrets for that context's user and client.
    mockContextFactory.mockReset().mockImplementation(async () => {
      const context: any = { id: 'rebuilt-context', log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), hasRole: () => false };
      context.getService = (id: string) => (id === USER_KEYCHAIN_SERVICE_ID ? keychainFor(context) : undefined);
      return context;
    });
    setWorkflowIdentityLoaders({
      findUserById: async (id: string) => (USERS.find((user) => user._id === id) as any) ?? null,
      findUserByEmail: async (email: string) => (USERS.find((user) => user.email === email) as any) ?? null,
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    setScheduleOwnerLookups({ findTeamIds: async () => [], findBusinessUnits: async () => [] });
    setOwnerSecretNameLookup(async (ownerId, clientId) =>
      (await keychainFor({ user: { _id: ownerId }, partner: { _id: clientId } }).list()).map((secret) => secret.name));
    clearWorkflowContextCache();

    persistence = new MemoryPersistenceProvider();
    for (const method of ['createNewWorkflow', 'persistWorkflow'] as const) {
      const original = (persistence as any)[method].bind(persistence);
      (persistence as any)[method] = (instance: any) => {
        persisted.push(JSON.stringify(instance));
        return original(instance);
      };
    }
    const config = configureWorkflow();
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    await host.start();

    runner = new WorkflowRunner({ workflows: [REPORT] }, SYSTEM_CONTEXT);
    (runner as any).state.host = host;
    (runner as any)._isInitialized = true;
    runner.getLifecycleManager().setPersistence(persistence as any);
    const steps = new YamlStepRegistry();
    steps.registerStep('capture_secret_step', CaptureSecretStep as any, { acceptsSecrets: true }, undefined, 'module');
    configureYamlFlowRuntime({ registry: steps, systemContext: SYSTEM_CONTEXT });

    const clock = createClock(new Date('2026-12-07T09:00:10.000Z'));
    scheduleModel = createInMemoryWorkflowScheduleModel();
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

  afterEach(async () => {
    await scheduler?.stop();
    await host?.stop();
    await runner?.getLifecycleManager().stop();
    resetWorkflowIdentityLoaders();
    resetScheduleOwnerLookups();
    setOwnerSecretNameLookup(null);
  });

  /** Alice's request context, as the GraphQL endpoint would build it. */
  const aliceService = () => {
    const context: any = { user: ALICE, partner: CLIENT, log: jest.fn(), colors: { green: (t: string) => t } };
    context.getService = (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
      ? new WorkflowAccessService({ findTeamIds: async () => [], findBusinessUnits: async () => [] }, context)
      : undefined);
    const service = new ReactoryWorkflowService({ scheduleStore: new MongoScheduleStore({ model: scheduleModel }) }, context);
    (service as any).workflowRunner = runner;
    return service;
  };

  it('runs as the owner, hands the owner\'s secret to the step, and saves only the reference', async () => {
    const created = await aliceService().createWorkflowSchedule({
      name: 'Weekly report',
      workflow: { id: 'team.Report' },
      schedule: { cron: '0 9 * * 1' },
      properties: { label: 'weekly', credentials: { token: { $secret: SECRET_NAME } } },
    } as any);
    expect(created).toMatchObject({ kind: 'PERSONAL', isMine: true, secretNames: [SECRET_NAME] });

    // The slot fires.
    await scheduler.getSchedule(created.id)?.task.fire();
    const doc = scheduleModel.all()[0];
    expect(doc).toMatchObject({ runCount: 1, errorCount: 0, disabledReason: null });
    expect(doc.lastInstanceId).toEqual(expect.any(String));

    const instance = await finished(doc.lastInstanceId);
    expect(instance.status).toBe(COMPLETE);
    const data = instance.data as any;

    // As the owner, in the schedule's client, started by the schedule.
    expect(data.__identity).toEqual({ userId: ALICE._id, partnerKey: CLIENT.key });
    expect(data.__origin).toEqual({ kind: 'schedule', scheduleId: created.id });
    expect(instance.tenantId).toBe(CLIENT.key);

    // The step got the value from Alice's keychain...
    expect(received).toEqual([TOKEN]);
    expect(data.stepResults.send.outputs).toEqual({ length: TOKEN.length });
    const resolve = keychainAudit.logAuditEvent.mock.calls.map(([event]: any[]) => event).find((event: any) => event.action === 'user_secret.resolve');
    expect(resolve).toMatchObject({
      user: ALICE._id,
      metadata: expect.objectContaining({ name: SECRET_NAME, purpose: expect.objectContaining({ scheduleId: created.id, stepId: 'send' }) }),
    });

    // ...while the run's data, the schedule and every log hold the reference only.
    expect(data.inputs.credentials).toEqual({ token: { $secret: SECRET_NAME } });
    const everything = [
      JSON.stringify(persistence),
      ...persisted,
      JSON.stringify(scheduleModel.all()),
      JSON.stringify([...scheduler.getSchedules().values()].map((s) => ({ ...s, task: null }))),
      JSON.stringify(created),
      mockLogLines.join('\n'),
    ].join('\n');
    expect(everything).not.toContain(TOKEN);
    expect(everything).toContain(`"$secret":"${SECRET_NAME}"`);
  });

  it('does not run, and disables the schedule, once the owner may no longer run the workflow', async () => {
    const created = await aliceService().createWorkflowSchedule({
      name: 'Weekly report',
      workflow: { id: 'team.Report' },
      schedule: { cron: '0 9 * * 1' },
      properties: { label: 'weekly', credentials: { token: { $secret: SECRET_NAME } } },
    } as any);
    const roles = ALICE.memberships[0].roles;
    ALICE.memberships[0].roles = ['USER'];
    try {
      await scheduler.getSchedule(created.id)?.task.fire();
    } finally {
      ALICE.memberships[0].roles = roles;
    }
    expect(scheduleModel.all()[0]).toMatchObject({ runCount: 0, lastInstanceId: null, disabledReason: 'The owner may no longer run workflow team.Report' });
    expect(received).toEqual([]);
    expect(persisted).toEqual([]);
  });
});

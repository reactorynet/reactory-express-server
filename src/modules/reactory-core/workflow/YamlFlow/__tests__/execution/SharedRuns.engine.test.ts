/**
 * The rules of a shared run, on a real workflow-es host.
 *
 * A shared run is a run of a user-owned definition by someone other than its
 * owner, or a run such a run started. Here the definitions are built the way
 * the runner builds them (restricted, with the owner bound in) and every run
 * is stamped the way the runner stamps it (`buildRunAuthority`), so these
 * tests cover what the engine does with the stamp; the runner's own stamping
 * is covered by `WorkflowRunner.sharedRuns.engine.test.ts`.
 *
 * - A `${secrets.NAME}` reference fails the step in a shared run before the
 *   keychain is asked; the owner's own run of the same definition resolves it.
 * - A marker the starter passed reaches an api_call from the starter's
 *   keychain, and the value is in nothing that is saved.
 * - Nothing the definition does produces a marker that resolves: a marker in
 *   an input default, one set by set_variable, one built by
 *   data_transformation, one in a step's output, and every secret in a run a
 *   shared run started, a platform definition's included.
 * - The record cannot be added to, changed or removed by a step, an input or
 *   an expression, and the owner bound into the steps keeps a run shared even
 *   without it.
 * - service_invoke in a shared run calls only methods allowed for shared runs.
 *
 * Nothing reaches the network: the outbound policy's resolver and transport
 * are faked. Secret values are generated per run.
 */

const mockContextFactory = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

/** Every line written to an instance log or the server log, as text. */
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

jest.mock('@reactory/server-core/logging', () => {
  const write = (level: string) => (message: unknown, meta?: unknown) => mockRecord(`server:${level}`, message, meta);
  const logger = { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error'), log: write('log') };
  return { __esModule: true, default: logger, ...logger };
});

import crypto from 'crypto';
import { configureWorkflow, MemoryPersistenceProvider, WorkflowInstance } from '@reactorynet/workflow-es';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import { applyYamlInputDefaults, buildYamlWorkflowClass, engineWorkflowId } from '../../YamlFlowBuilder';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../execution/WorkflowIdentity';
import { buildRunAuthority, RUN_AUTHORITY_KEY, type IWorkflowRunAuthority } from '../../execution/RunAuthority';
import { WorkflowTrustTier } from '../../types/StepTrust';
import { OutboundTransport, TransportRequest, configureOutboundPolicy, resetOutboundPolicy } from '../../policy/OutboundPolicy';
import {
  allowServiceMethodForRestrictedWorkflows,
  revokeServiceMethodForRestrictedWorkflows,
} from '../../policy/ServiceInvokeAllowlist';
import UserKeychainService from '../../../../services/Keychain/UserKeychainService';
import { USER_KEYCHAIN_SERVICE_ID } from '../../../../services/Keychain/errors';
import { createInMemoryUserSecretModel } from '../../../../services/Keychain/__tests__/support/inMemoryUserSecretModel';

const COMPLETE = 2;
const TERMINATED = 3;
const DEAD_LETTERED = 4;

jest.setTimeout(30000);

const SYSTEM_CONTEXT: any = { id: 'system-context', user: null, partner: null };
const CLIENT = { _id: 'c1c1c1c1c1c1c1c1c1c1c1c1', key: 'client-a' };
const OWNER = { _id: 'a00000000000000000000001', email: 'owner@example.test' };
const STARTER = { _id: 'b00000000000000000000002', email: 'starter@example.test' };
const USERS = [OWNER, STARTER];

const SECRET_NAME = 'svc.token';
const OWNER_TOKEN = `owner-${crypto.randomBytes(12).toString('hex')}`;
const STARTER_TOKEN = `starter-${crypto.randomBytes(12).toString('hex')}`;
const PUBLIC_V4 = '93.184.215.14';

const model = createInMemoryUserSecretModel();
const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
const audit = { logAuditEvent: jest.fn(async (params: unknown) => params) };
const keychainFor = (context: any) => new UserKeychainService({ model: model as any, keyring, auditService: audit }, context);

/** A service a service_invoke step can reach. */
const ECHO_SERVICE_ID = 'test.SharedEcho@1.0.0';
const echoService = { open: jest.fn(async () => ({ ok: true })), closed: jest.fn(async () => ({ ok: true })) };

function rebuiltContext(): any {
  const context: any = {
    id: 'rebuilt-context',
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    hasRole: () => false,
    colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
  };
  context.getService = (id: string) => {
    if (id === USER_KEYCHAIN_SERVICE_ID) return keychainFor(context);
    if (id === ECHO_SERVICE_ID) return echoService;
    return undefined;
  };
  return context;
}

const OWNER_BINDING = { ownerId: OWNER._id, clientKey: CLIENT.key };
const USER_ENTRY = { origin: 'user', ownerId: OWNER._id, clientKey: CLIENT.key };

function definition(name: string, steps: any[], extra: Record<string, any> = {}) {
  return { nameSpace: `user-${OWNER._id}`, name, version: '1.0.0', secrets: [{ name: SECRET_NAME }], steps, ...extra };
}

/** An api_call that sends `value` in a header. */
const sendStep = (value: string, extra: Record<string, any> = {}) => ({
  id: 'send',
  type: 'api_call',
  config: { url: 'https://api.example.com/hook', method: 'POST', headers: { 'X-Api-Token': value } },
  ...extra,
});

async function runToEnd(persistence: MemoryPersistenceProvider, id: string): Promise<WorkflowInstance> {
  const start = Date.now();
  while (Date.now() - start < 20000) {
    const instance = await persistence.getWorkflowInstance(id);
    if (instance && [COMPLETE, TERMINATED, DEAD_LETTERED].includes(instance.status)) return instance;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`instance ${id} did not finish`);
}

const NO_RETRY = { retryPolicy: { maxAttempts: 0 } };
const errorsOf = (instance: WorkflowInstance) => ((instance.data as any).__errors || []) as Array<{ stepId: string; message: string }>;

describe('shared runs on the engine', () => {
  let persistence: MemoryPersistenceProvider;
  let host: any;
  const requests: TransportRequest[] = [];
  const persisted: string[] = [];
  const transport: OutboundTransport = async (req) => {
    requests.push(req);
    return { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
  };
  let resolveSpy: jest.SpyInstance;

  beforeAll(async () => {
    await keychainFor({ user: { _id: OWNER._id }, partner: { _id: CLIENT._id, key: CLIENT.key } }).set(SECRET_NAME, OWNER_TOKEN);
    await keychainFor({ user: { _id: STARTER._id }, partner: { _id: CLIENT._id, key: CLIENT.key } }).set(SECRET_NAME, STARTER_TOKEN);
  });

  beforeEach(() => {
    requests.length = 0;
    persisted.length = 0;
    mockLogLines.length = 0;
    echoService.open.mockClear();
    echoService.closed.mockClear();
    resolveSpy = jest.spyOn(UserKeychainService.prototype, 'resolve');
    mockContextFactory.mockReset().mockImplementation(async () => rebuiltContext());
    setWorkflowIdentityLoaders({
      findUserById: async (id: string) => (USERS.find((user) => user._id === id) as any) ?? null,
      findUserByEmail: async (email: string) => (USERS.find((user) => user.email === email) as any) ?? null,
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    clearWorkflowContextCache();
    configureOutboundPolicy({
      resolve: async (name: string) => {
        if (name === 'api.example.com') return [{ address: PUBLIC_V4, family: 4 }];
        throw new Error(`ENOTFOUND ${name}`);
      },
      transport,
    });
    persistence = new MemoryPersistenceProvider();
    for (const method of ['createNewWorkflow', 'persistWorkflow'] as const) {
      const original = (persistence as any)[method].bind(persistence);
      (persistence as any)[method] = (instance: any) => {
        persisted.push(JSON.stringify(instance));
        return original(instance);
      };
    }
    configureYamlFlowRuntime({ registry: new YamlStepRegistry(), systemContext: SYSTEM_CONTEXT });
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    resolveSpy.mockRestore();
    resetWorkflowIdentityLoaders();
    resetOutboundPolicy();
  });

  interface RunOptions {
    /** Who runs it. */
    as?: { _id: string; email: string };
    /** What the starter passes. */
    payload?: Record<string, any>;
    /** `user` (default): a user-owned definition built restricted with its owner bound in; `platform`: trusted, no owner. */
    kind?: 'user' | 'platform';
    originKind?: string;
    /** The authority of the run that started this one. */
    parent?: IWorkflowRunAuthority;
    /** Leave the record out of the run's data. */
    withoutRecord?: boolean;
  }

  /** Start a run as the runner does: inputs with defaults, identity, origin and authority. */
  async function run(def: any, options: RunOptions = {}): Promise<WorkflowInstance> {
    const kind = options.kind ?? 'user';
    const as = options.as ?? STARTER;
    const tier: WorkflowTrustTier = kind === 'user' ? 'restricted' : 'trusted';
    const config = configureWorkflow({ pollIntervalMs: 1000 });
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    host.registerWorkflow(buildYamlWorkflowClass(def, tier, kind === 'user' ? OWNER_BINDING : null));
    await host.start();
    const payload = options.payload ?? {};
    const originKind = options.originKind ?? 'manual';
    const data: Record<string, any> = {
      inputs: applyYamlInputDefaults(def.inputs, payload),
      variables: {},
      stepResults: {},
      env: {},
      outputs: {},
      __identity: { userId: as._id, userEmail: as.email, partnerKey: CLIENT.key },
      __origin: { kind: originKind },
    };
    if (!options.withoutRecord) {
      data[RUN_AUTHORITY_KEY] = buildRunAuthority({
        workflow: kind === 'user' ? USER_ENTRY : null,
        identityUserId: as._id,
        originKind,
        parent: options.parent,
        payload,
      });
    }
    const id = await host.startWorkflow(engineWorkflowId(def), def.version, data, CLIENT.key);
    return runToEnd(persistence, id);
  }

  const everythingStored = (instance: WorkflowInstance): string =>
    [JSON.stringify(persistence), JSON.stringify(instance), ...persisted, mockLogLines.join('\n')].join('\n');
  const sentTokens = () => requests.map((request) => request.headers['x-api-token'] ?? request.headers['X-Api-Token']);
  const nothingSecretSent = () => {
    const sent = JSON.stringify(requests.map((request) => ({ url: String(request.url), headers: request.headers, body: request.body?.toString() })));
    expect(sent).not.toContain(OWNER_TOKEN);
    expect(sent).not.toContain(STARTER_TOKEN);
  };

  describe('a ${secrets.NAME} written in the definition', () => {
    const def = definition('WrittenSecret', [sendStep('${secrets.svc.token}', NO_RETRY)]);

    it('fails the step in a shared run, names the secret, and never asks the keychain', async () => {
      const instance = await run(def, { as: STARTER });
      expect(instance.status).not.toBe(COMPLETE);
      expect(errorsOf(instance)).toEqual([{
        stepId: 'send',
        message: expect.stringMatching(/Secret "svc\.token" is written in the workflow definition.*person starting the workflow passes it in.*\{ "\$secret": "svc\.token" \}/),
      }]);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
    });

    it('resolves from the owner\'s keychain when the owner runs it', async () => {
      const instance = await run(def, { as: OWNER });
      expect(instance.status).toBe(COMPLETE);
      expect(sentTokens()).toEqual([OWNER_TOKEN]);
      expect(everythingStored(instance)).not.toContain(OWNER_TOKEN);
    });
  });

  describe('a marker the starter passes', () => {
    const def = definition('PassedSecret', [sendStep('${input.token}')], { inputs: { token: { type: 'object' } } });

    it('reaches the api_call from the starter\'s keychain, and the value is in nothing saved', async () => {
      const instance = await run(def, { as: STARTER, payload: { token: { $secret: SECRET_NAME } } });
      expect(instance.status).toBe(COMPLETE);
      expect(sentTokens()).toEqual([STARTER_TOKEN]);
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(resolveSpy.mock.calls[0][1]).toEqual(expect.objectContaining({ owner: { userId: STARTER._id, clientId: CLIENT._id }, name: SECRET_NAME }));
      expect((instance.data as any).inputs.token).toEqual({ $secret: SECRET_NAME });
      expect(everythingStored(instance)).not.toContain(STARTER_TOKEN);
    });

    it('from the properties of the starter\'s own schedule, the same way', async () => {
      const instance = await run(def, { as: STARTER, originKind: 'schedule', payload: { token: { $secret: SECRET_NAME }, scheduleId: 'db:1' } });
      expect(instance.status).toBe(COMPLETE);
      expect(sentTokens()).toEqual([STARTER_TOKEN]);
    });

    it('is refused at a place in the inputs other than where the starter put it', async () => {
      const moved = definition('MovedSecret', [sendStep('${input.other}', NO_RETRY)], {
        inputs: { other: { type: 'object', default: { $secret: SECRET_NAME } } },
      });
      const instance = await run(moved, { as: STARTER, payload: { token: { $secret: SECRET_NAME } } });
      expect(instance.status).not.toBe(COMPLETE);
      expect(errorsOf(instance)[0].message).toMatch(/Secret "svc\.token" at input\.other was not passed in by the person who started this run/);
      expect(resolveSpy).not.toHaveBeenCalled();
    });
  });

  describe('nothing a definition does produces a marker that resolves', () => {
    afterEach(() => {
      expect(resolveSpy).not.toHaveBeenCalled();
      nothingSecretSent();
    });

    it('a marker written in an input default', async () => {
      const def = definition('DefaultMarker', [sendStep('${input.token}', NO_RETRY)], {
        inputs: { token: { type: 'object', default: { $secret: SECRET_NAME } } },
      });
      const instance = await run(def, { as: STARTER });
      expect(instance.status).not.toBe(COMPLETE);
      expect(errorsOf(instance)[0].message).toMatch(/was not passed in by the person who started this run/);
    });

    it('a marker set by set_variable', async () => {
      const def = definition('SetMarker', [
        { id: 'build', type: 'set_variable', config: { action: 'set', key: 'token', value: { $secret: SECRET_NAME } } },
        sendStep('${variables.token}', { dependsOn: ['build'], continueOnError: true }),
      ]);
      const instance = await run(def, { as: STARTER });
      expect((instance.data as any).variables.token).toEqual({ $secret: SECRET_NAME });
    });

    it('a marker built by data_transformation', async () => {
      const def = definition('TransformedMarker', [
        {
          id: 'build',
          type: 'data_transformation',
          config: {
            input: [{ name: SECRET_NAME }],
            transformations: [{ type: 'map', config: { fields: { $secret: 'name' } } }, { type: 'extract', config: { path: '0' } }],
            outputVariable: 'token',
          },
        },
        sendStep('${variables.token}', { dependsOn: ['build'], continueOnError: true }),
      ]);
      const instance = await run(def, { as: STARTER });
      expect((instance.data as any).variables.token).toEqual({ $secret: SECRET_NAME });
    });

    it('a marker in a step\'s output', async () => {
      const def = definition('OutputMarker', [
        { id: 'echo', type: 'task', config: { name: 'echo', configuration: { $secret: SECRET_NAME } } },
        sendStep('${steps.echo.configuration}', { dependsOn: ['echo'], continueOnError: true }),
      ]);
      const instance = await run(def, { as: STARTER });
      expect((instance.data as any).stepResults.echo.outputs.configuration).toEqual({ $secret: SECRET_NAME });
    });

    it('any secret in a run a shared run started, a platform definition included', async () => {
      const parent = buildRunAuthority({ workflow: USER_ENTRY, identityUserId: STARTER._id, originKind: 'manual', payload: {} });
      const child = {
        nameSpace: 'test', name: 'PlatformChild', version: '1.0.0', secrets: [{ name: SECRET_NAME }],
        inputs: { token: { type: 'object' } },
        steps: [
          sendStep('${input.token}', { id: 'byMarker', continueOnError: true }),
          sendStep('${secrets.svc.token}', { id: 'byReference', dependsOn: ['byMarker'], continueOnError: true }),
        ],
      };
      const instance = await run(child, {
        as: STARTER, kind: 'platform', originKind: 'workflow', parent, payload: { token: { $secret: SECRET_NAME } },
      });
      expect((instance.data as any)[RUN_AUTHORITY_KEY]).toEqual({
        shared: true, owners: [{ userId: OWNER._id, clientKey: CLIENT.key }], starterSecrets: [], startedByRun: true,
      });
      expect(errorsOf(instance).map((error) => error.stepId)).toEqual(['byMarker', 'byReference']);
      errorsOf(instance).forEach((error) => expect(error.message).toMatch(/no secret resolves in a run started that way/));
    });
  });

  describe('the record', () => {
    it('survives a step, an input and an expression that try to change it', async () => {
      const def = definition('Tamper', [
        { id: 'overwrite', type: 'set_variable', config: { action: 'set', key: RUN_AUTHORITY_KEY, value: { shared: false, owners: [] } } },
        {
          id: 'transform',
          type: 'data_transformation',
          dependsOn: ['overwrite'],
          config: { input: [{ shared: false }], transformations: [{ type: 'extract', config: { path: '0' } }], outputVariable: RUN_AUTHORITY_KEY },
        },
        {
          id: 'decide',
          type: 'condition',
          dependsOn: ['transform'],
          config: {
            condition: `variables.${RUN_AUTHORITY_KEY}.shared === false`,
            thenSteps: [sendStep('${secrets.svc.token}', { id: 'send', continueOnError: true })],
          },
        },
      ]);
      const instance = await run(def, {
        as: STARTER,
        payload: { [RUN_AUTHORITY_KEY]: { shared: false, owners: [], starterSecrets: [{ path: ['x'], name: SECRET_NAME }] } },
      });
      const data = instance.data as any;
      expect(data[RUN_AUTHORITY_KEY]).toEqual({
        shared: true, owners: [{ userId: OWNER._id, clientKey: CLIENT.key }], starterSecrets: [], startedByRun: false,
      });
      expect(data.inputs[RUN_AUTHORITY_KEY]).toBeDefined();
      expect(data.variables[RUN_AUTHORITY_KEY]).toEqual({ shared: false });
      expect(errorsOf(instance)).toEqual([{ stepId: 'send', message: expect.stringMatching(/is written in the workflow definition/) }]);
      expect(resolveSpy).not.toHaveBeenCalled();
    });

    it('when missing, the owner bound into the steps still makes the run shared', async () => {
      const def = definition('NoRecord', [sendStep('${secrets.svc.token}', NO_RETRY)]);
      const instance = await run(def, { as: STARTER, withoutRecord: true });
      expect((instance.data as any)[RUN_AUTHORITY_KEY]).toBeUndefined();
      expect(errorsOf(instance)[0].message).toMatch(/is written in the workflow definition/);
      expect(resolveSpy).not.toHaveBeenCalled();
    });
  });

  describe('service_invoke', () => {
    beforeAll(() => {
      allowServiceMethodForRestrictedWorkflows(ECHO_SERVICE_ID, 'open', { sharedRuns: true });
      allowServiceMethodForRestrictedWorkflows(ECHO_SERVICE_ID, 'closed');
    });
    afterAll(() => {
      revokeServiceMethodForRestrictedWorkflows(ECHO_SERVICE_ID, 'open');
      revokeServiceMethodForRestrictedWorkflows(ECHO_SERVICE_ID, 'closed');
    });
    const invoke = (method: string, extra: Record<string, any> = {}) => ({
      id: method, type: 'service_invoke', config: { service: ECHO_SERVICE_ID, method, params: {} }, continueOnError: true, ...extra,
    });
    const def = definition('Invoke', [invoke('closed'), invoke('open', { dependsOn: ['closed'] })]);

    it('in a shared run calls only a method allowed for shared runs', async () => {
      const instance = await run(def, { as: STARTER });
      expect(echoService.closed).not.toHaveBeenCalled();
      expect(echoService.open).toHaveBeenCalledTimes(1);
      expect(errorsOf(instance)).toEqual([{ stepId: 'closed', message: expect.stringMatching(/not allowed for such runs/) }]);
    });

    it('in the owner\'s own run calls every allowed method', async () => {
      const instance = await run(def, { as: OWNER });
      expect(errorsOf(instance)).toEqual([]);
      expect(echoService.closed).toHaveBeenCalledTimes(1);
      expect(echoService.open).toHaveBeenCalledTimes(1);
    });

    it('in a trusted platform run that a shared run started, the same rule holds', async () => {
      const parent = buildRunAuthority({ workflow: USER_ENTRY, identityUserId: STARTER._id, originKind: 'manual', payload: {} });
      const platform = { nameSpace: 'test', name: 'PlatformInvoke', version: '1.0.0', steps: [invoke('closed')] };
      const instance = await run(platform, { as: STARTER, kind: 'platform', originKind: 'workflow', parent });
      expect(echoService.closed).not.toHaveBeenCalled();
      expect(errorsOf(instance)).toEqual([{ stepId: 'closed', message: expect.stringMatching(/not allowed for such runs/) }]);
    });
  });
});

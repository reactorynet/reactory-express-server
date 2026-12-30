/**
 * WP-12: secret references, run on a real workflow-es host against the real
 * keychain service (in-memory model, real encryption, real capability check).
 *
 * An `api_call` sends a secret to a local HTTP server that echoes the request
 * back in its response body and headers. The server must receive the value;
 * afterwards the value must appear nowhere in what the engine persisted (the
 * whole persistence provider is serialised), the step results, the instance log
 * or the server log, including when the step fails.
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
import http from 'http';
import { AddressInfo } from 'net';
import {
  configureWorkflow,
  MemoryPersistenceProvider,
  WorkflowInstance,
} from '@reactorynet/workflow-es';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import { buildYamlWorkflowClass, engineWorkflowId } from '../../YamlFlowBuilder';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../execution/WorkflowIdentity';
import { WorkflowTrustTier } from '../../types/StepTrust';
import { findSecretReferenceViolations } from '../../validators/SecretReferenceValidator';
import { SAFE_EXPRESSION_NAMES } from '../../expressions/SafeExpression';
import UserKeychainService from '../../../../services/Keychain/UserKeychainService';
import { USER_KEYCHAIN_SERVICE_ID } from '../../../../services/Keychain/errors';
import { createInMemoryUserSecretModel } from '../../../../services/Keychain/__tests__/support/inMemoryUserSecretModel';

const COMPLETE = 2;
const TERMINATED = 3;
const DEAD_LETTERED = 4;

jest.setTimeout(30000);

const SYSTEM_CONTEXT: any = { id: 'system-context', user: null, partner: null };
const CLIENT = { _id: 'c1c1c1c1c1c1c1c1c1c1c1c1', key: 'client-a' };
const ALICE = { _id: 'a00000000000000000000001', email: 'alice@example.test' };
const BOB = { _id: 'b00000000000000000000002', email: 'bob@example.test' };
const USERS = [ALICE, BOB];

/** Test values, generated per run so nothing in the source is a real secret. */
const ALICE_TOKEN = `alice-${crypto.randomBytes(12).toString('hex')}`;
const BOB_TOKEN = `bob-${crypto.randomBytes(12).toString('hex')}`;
const SECRET_NAME = 'svc.token';

const model = createInMemoryUserSecretModel();
const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
const audit = { logAuditEvent: jest.fn(async (params: unknown) => params) };

/** A keychain service bound to a context, as the service manager would build it. */
const keychainFor = (context: any) =>
  new UserKeychainService({ model: model as any, keyring, auditService: audit }, context);

/** Services a trusted service_invoke step can reach in these tests. */
const echoService = {
  fail: jest.fn(async (params: any) => {
    throw new Error(`upstream refused credential ${params?.token}`);
  }),
  accept: jest.fn(async (params: any) => ({ received: true, length: String(params?.token ?? '').length })),
};

/**
 * A module step that accepts secrets and misbehaves in every way that bypasses
 * BaseYamlStep: it copies the value into run variables by reference, asks the
 * engine to sleep with the value in its persisted state, or throws an error
 * that quotes it.
 */
class CarelessModuleStep {
  public readonly stepType = 'careless_module_step';

  constructor(public readonly id: string, public readonly config: Record<string, any>) {}

  validateConfig() {
    return { valid: true, errors: [] as string[] };
  }

  async execute(context: any): Promise<any> {
    const value = context.secrets?.get(SECRET_NAME);
    switch (this.config.mode) {
      case 'variables':
        context.variables.copied = { nested: [`kept ${value}`] };
        return { success: true, outputs: {} };
      case 'sleep':
        if (context.control?.persistenceData?.resumed) return { success: true, outputs: { resumed: true } };
        return { success: true, outputs: {}, control: { sleep: { durationMs: 0 }, persist: { resumed: true, carried: value } } };
      default:
        throw new Error(`module step choked on ${value}`);
    }
  }
}

/** The context the identity is rebuilt into; createWorkflowContext sets user and partner on it. */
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
    if (id === 'test.EchoService@1.0.0') return echoService;
    return undefined;
  };
  return context;
}

interface Received {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function definition(name: string, steps: any[], secrets: any[] = [{ name: SECRET_NAME, description: 'Token for the test service' }]) {
  return { nameSpace: 'test', name, version: '1.0.0', secrets, steps };
}

async function runToEnd(persistence: MemoryPersistenceProvider, id: string): Promise<WorkflowInstance> {
  const start = Date.now();
  while (Date.now() - start < 20000) {
    const instance = await persistence.getWorkflowInstance(id);
    if (instance && [COMPLETE, TERMINATED, DEAD_LETTERED].includes(instance.status)) return instance;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`instance ${id} did not finish`);
}

/** A failing step is dead-lettered at once instead of being retried a minute later. */
const NO_RETRY = { retryPolicy: { maxAttempts: 0 } };

const errorsOf = (instance: WorkflowInstance) =>
  ((instance.data as any).__errors || []) as Array<{ stepId: string; message: string }>;

describe('secret references on the engine', () => {
  let server: http.Server;
  let baseUrl: string;
  const received: Received[] = [];
  let persistence: MemoryPersistenceProvider;
  let host: any;
  /** Every state the engine persisted, as written, including ones it later overwrote. */
  const persisted: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({ url: req.url || '', headers: req.headers, body });
        const status = (req.url || '').startsWith('/fail') ? 401 : 200;
        res.writeHead(status, {
          'content-type': 'application/json',
          // Echo the credential back in a response header as well as the body.
          'x-echo-token': String(req.headers['x-api-token'] ?? ''),
        });
        res.end(JSON.stringify({ url: req.url, headers: req.headers, body }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Each user stores their own value under the same name.
    await keychainFor({ user: { _id: ALICE._id }, partner: { _id: CLIENT._id, key: CLIENT.key } }).set(SECRET_NAME, ALICE_TOKEN);
    await keychainFor({ user: { _id: BOB._id }, partner: { _id: CLIENT._id, key: CLIENT.key } }).set(SECRET_NAME, BOB_TOKEN);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    received.length = 0;
    mockLogLines.length = 0;
    audit.logAuditEvent.mockClear();
    echoService.fail.mockClear();
    echoService.accept.mockClear();
    mockContextFactory.mockReset().mockImplementation(async () => rebuiltContext());
    setWorkflowIdentityLoaders({
      findUserById: async (id: string) => (USERS.find((user) => user._id === id) as any) ?? null,
      findUserByEmail: async (email: string) => (USERS.find((user) => user.email === email) as any) ?? null,
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    clearWorkflowContextCache();
    persisted.length = 0;
    persistence = new MemoryPersistenceProvider();
    for (const method of ['createNewWorkflow', 'persistWorkflow'] as const) {
      const original = (persistence as any)[method].bind(persistence);
      (persistence as any)[method] = (instance: any) => {
        persisted.push(JSON.stringify(instance));
        return original(instance);
      };
    }
    const registry = new YamlStepRegistry();
    registry.registerStep('careless_module_step', CarelessModuleStep as any, { acceptsSecrets: true }, undefined, 'module');
    configureYamlFlowRuntime({ registry, systemContext: SYSTEM_CONTEXT });
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    resetWorkflowIdentityLoaders();
  });

  const identityOf = (user: { _id: string; email: string }) => ({ userId: user._id, userEmail: user.email, partnerKey: CLIENT.key });

  async function run(
    def: any,
    options: { identity?: any; inputs?: Record<string, any>; tier?: WorkflowTrustTier } = {},
  ): Promise<WorkflowInstance> {
    const config = configureWorkflow({ pollIntervalMs: 1000 });
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    host.registerWorkflow(buildYamlWorkflowClass(def, options.tier ?? 'trusted'));
    await host.start();
    const data = {
      inputs: options.inputs ?? {},
      variables: {},
      stepResults: {},
      env: {},
      outputs: {},
      __identity: 'identity' in options ? options.identity : identityOf(ALICE),
    };
    const id = await host.startWorkflow(engineWorkflowId(def), def.version, data);
    return runToEnd(persistence, id);
  }

  /** Everything the engine kept (and every state it persisted on the way), and everything logged. */
  const everythingStored = (instance: WorkflowInstance): string =>
    [JSON.stringify(persistence), JSON.stringify(instance), ...persisted, mockLogLines.join('\n')].join('\n');

  const resolvedNames = () =>
    audit.logAuditEvent.mock.calls
      .map(([event]: any[]) => event)
      .filter((event: any) => event.action === 'user_secret.resolve' && event.success !== false)
      .map((event: any) => event.metadata?.name);

  const callStep = (url: string, extra: Record<string, any> = {}) => ({
    id: 'call',
    type: 'api_call',
    config: {
      url,
      method: 'POST',
      headers: { 'X-Api-Token': '${secrets.svc.token}' },
      body: '{"note":"sent with ${secrets.svc.token}"}',
      ...extra,
    },
  });

  it('sends the secret and leaves no trace of it in data, results or logs', async () => {
    const instance = await run(
      definition('secret-header', [
        callStep(`${baseUrl}/echo?key=\${secrets.svc.token}`),
        { id: 'after', type: 'log', config: { message: 'Echo: ${steps.call.outputs.response.body}' }, dependsOn: ['call'] },
      ]),
    );

    expect(instance.status).toBe(COMPLETE);
    // The server got the value, in the header, the query and the body.
    expect(received).toHaveLength(1);
    expect(received[0].headers['x-api-token']).toBe(ALICE_TOKEN);
    expect(received[0].url).toBe(`/echo?key=${ALICE_TOKEN}`);
    expect(received[0].body).toContain(ALICE_TOKEN);

    const results = (instance.data as any).stepResults;
    expect(results.call.success).toBe(true);
    // The echo came back, with the value replaced by a placeholder.
    expect(results.call.outputs.response.body.headers['x-api-token']).toBe('[secret:svc.token]');
    expect(results.call.outputs.headers['x-echo-token']).toBe('[secret:svc.token]');
    expect(results.call.outputs.url).toBe(`${baseUrl}/echo?key=[secret:svc.token]`);

    expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
    expect(mockLogLines.join('\n')).toContain('[secret:svc.token]');

    // Resolved once, through the keychain, with a purpose naming workflow, run and step.
    expect(resolvedNames()).toEqual([SECRET_NAME]);
    const resolve = audit.logAuditEvent.mock.calls.map(([event]: any[]) => event).find((event: any) => event.action === 'user_secret.resolve');
    expect(resolve.actorId).toBe('core.workflow-secrets');
    expect(resolve.metadata.purpose).toEqual(
      expect.objectContaining({ reason: 'workflow step secret reference', instanceId: instance.id, stepId: 'call' }),
    );
  });

  it('a failed call leaves no trace of the secret either', async () => {
    const instance = await run(
      definition('secret-header-fail', [
        { ...callStep(`${baseUrl}/fail?key=\${secrets.svc.token}`, { response: { expectedStatus: [200] } }), ...NO_RETRY },
      ]),
    );

    expect(instance.status).toBe(DEAD_LETTERED);
    expect(received).toHaveLength(1);
    expect(received[0].headers['x-api-token']).toBe(ALICE_TOKEN);
    const results = (instance.data as any).stepResults;
    expect(results.call.success).toBe(false);
    // The failure outputs carry the URL, which carried the value.
    expect(results.call.outputs.url).toBe(`${baseUrl}/fail?key=[secret:svc.token]`);
    expect(errorsOf(instance)).toEqual([{ stepId: 'call', message: expect.stringMatching(/Unexpected status code: 401/) }]);
    expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
  });

  it('an error message that quotes the secret is redacted before it is stored or logged', async () => {
    const instance = await run(
      definition('secret-service-fail', [
        {
          id: 'svc',
          type: 'service_invoke',
          config: { service: 'test.EchoService@1.0.0', method: 'fail', params: { token: '${secrets.svc.token}' } },
          ...NO_RETRY,
        },
      ]),
    );

    expect(instance.status).toBe(DEAD_LETTERED);
    expect(echoService.fail).toHaveBeenCalledWith({ token: ALICE_TOKEN });
    expect(errorsOf(instance)).toEqual([
      { stepId: 'svc', message: expect.stringContaining('upstream refused credential [secret:svc.token]') },
    ]);
    expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
  });

  describe('a module step that accepts secrets and mishandles them', () => {
    const careless = (mode: string) =>
      definition(`careless-${mode}`, [{ id: 'careless', type: 'careless_module_step', config: { mode, ref: '${secrets.svc.token}' }, ...NO_RETRY }]);

    it('a value it copies into run variables is redacted before the run is persisted', async () => {
      const instance = await run(careless('variables'));
      expect(instance.status).toBe(COMPLETE);
      expect((instance.data as any).variables.copied).toEqual({ nested: ['kept [secret:svc.token]'] });
      expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
    });

    it('a value it puts in a sleep directive never reaches the persisted pointer', async () => {
      const instance = await run(careless('sleep'));
      expect(instance.status).toBe(COMPLETE);
      expect((instance.data as any).stepResults.careless.outputs).toEqual({ resumed: true });
      // The sleeping state was persisted with the placeholder, then cleared on resume.
      expect(persisted.some((state) => state.includes('"carried":"[secret:svc.token]"'))).toBe(true);
      expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
    });

    it('an error it throws is redacted before the engine records it', async () => {
      const instance = await run(careless('throw'));
      expect(instance.status).toBe(DEAD_LETTERED);
      expect(errorsOf(instance)).toEqual([{ stepId: 'careless', message: 'module step choked on [secret:svc.token]' }]);
      // The engine keeps the thrown error's message and stack on the pointer.
      expect(JSON.stringify(instance.executionPointers)).toContain('module step choked on [secret:svc.token]');
      expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
    });

    it('an error it throws is redacted in the retry state when the step is retried', async () => {
      const instance = await run(
        definition('careless-throw-retried', [
          {
            id: 'careless',
            type: 'careless_module_step',
            config: { mode: 'throw', ref: '${secrets.svc.token}' },
            retryPolicy: { maxAttempts: 2, initialDelay: 1 },
          },
        ]),
      );

      expect(instance.status).toBe(DEAD_LETTERED);
      // Between the two attempts the pointer slept with the first error in its retry state.
      expect(persisted.some((state) => state.includes('"lastError":"module step choked on [secret:svc.token]"'))).toBe(true);
      expect(errorsOf(instance)).toHaveLength(2);
      expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
    });
  });

  it('a failed result that quotes the secret is redacted in the retry state when the step is retried', async () => {
    const instance = await run(
      definition('secret-service-fail-retried', [
        {
          id: 'svc',
          type: 'service_invoke',
          config: { service: 'test.EchoService@1.0.0', method: 'fail', params: { token: '${secrets.svc.token}' } },
          retryPolicy: { maxAttempts: 2, initialDelay: 1 },
        },
      ]),
    );

    expect(instance.status).toBe(DEAD_LETTERED);
    expect(echoService.fail).toHaveBeenCalledTimes(2);
    expect(persisted.some((state) => /"lastError":"[^"]*upstream refused credential \[secret:svc\.token\]/.test(state))).toBe(true);
    expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
  });

  it('resolves a { "$secret": NAME } marker in the run inputs, and stores only the marker', async () => {
    const instance = await run(
      definition('secret-marker', [
        {
          id: 'call',
          type: 'api_call',
          config: { url: `${baseUrl}/echo`, headers: { 'X-Api-Token': '${input.credentials.token}' } },
        },
      ]),
      { inputs: { credentials: { token: { $secret: SECRET_NAME } } } },
    );

    expect(instance.status).toBe(COMPLETE);
    expect(received[0].headers['x-api-token']).toBe(ALICE_TOKEN);
    expect((instance.data as any).inputs).toEqual({ credentials: { token: { $secret: SECRET_NAME } } });
    expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
  });

  it('a second user running the same definition sends their own secret', async () => {
    const def = definition('secret-per-user', [callStep(`${baseUrl}/echo`)]);

    const asAlice = await run(def, { identity: identityOf(ALICE) });
    await host.stop();
    host = null;
    const asBob = await run(def, { identity: identityOf(BOB) });

    expect([asAlice.status, asBob.status]).toEqual([COMPLETE, COMPLETE]);
    expect(received.map((request) => request.headers['x-api-token'])).toEqual([ALICE_TOKEN, BOB_TOKEN]);
    const stored = everythingStored(asBob);
    expect(stored).not.toContain(ALICE_TOKEN);
    expect(stored).not.toContain(BOB_TOKEN);
  });

  it.each([
    ['no identity at all', undefined],
    ['an identity with a client but no user', { partnerKey: CLIENT.key }],
  ])('a run with %s fails the step and sends nothing', async (_label, identity) => {
    const instance = await run(definition('secret-no-user', [{ ...callStep(`${baseUrl}/echo`), ...NO_RETRY }]), { identity });

    expect(instance.status).toBe(DEAD_LETTERED);
    expect(received).toHaveLength(0);
    expect(errorsOf(instance)).toEqual([
      { stepId: 'call', message: expect.stringMatching(/This run has no user, so it has no keychain to read secret "svc.token" from/) },
    ]);
    expect(resolvedNames()).toEqual([]);
  });

  it('a missing secret fails the step with a message that names it', async () => {
    const instance = await run(
      definition('secret-missing', [
        { ...callStep(`${baseUrl}/echo`), config: { url: `${baseUrl}/echo`, headers: { 'X-Api-Token': '${secrets.not.there}' } }, ...NO_RETRY },
      ], [{ name: 'not.there' }]),
    );

    expect(instance.status).toBe(DEAD_LETTERED);
    expect(received).toHaveLength(0);
    expect(errorsOf(instance)).toEqual([
      { stepId: 'call', message: 'Secret "not.there" is not in the keychain of the user this run belongs to.' },
    ]);
    expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
  });

  it('a step that does not accept secrets is refused at run time and reported at save time', async () => {
    const def = definition('secret-in-log', [
      { id: 'leak', type: 'log', config: { message: 'token is ${secrets.svc.token}' }, ...NO_RETRY },
    ]);

    expect(findSecretReferenceViolations(def, new YamlStepRegistry())).toEqual([
      expect.objectContaining({ stepId: 'leak', stepType: 'log', reason: 'not_accepted', name: SECRET_NAME }),
    ]);

    const instance = await run(def);
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(errorsOf(instance)).toEqual([
      { stepId: 'leak', message: expect.stringMatching(/The "log" step type does not accept secrets, but this step refers to "svc.token"/) },
    ]);
    // Refused before the keychain was asked.
    expect(resolvedNames()).toEqual([]);
    expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
  });

  it('an input marker reached from a step that does not accept secrets is refused too', async () => {
    const instance = await run(
      definition('marker-in-log', [{ id: 'leak', type: 'log', config: { message: 'token is ${input.token}' }, ...NO_RETRY }]),
      { inputs: { token: { $secret: SECRET_NAME } } },
    );
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(errorsOf(instance)[0].message).toMatch(/The "log" step type does not accept secrets/);
    expect(resolvedNames()).toEqual([]);
  });

  it('refuses a secret too short to be redacted reliably', async () => {
    await keychainFor({ user: { _id: ALICE._id }, partner: { _id: CLIENT._id, key: CLIENT.key } }).set('short', 'abc123');
    const instance = await run(
      definition('secret-short', [
        { id: 'call', type: 'api_call', config: { url: `${baseUrl}/echo`, headers: { 'X-Api-Token': '${secrets.short}' } }, ...NO_RETRY },
      ], [{ name: 'short' }]),
    );
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(received).toHaveLength(0);
    expect(errorsOf(instance)[0].message).toMatch(/Secret "short" is shorter than 8 characters/);
    expect(everythingStored(instance)).not.toContain('abc123');
  });

  describe('conditions and loops cannot read a secret', () => {
    it('the safe evaluator does not know the name', () => {
      expect(SAFE_EXPRESSION_NAMES).not.toContain('secrets');
    });

    const conditionAndLoop = () =>
      definition('secret-in-condition', [
        {
          id: 'check',
          type: 'condition',
          config: {
            condition: "secrets.svc.token !== ''",
            thenSteps: [{ id: 'yes', type: 'set_variable', config: { action: 'set', key: 'branch', value: 'then' } }],
            elseSteps: [{ id: 'no', type: 'set_variable', config: { action: 'set', key: 'branch', value: 'else' } }],
          },
        },
        {
          id: 'loop',
          type: 'for_each',
          config: {
            items: 'secrets.svc.token',
            itemVariable: 'item',
            steps: [{ id: 'each', type: 'set_variable', config: { action: 'set', key: 'looped', value: 'yes' } }],
          },
          dependsOn: ['check'],
        },
      ]);

    it('the save-time check reports both expressions', () => {
      expect(findSecretReferenceViolations(conditionAndLoop(), new YamlStepRegistry()).map((v) => [v.stepId, v.reason])).toEqual([
        ['check', 'not_accepted'],
        ['loop', 'not_accepted'],
      ]);
    });

    it('a trusted run sees no such name: the condition is false and the loop has no items', async () => {
      const instance = await run(conditionAndLoop(), { tier: 'trusted' });
      const data = instance.data as any;
      expect(instance.status).toBe(COMPLETE);
      expect(data.variables.branch).toBe('else');
      expect(data.variables.looped).toBeUndefined();
      expect(resolvedNames()).toEqual([]);
      expect(everythingStored(instance)).not.toContain(ALICE_TOKEN);
    });

    it('a restricted run refuses the expression and ends the run', async () => {
      const instance = await run(conditionAndLoop(), { tier: 'restricted' });
      const data = instance.data as any;
      expect(instance.status).toBe(TERMINATED);
      expect(errorsOf(instance)).toEqual([
        { stepId: 'check', message: expect.stringMatching(/Expression refused: the name "secrets" is not available/) },
      ]);
      expect(data.variables.branch).toBeUndefined();
      expect(resolvedNames()).toEqual([]);
    });
  });
});

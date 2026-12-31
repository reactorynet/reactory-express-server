/**
 * `retryOnErrors` patterns in restricted definitions, on a real workflow-es
 * host.
 *
 * In a restricted definition a `/pattern/` entry is tested against the step's
 * error message under the bounds a `validation` step's pattern has
 * (policy/BoundedRegex.ts). When a bound is reached the filter cannot be
 * evaluated: the attempt is not retried, and the final failure says why. A
 * trusted definition runs the pattern on native RegExp, as before.
 *
 * The failing step is a test step registered as safe, so a restricted run may
 * use it, and its error message is the author's own text, as any step's
 * message can be.
 */

jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: async () => ({
    id: 'rebuilt-context',
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    hasRole: () => false,
    getService: () => undefined,
  }),
}));

jest.mock('@reactory/server-modules/reactory-core/workflow/InstanceResourceManager', () => {
  const registry = new Map<string, any>();
  class InstanceResourceManager {
    constructor(_ns: string, _name: string, _version: string, private readonly instanceId: string) {}
    static register(id: string, manager: any) { registry.set(id, manager); }
    static forInstance(id: string) { return registry.get(id) || null; }
    static unregister(id: string) { registry.delete(id); }
    debug() {}
    info() {}
    warn() {}
    error() {}
    async close() { registry.delete(this.instanceId); }
  }
  return { __esModule: true, InstanceResourceManager };
});

import {
  configureWorkflow,
  MemoryPersistenceProvider,
  WorkflowInstance,
} from '@reactorynet/workflow-es';
import { buildYamlWorkflowClass, engineWorkflowId } from '../../YamlFlowBuilder';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../execution/WorkflowIdentity';
import { WorkflowTrustTier } from '../../types/StepTrust';
import { RESTRICTED_REGEX_MAX_PATTERN_LENGTH } from '../../policy/RestrictedLimits';

const COMPLETE = 2;
const TERMINATED = 3;
const DEAD_LETTERED = 4;

jest.setTimeout(30000);

const SYSTEM_CONTEXT: any = { id: 'system-context', user: null, partner: null };
const CLIENT = { _id: 'c1c1c1c1c1c1c1c1c1c1c1c1', key: 'client-a' };
const USER = {
  _id: 'a00000000000000000000001',
  email: 'user@example.test',
  memberships: [{ clientId: CLIENT._id, organizationId: null as string | null, businessUnitId: null as string | null, roles: ['USER'], enabled: true }],
};

/** A pattern that backtracks exponentially against a run of `a`s that does not end the way it wants. */
const SLOW_PATTERN = '/^(a+)+$/';
const SLOW_MESSAGE = `${'a'.repeat(32)}!`;

/** Attempts made by the failing step, per definition name. */
const attempts: Record<string, number> = {};

class FailingTestStep {
  public readonly stepType = 'failing_test_step';

  constructor(public readonly id: string, public readonly config: Record<string, any>) {}

  validateConfig() {
    return { valid: true, errors: [] as string[] };
  }

  async execute(): Promise<any> {
    const key = String(this.config.counter);
    attempts[key] = (attempts[key] || 0) + 1;
    return { success: false, error: String(this.config.message) };
  }
}

function definition(name: string, step: Record<string, any>, metadata?: Record<string, any>) {
  return {
    nameSpace: 'test',
    name,
    version: '1.0.0',
    ...(metadata ? { metadata } : {}),
    steps: [{ id: 'fails', type: 'failing_test_step', ...step, config: { counter: name, ...(step.config || {}) } }],
  };
}

function freshData() {
  return {
    inputs: {},
    variables: {},
    stepResults: {},
    env: {},
    outputs: {},
    __identity: { userId: USER._id, userEmail: USER.email, partnerKey: CLIENT.key },
  };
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

describe('retryOnErrors patterns in restricted definitions, on the engine', () => {
  let persistence: MemoryPersistenceProvider;
  let host: any;

  beforeEach(() => {
    Object.keys(attempts).forEach((key) => delete attempts[key]);
    setWorkflowIdentityLoaders({
      findUserById: async (id: string) => (id === USER._id ? (USER as any) : null),
      findUserByEmail: async (email: string) => (email === USER.email ? (USER as any) : null),
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    clearWorkflowContextCache();
    persistence = new MemoryPersistenceProvider();
    const registry = new YamlStepRegistry();
    registry.registerStep('failing_test_step', FailingTestStep as any, { trust: 'safe' }, undefined, 'module');
    configureYamlFlowRuntime({ registry, systemContext: SYSTEM_CONTEXT });
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    resetWorkflowIdentityLoaders();
  });

  async function run(def: any, tier: WorkflowTrustTier): Promise<WorkflowInstance> {
    const config = configureWorkflow({ pollIntervalMs: 1000 });
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    host.registerWorkflow(buildYamlWorkflowClass(def, tier));
    await host.start();
    const id = await host.startWorkflow(engineWorkflowId(def), def.version, freshData());
    return runToEnd(persistence, id);
  }

  /** Everything the engine kept about the final failure. */
  const finalFailure = (instance: WorkflowInstance): string => JSON.stringify(instance.executionPointers);

  it('a pattern that would run for a long time against the step\'s own message is stopped and the step is not retried', async () => {
    const started = Date.now();
    const instance = await run(
      definition('slow-pattern', {
        config: { message: SLOW_MESSAGE },
        retryPolicy: { maxAttempts: 3, initialDelay: 1, retryOnErrors: [SLOW_PATTERN] },
      }),
      'restricted',
    );

    expect(instance.status).toBe(DEAD_LETTERED);
    expect(attempts['slow-pattern']).toBe(1);
    expect(finalFailure(instance)).toContain('the retryOnErrors filter could not be evaluated within its limits');
    expect(finalFailure(instance)).toMatch(/did not finish within \d+ms and was stopped/);
    // Unbounded, 2^32 backtracking steps would hold the event loop far longer.
    expect(Date.now() - started).toBeLessThan(15000);
  });

  it('applies the same bound to the workflow\'s metadata.retryPolicy', async () => {
    const instance = await run(
      definition(
        'slow-workflow-pattern',
        { config: { message: SLOW_MESSAGE } },
        { retryPolicy: { maxAttempts: 3, initialDelay: 1, retryOnErrors: [SLOW_PATTERN] } },
      ),
      'restricted',
    );

    expect(instance.status).toBe(DEAD_LETTERED);
    expect(attempts['slow-workflow-pattern']).toBe(1);
    expect(finalFailure(instance)).toContain('the retryOnErrors filter could not be evaluated within its limits');
  });

  it('a pattern over the length limit is never evaluated and the step is not retried', async () => {
    const long = `/${'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1)}/`;
    const instance = await run(
      definition('long-pattern', {
        config: { message: 'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1) },
        retryPolicy: { maxAttempts: 3, initialDelay: 1, retryOnErrors: [long] },
      }),
      'restricted',
    );

    expect(instance.status).toBe(DEAD_LETTERED);
    expect(attempts['long-pattern']).toBe(1);
    expect(finalFailure(instance)).toContain('the retryOnErrors filter could not be evaluated within its limits');
    expect(finalFailure(instance)).toContain(`restricted workflows allow at most ${RESTRICTED_REGEX_MAX_PATTERN_LENGTH}`);
  });

  it('a normal pattern still decides which failures are retried', async () => {
    const matching = await run(
      definition('pattern-matches', {
        config: { message: 'Upstream TIMEOUT after 30s' },
        retryPolicy: { maxAttempts: 2, initialDelay: 1, retryOnErrors: ['/time(d )?out/i'] },
      }),
      'restricted',
    );
    expect(matching.status).toBe(DEAD_LETTERED);
    expect(attempts['pattern-matches']).toBe(2);
    expect(finalFailure(matching)).toContain('all 2 attempts failed');

    await host.stop();
    host = null;
    const other = await run(
      definition('pattern-misses', {
        config: { message: 'bad input' },
        retryPolicy: { maxAttempts: 2, initialDelay: 1, retryOnErrors: ['/time(d )?out/i', 'refused'] },
      }),
      'restricted',
    );
    expect(other.status).toBe(DEAD_LETTERED);
    expect(attempts['pattern-misses']).toBe(1);
    expect(finalFailure(other)).toContain('the error matches none of retryOnErrors');
  });

  it('a plain-text entry stays a case-insensitive substring test', async () => {
    const instance = await run(
      definition('plain-text', {
        config: { message: 'Connection REFUSED by peer' },
        retryPolicy: { maxAttempts: 2, initialDelay: 1, retryOnErrors: ['refused'] },
      }),
      'restricted',
    );
    expect(attempts['plain-text']).toBe(2);
    expect(finalFailure(instance)).toContain('all 2 attempts failed');
  });

  it('a trusted definition is unchanged: its patterns run on native RegExp, without the bounds', async () => {
    // Over the restricted length limit, yet compiled and matched as before.
    const long = `/${'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1)}/`;
    const instance = await run(
      definition('trusted-long-pattern', {
        config: { message: 'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1) },
        retryPolicy: { maxAttempts: 2, initialDelay: 1, retryOnErrors: [long] },
      }),
      'trusted',
    );
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(attempts['trusted-long-pattern']).toBe(2);
    expect(finalFailure(instance)).toContain('all 2 attempts failed');
    expect(finalFailure(instance)).not.toContain('could not be evaluated');
  });
});

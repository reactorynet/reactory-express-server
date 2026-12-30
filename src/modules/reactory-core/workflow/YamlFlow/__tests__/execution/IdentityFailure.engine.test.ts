/**
 * Identity failures on a real workflow-es host.
 *
 * Before identity hardening, a step whose user could not be resolved ran with
 * the system context. These tests drive YAML workflows through the durable
 * engine and pin what happens now:
 *
 *   1. a run whose identity names a missing or deleted user is TERMINATED with a
 *      recorded reason, the failing step is logged to the instance log, and no
 *      step body ever runs — under the system context or any other;
 *   2. it is not retried, even when the step declares a retry policy;
 *   3. a transient lookup failure is retried under the step's retry policy and
 *      then dead-letters, still without running the step;
 *   4. a run with no identity still runs under the system context;
 *   5. an identity persisted before `userId` existed (email only) still runs as
 *      that user.
 */

const mockContextFactory = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

/** Instance log lines, captured from the per-instance log manager. */
const mockInstanceLog: Array<{ instanceId: string; level: string; message: string; meta?: any }> = [];
jest.mock('@reactory/server-modules/reactory-core/workflow/InstanceResourceManager', () => {
  const registry = new Map<string, any>();
  class InstanceResourceManager {
    constructor(_ns: string, _name: string, _version: string, private readonly instanceId: string) {}
    static register(id: string, manager: any) {
      registry.set(id, manager);
    }
    static forInstance(id: string) {
      return registry.get(id) || null;
    }
    static unregister(id: string) {
      registry.delete(id);
    }
    private write(level: string, message: string, meta?: any) {
      mockInstanceLog.push({ instanceId: this.instanceId, level, message, meta });
    }
    debug(message: string, meta?: any) { this.write('debug', message, meta); }
    info(message: string, meta?: any) { this.write('info', message, meta); }
    warn(message: string, meta?: any) { this.write('warn', message, meta); }
    error(message: string, meta?: any) { this.write('error', message, meta); }
    async close() {
      registry.delete(this.instanceId);
    }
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
import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../execution/WorkflowIdentity';
import { StepExecutionContext, StepExecutionResult } from '../../steps/interfaces/IYamlStep';

const COMPLETE = 2;
const TERMINATED = 3;
const DEAD_LETTERED = 4;
/** workflow-es PointerStatus.Failed */
const POINTER_FAILED = 6;

jest.setTimeout(30000);

const SYSTEM_CONTEXT: any = { id: 'system-context', user: null, partner: null };
const ALICE = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', email: 'alice@example.test', deleted: false };
const BOB_DELETED = { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', email: 'bob@example.test', deleted: true };
const CLIENT = { _id: 'client-1', key: 'tenant-a' };

/** Every run of the probe step, with the context it was given. */
const runs: Array<{ step: string; context: any }> = [];

class ProbeStep extends BaseYamlStep {
  public readonly stepType = 'test_identity_probe';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    runs.push({ step: this.id, context: context.reactoryContext });
    return { success: true, outputs: { ran: true }, metadata: {} };
  }
}

function registry(): YamlStepRegistry {
  const r = new YamlStepRegistry();
  r.registerStep('test_identity_probe', ProbeStep as any, {}, undefined, 'module');
  return r;
}

function definition(name: string, stepExtras: Record<string, any> = {}) {
  return {
    nameSpace: 'test',
    name,
    version: '1.0.0',
    steps: [
      { id: 'first', type: 'test_identity_probe', config: {}, ...stepExtras },
      { id: 'second', type: 'test_identity_probe', config: {}, dependsOn: ['first'] },
    ],
  };
}

function freshData(identity?: Record<string, any>) {
  return {
    inputs: {},
    variables: {},
    stepResults: {},
    env: {},
    outputs: {},
    ...(identity ? { __identity: identity } : {}),
  };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function runToEnd(persistence: MemoryPersistenceProvider, id: string): Promise<WorkflowInstance> {
  let instance: WorkflowInstance | undefined;
  await waitFor(
    async () => {
      instance = await persistence.getWorkflowInstance(id);
      return !!instance && [COMPLETE, TERMINATED, DEAD_LETTERED].includes(instance.status);
    },
    20000,
    `instance ${id} to finish`,
  );
  return instance!;
}

describe('workflow identity failures on the engine', () => {
  let persistence: MemoryPersistenceProvider;
  let host: any;
  let users: any[];
  const findUserById = jest.fn();
  const findUserByEmail = jest.fn();
  const findClientByKey = jest.fn();

  beforeEach(() => {
    runs.length = 0;
    mockInstanceLog.length = 0;
    users = [ALICE, BOB_DELETED];
    // mockReset, not mockClear: a test that makes a lookup reject must not leak.
    findUserById.mockReset().mockImplementation(async (id: string) => users.find((u) => u._id === id) || null);
    findUserByEmail.mockReset().mockImplementation(async (email: string) => users.find((u) => u.email === email) || null);
    findClientByKey.mockReset().mockImplementation(async (key: string) => (key === CLIENT.key ? CLIENT : null));
    mockContextFactory.mockReset();
    mockContextFactory.mockImplementation(async () => ({ id: 'rebuilt-context' }));
    setWorkflowIdentityLoaders({ findUserById, findUserByEmail, findClientByKey });
    clearWorkflowContextCache();
    persistence = new MemoryPersistenceProvider();
    configureYamlFlowRuntime({ registry: registry(), systemContext: SYSTEM_CONTEXT });
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    resetWorkflowIdentityLoaders();
  });

  async function start(def: any, data: any): Promise<string> {
    // The minimum poll interval, so a retry that is due would be picked up quickly.
    const config = configureWorkflow({ pollIntervalMs: 1000 });
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    host.registerWorkflow(buildYamlWorkflowClass(def));
    await host.start();
    return host.startWorkflow(engineWorkflowId(def), def.version, data);
  }

  it.each([
    ['a missing user', { userId: 'cccccccccccccccccccccccc', userEmail: 'gone@example.test', partnerKey: 'tenant-a' }, 'does not exist'],
    ['a deleted user', { userId: BOB_DELETED._id, userEmail: BOB_DELETED.email, partnerKey: 'tenant-a' }, 'is deleted'],
    ['a deleted user on an email-only identity', { userEmail: BOB_DELETED.email, partnerKey: 'tenant-a' }, 'is deleted'],
    ['an unknown client key', { userId: ALICE._id, partnerKey: 'no-such-client' }, 'does not exist'],
  ])('terminates a run whose identity names %s, with a recorded reason', async (_label, identity, reasonText) => {
    const id = await start(definition('identity-refused'), freshData(identity));
    const instance = await runToEnd(persistence, id);

    // Terminated, not completed, and no step body ran under any context.
    expect(instance.status).toBe(TERMINATED);
    expect(runs).toHaveLength(0);
    expect(mockContextFactory).not.toHaveBeenCalled();

    // The reason is recorded on the instance...
    const termination = (instance.data as any).__reactory.termination;
    expect(termination).toMatchObject({ code: 'cancelled', source: 'step' });
    expect(termination.message).toContain('Step "first"');
    expect(termination.message).toContain(reasonText);
    expect(instance.completeTime).toBeTruthy();
    expect((instance.data as any).__errors).toEqual([
      expect.objectContaining({ stepId: 'first', message: expect.stringContaining(reasonText) }),
    ]);

    // ...the failing step is the one that failed in the engine...
    const failed = instance.executionPointers.filter((p: any) => p.status === POINTER_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0].persistenceData._errors[0].message).toContain(reasonText);

    // ...and the instance log says what happened.
    const errors = mockInstanceLog.filter((line) => line.instanceId === id && line.level === 'error');
    expect(errors).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/^Step "first" \(test_identity_probe\) cannot run: .*The workflow run is terminated\.$/) }),
    ]);
  });

  it('does not retry a refused identity even when the step has a retry policy', async () => {
    const def = definition('identity-refused-retry', { retryPolicy: { maxAttempts: 5, initialDelay: 1 } });
    const id = await start(def, freshData({ userId: BOB_DELETED._id, partnerKey: 'tenant-a' }));
    const instance = await runToEnd(persistence, id);
    expect(instance.status).toBe(TERMINATED);

    // Give a due retry every chance to happen: two poll intervals.
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const after = await persistence.getWorkflowInstance(id);

    expect(after.status).toBe(TERMINATED);
    expect(findUserById).toHaveBeenCalledTimes(1);
    expect(runs).toHaveLength(0);
  });

  it('retries a transient lookup failure under the step retry policy, then dead-letters without running the step', async () => {
    findUserById.mockRejectedValue(new Error('connection refused'));
    // maxAttempts counts every attempt, the first included (see RetryPolicy.ts).
    const def = definition('identity-lookup-down', { retryPolicy: { maxAttempts: 2, initialDelay: 1 } });
    const id = await start(def, freshData({ userId: ALICE._id, partnerKey: 'tenant-a' }));
    const instance = await runToEnd(persistence, id);

    expect(instance.status).toBe(DEAD_LETTERED);
    // First attempt plus one retry.
    expect(findUserById).toHaveBeenCalledTimes(2);
    expect(runs).toHaveLength(0);
    expect((instance.data as any).__reactory?.termination).toBeUndefined();
  });

  it('runs every step under the system context when the run has no identity', async () => {
    const id = await start(definition('platform-run'), freshData());
    const instance = await runToEnd(persistence, id);

    expect(instance.status).toBe(COMPLETE);
    expect(runs.map((r) => r.step)).toEqual(['first', 'second']);
    expect(runs.every((r) => r.context === SYSTEM_CONTEXT)).toBe(true);
    expect(mockContextFactory).not.toHaveBeenCalled();
  });

  it('runs an email-only identity (persisted before userId) as that user', async () => {
    const id = await start(definition('legacy-identity'), freshData({ userEmail: ALICE.email, partnerKey: 'tenant-a' }));
    const instance = await runToEnd(persistence, id);

    expect(instance.status).toBe(COMPLETE);
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run.context).not.toBe(SYSTEM_CONTEXT);
      expect(run.context.user).toBe(ALICE);
      expect(run.context.partner).toBe(CLIENT);
    }
    // Both steps share one cached context for the user.
    expect(mockContextFactory).toHaveBeenCalledTimes(1);
  });

  it('runs a userId identity as that user', async () => {
    const id = await start(definition('id-identity'), freshData({ userId: ALICE._id, userEmail: ALICE.email, partnerKey: 'tenant-a' }));
    const instance = await runToEnd(persistence, id);

    expect(instance.status).toBe(COMPLETE);
    expect(runs.map((r) => r.context.user)).toEqual([ALICE, ALICE]);
    expect(findUserByEmail).not.toHaveBeenCalled();
  });
});

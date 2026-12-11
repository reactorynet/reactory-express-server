/**
 * The delay step on a real workflow-es host.
 *
 *   1. A delay above the durable threshold suspends the run: the pointer sleeps
 *      with its wake-up time stored on the instance, and the step does not hold
 *      a timer in the process.
 *   2. The run resumes after the host is stopped and a new host is started on the
 *      same persistence, and the steps after the delay run.
 *   3. A delay longer than Node's timer limit (about 24.8 days) is stored with
 *      the correct wake-up time, read back from persistence without waiting.
 *   4. A short delay keeps its timing: it waits in-process and never sleeps in
 *      the engine.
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
  PointerStatus,
  WorkflowInstance,
  WorkflowStatus,
} from '@reactorynet/workflow-es';
import { buildYamlWorkflowClass, engineWorkflowId } from '../../YamlFlowBuilder';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { StepExecutionContext, StepExecutionResult } from '../../steps/interfaces/IYamlStep';
import { ENV_DELAY_DURABLE_THRESHOLD_MS, MAX_IN_PROCESS_DELAY_MS } from '../../steps/core/DelayStep';
import { WorkflowTrustTier } from '../../types/StepTrust';

jest.setTimeout(30000);

const SYSTEM_CONTEXT: any = { id: 'system-context', user: null, partner: null };
const DAY = 24 * 60 * 60 * 1000;

/** Every run of the probe step, with the time it ran. */
const runs: Array<{ step: string; at: number }> = [];

class AfterProbe extends BaseYamlStep {
  public readonly stepType = 'test_delay_probe';

  protected async executeStep(_context: StepExecutionContext): Promise<StepExecutionResult> {
    runs.push({ step: this.id, at: Date.now() });
    return { success: true, outputs: { ran: true }, metadata: {} };
  }
}

function registry(): YamlStepRegistry {
  const r = new YamlStepRegistry();
  r.registerStep('test_delay_probe', AfterProbe as any, { trust: 'safe' }, undefined, 'module');
  return r;
}

function definition(name: string, delayConfig: Record<string, any>) {
  return {
    nameSpace: 'test',
    name,
    version: '1.0.0',
    steps: [
      { id: 'wait', type: 'delay', config: delayConfig },
      { id: 'after', type: 'test_delay_probe', config: {}, dependsOn: ['wait'] },
    ],
  };
}

function freshData() {
  return { inputs: {}, variables: {}, stepResults: {}, env: {}, outputs: {} };
}

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

const pointerFor = (instance: WorkflowInstance | undefined, stepName: string) =>
  instance?.executionPointers.find((p: any) => p.stepName === stepName);

describe('delay on the engine', () => {
  let persistence: MemoryPersistenceProvider;
  let hosts: any[];

  beforeEach(() => {
    runs.length = 0;
    hosts = [];
    mockContextFactory.mockReset();
    clearWorkflowContextCache();
    persistence = new MemoryPersistenceProvider();
    configureYamlFlowRuntime({ registry: registry(), systemContext: SYSTEM_CONTEXT });
  });

  afterEach(async () => {
    for (const host of hosts) {
      try { await host.stop(); } catch { /* already stopped */ }
    }
    delete process.env[ENV_DELAY_DURABLE_THRESHOLD_MS];
  });

  async function startHost(def: any, tier: WorkflowTrustTier = 'trusted'): Promise<any> {
    const config = configureWorkflow({ pollIntervalMs: 1000 });
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    const host = config.getHost();
    host.registerWorkflow(buildYamlWorkflowClass(def, tier));
    await host.start();
    hosts.push(host);
    return host;
  }

  async function sleepingPointer(id: string) {
    return waitFor(async () => {
      const instance = await persistence.getWorkflowInstance(id);
      const pointer: any = pointerFor(instance, 'wait');
      return pointer && pointer.status === PointerStatus.Sleeping ? { instance: instance!, pointer } : undefined;
    }, 10000, 'the delay to sleep');
  }

  it('suspends the run and resumes it on a new host after the first one stops', async () => {
    process.env[ENV_DELAY_DURABLE_THRESHOLD_MS] = '0';
    const def = definition('durable-restart', { duration: 1500 });
    const first = await startHost(def);
    const startedAt = Date.now();
    const id = await first.startWorkflow(engineWorkflowId(def), def.version, freshData());

    const { instance, pointer } = await sleepingPointer(id);
    expect(pointer.sleepUntil).toBeGreaterThanOrEqual(startedAt + 1500);
    expect(pointer.persistenceData.__delay).toMatchObject({ stepId: 'wait', duration: 1500, wakeAt: pointer.sleepUntil });
    expect(instance.status).toBe(WorkflowStatus.Runnable);
    expect(instance.nextExecution).toBe(pointer.sleepUntil);
    expect(runs).toEqual([]);

    await first.stop();

    // A new host on the same persistence picks the run up when it is due.
    await startHost(def);
    const done = await waitFor(async () => {
      const current = await persistence.getWorkflowInstance(id);
      return current && current.status === WorkflowStatus.Complete ? current : undefined;
    }, 15000, 'the run to complete');

    expect(runs.map((r) => r.step)).toEqual(['after']);
    expect(runs[0].at).toBeGreaterThanOrEqual(pointer.sleepUntil);
    const wait = (done.data as any).stepResults.wait;
    expect(wait.success).toBe(true);
    expect(wait.outputs.delayDuration).toBe(1500);
    expect(wait.outputs.actualDuration).toBeGreaterThanOrEqual(1500);
    expect(wait.metadata).toMatchObject({ durable: true });
    // The pointer's resume state is cleared once the step completes.
    expect((pointerFor(done, 'wait') as any).persistenceData).toBeUndefined();
  });

  it.each([
    ['a trusted run', 'trusted' as const, '25d', 25 * DAY],
    ['a restricted run, at the 30-day default maximum', 'restricted' as const, '30d', 30 * DAY],
  ])('stores a delay longer than the timer limit with the correct wake-up time, in %s', async (_label, tier, text, duration) => {
    expect(duration).toBeGreaterThan(MAX_IN_PROCESS_DELAY_MS);
    const def = definition(`durable-long-${tier}`, { durationText: text });
    const host = await startHost(def, tier);
    const before = Date.now();
    const id = await host.startWorkflow(engineWorkflowId(def), def.version, freshData());

    const { instance, pointer } = await sleepingPointer(id);
    const after = Date.now();

    expect(pointer.sleepUntil).toBeGreaterThanOrEqual(before + duration);
    expect(pointer.sleepUntil).toBeLessThanOrEqual(after + duration);
    expect(instance.nextExecution).toBe(pointer.sleepUntil);
    expect(instance.status).toBe(WorkflowStatus.Runnable);
    const outputs = (instance.data as any).stepResults.wait.outputs;
    expect(new Date(outputs.wakeAt).getTime()).toBe(pointer.sleepUntil);
    expect(outputs.delayDuration).toBe(duration);
    expect(runs).toEqual([]);
  });

  it('keeps a short delay in-process, with its timing', async () => {
    const def = definition('short', { duration: 200 });
    const host = await startHost(def);
    const id = await host.startWorkflow(engineWorkflowId(def), def.version, freshData());

    const done = await waitFor(async () => {
      const current = await persistence.getWorkflowInstance(id);
      return current && current.status === WorkflowStatus.Complete ? current : undefined;
    }, 10000, 'the run to complete');

    const pointer: any = pointerFor(done, 'wait');
    expect(pointer.sleepUntil == null).toBe(true);
    const wait = (done.data as any).stepResults.wait;
    expect(wait.outputs.actualDuration).toBeGreaterThanOrEqual(190);
    expect(wait.outputs.actualDuration).toBeLessThan(1000);
    expect(wait.metadata.durable).toBeUndefined();
    expect(runs.map((r) => r.step)).toEqual(['after']);
  });
});

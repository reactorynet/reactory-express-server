/**
 * YamlStepBody — the universal workflow-es StepBody adapter for YAML steps.
 *
 * A single StepBody subclass wraps every YAML step type. The YamlFlowBuilder
 * attaches the step definition at build time via the `.input(...)` setup hook,
 * and at run time this adapter:
 *   1. reads the shared, serializable workflow data (TData) off the engine
 *      instance (context.workflow.data);
 *   2. rebuilds a Reactory context from the carried identity (durable-safe); an
 *      identity that no longer resolves fails the step instead of running it;
 *   3. creates the concrete IYamlStep via the shared registry and executes it
 *      with a YAML IStepExecutionContext built from TData;
 *   4. records outputs back into TData.stepResults / TData.outputs and lets
 *      mutations to TData.variables persist (passed by reference);
 *   5. resolves the keychain secrets the step refers to into a map on the step's
 *      context (never into TData), and afterwards redacts every resolved value
 *      from the step's outputs, metadata, errors, log lines and TData. In a
 *      shared run (`RunAuthority.ts`) only what the starter handed over
 *      resolves, and the step is given the run's authority, read-only, so the
 *      steps that start workflows or call services can apply it;
 *   6. honours an optional durable control directive on the result — a step may ask
 *      to suspend until an external event (`control.waitForEvent`) or to sleep and
 *      re-run (`control.sleep`), which is how module-contributed leaf steps get
 *      first-class suspend/resume without being hardcoded into the builder's
 *      STRUCTURAL_TYPES.
 *
 * This reuses every existing IYamlStep implementation unchanged, and preserves
 * the exact data-flow conventions used by the standalone executor (variables +
 * stepResults), so steps behave identically whether run by the engine or not.
 */

import { StepBody, StepExecutionContext, ExecutionResult } from '@reactorynet/workflow-es';
import { InstanceResourceManager } from '@reactory/server-modules/reactory-core/workflow/InstanceResourceManager';
import { getYamlStepRegistry, createWorkflowContext, WorkflowIdentity } from './YamlFlowRuntime';
import { failStepForIdentity } from './WorkflowIdentity';
import { decideStepTrust, recordStepTrustRefusal } from './StepTrustGuard';
import { gateStepApproval, STEP_APPROVAL_EVENT, STEP_APPROVAL_QUEUE_EVENT } from './StepApprovalGate';
import { keepTerminatedByStep } from './TerminatedByStep';
import { resolveStepSecrets } from './StepSecretResolution';
import { effectiveRunAuthority, type IDefinitionOwner } from './RunAuthority';
import { SecretRedactor, StepSecretValues } from '../secrets/StepSecrets';
import { createBoundedRegexTester } from '../policy/BoundedRegex';
import type { WorkflowTrustTier } from '../types/StepTrust';
import { StepCreationParams } from '../types/WorkflowDefinition';
import { StepControlDirective, StepExecutionResult } from '../steps/interfaces/IYamlStep';
import { stampLastActivity } from '../../termination/TerminationReason';
import {
  computeRetryDelay,
  describeRetryPolicy,
  hasAttemptsLeft,
  evaluateRetryFilter,
  resolveRetryPolicy,
  RetryPolicyInput,
} from './RetryPolicy';


/**
 * The serializable workflow-instance state (TData) for engine-run YAML
 * workflows. Everything here must survive JSON persistence + replay.
 */
export interface YamlWorkflowData {
  /** Workflow inputs provided at start. */
  inputs: Record<string, any>;
  /** Workflow-scoped variables (shared across steps; set_variable and to-do steps persist here). */
  variables: Record<string, any>;
  /** Per-step results keyed by step id: { success, outputs, metadata }. */
  stepResults: Record<string, any>;
  /** Environment snapshot. */
  env: Record<string, any>;
  /** Convenience map of step id → outputs. */
  outputs: Record<string, any>;
  /** Serializable identity used to rebuild a Reactory context at run time. */
  __identity?: WorkflowIdentity;
  /** Workflow metadata surfaced to steps. */
  __workflow?: {
    id: string;
    instanceId: string;
    nameSpace: string;
    name: string;
    version: string;
  };
  /** Accumulated non-fatal errors (continueOnError steps). */
  __errors?: Array<{ stepId: string; message: string }>;
  [key: string]: any;
}

/** Ensure the TData container has all required maps. */
export function ensureYamlWorkflowData(data: any): YamlWorkflowData {
  data.inputs = data.inputs || {};
  data.variables = data.variables || {};
  data.stepResults = data.stepResults || {};
  data.env = data.env || {};
  data.outputs = data.outputs || {};
  return data as YamlWorkflowData;
}

/**
 * Resolve the effective config for a step definition.
 * Mirrors YamlWorkflowExecutor.resolveStepConfig: parse `inputs` (which the YAML
 * designer stores as a JSON string), then merge `config` on top (config wins).
 */
function resolveStepConfig(def: any): Record<string, any> {
  let config: Record<string, any> = {};
  if (def.inputs && typeof def.inputs === 'string') {
    try {
      config = JSON.parse(def.inputs);
    } catch {
      config = {};
    }
  } else if (def.inputs && typeof def.inputs === 'object') {
    config = { ...def.inputs };
  }
  if (def.config && typeof def.config === 'object') {
    config = { ...config, ...def.config };
  }
  return config;
}

/** Lazily-resolved Reactory server logger (cached). */
let serverLogger: any;
let serverLoggerResolved = false;
function getServerLogger(): any {
  if (!serverLoggerResolved) {
    serverLoggerResolved = true;
    try {
      // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
      const mod = require('@reactory/server-core/logging');
      serverLogger = mod.default || mod;
    } catch {
      serverLogger = null;
    }
  }
  return serverLogger;
}

/**
 * Get (or lazily create + register) the InstanceResourceManager for a workflow
 * instance, so every step's logs are written to that instance's log file
 * (<REACTORY_DATA>/workflows/catalog/<ns>/<name>/<version>/logs/<instanceId>.log).
 * Returns null when no instance id is known or REACTORY_DATA is unavailable
 * (e.g. in tests) — callers fall back to the server logger / console.
 */
function getOrCreateInstanceManager(
  instanceId: string | undefined,
  wf: YamlWorkflowData['__workflow'],
): InstanceResourceManager | null {
  if (!instanceId) return null;
  try {
    const existing = InstanceResourceManager.forInstance(instanceId);
    if (existing) return existing;
    const manager = new InstanceResourceManager(
      wf?.nameSpace || 'reactory',
      wf?.name || 'workflow',
      wf?.version || '1.0.0',
      instanceId,
    );
    InstanceResourceManager.register(instanceId, manager);
    manager.info('Workflow instance started', { instanceId, workflow: wf?.id });
    return manager;
  } catch {
    // REACTORY_DATA/APP_DATA_ROOT not set, or fs error — degrade gracefully.
    return null;
  }
}

/**
 * Build the per-step logger. Routes step logging to the workflow instance's
 * InstanceResourceManager (the workflow's own log output), and mirrors to the
 * Reactory server logger for live operator visibility. Falls back to console
 * when neither is available.
 */
/**
 * The logger a step of this instance writes through: the instance log file,
 * then the server logger. Exported for the builder's restricted expression guard.
 */
export function makeLogger(context: StepExecutionContext, data: YamlWorkflowData) {
  const instanceId = (context as any).workflow?.id || data.__workflow?.instanceId;
  const manager = getOrCreateInstanceManager(instanceId, data.__workflow);
  const server = getServerLogger();

  const emit = (level: 'debug' | 'info' | 'warn' | 'error') => (message: string, ...args: any[]) => {
    const meta =
      args.length === 1 && args[0] && typeof args[0] === 'object'
        ? (args[0] as Record<string, unknown>)
        : args.length > 0
          ? { args }
          : undefined;
    let handled = false;
    if (manager) {
      try {
        manager[level](String(message), meta);
        handled = true;
      } catch {
        /* ignore */
      }
    }
    if (server && typeof server[level] === 'function') {
      try {
        server[level](`[wf:${instanceId || '-'}] ${message}`, meta);
        handled = true;
      } catch {
        /* ignore */
      }
    }
    if (!handled) {
      // eslint-disable-next-line no-console
      (console[level] || console.log)(message, ...args);
    }
  };

  return {
    log: emit('info'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    debug: emit('debug'),
  };
}

type StepLogger = ReturnType<typeof makeLogger>;

/**
 * A logger that removes secret values from every message and argument before
 * they reach the instance log or the server log. A plain pass-through until the
 * redactor holds a value.
 */
function redactingLogger(logger: StepLogger, redactor: SecretRedactor): StepLogger {
  const wrap = (write: (message: string, ...args: any[]) => void) =>
    (message: string, ...args: any[]) => {
      if (!redactor.active) {
        write(message, ...args);
        return;
      }
      write(redactor.redactString(String(message)), ...args.map((arg) => redactor.redactValue(arg)));
    };
  return {
    log: wrap(logger.log),
    info: wrap(logger.info),
    warn: wrap(logger.warn),
    error: wrap(logger.error),
    debug: wrap(logger.debug),
  };
}

/** A step result with every secret value replaced, ready to be stored and logged. */
function redactResult(result: StepExecutionResult, redactor: SecretRedactor): StepExecutionResult {
  if (!redactor.active) return result;
  const safe: StepExecutionResult = {
    ...result,
    outputs: redactor.redactValue(result.outputs),
    metadata: redactor.redactValue(result.metadata),
  };
  if (typeof result.error === 'string') safe.error = redactor.redactString(result.error);
  if (typeof (result as any).stackTrace === 'string') {
    (safe as any).stackTrace = redactor.redactString((result as any).stackTrace);
  }
  if (result.control) safe.control = redactor.redactValue(result.control);
  return safe;
}

/**
 * Coerce a step output into JSON-serializable, durable-safe data. Step outputs
 * are persisted into the workflow instance; a non-BSON-serializable value (a
 * mongoose document, a circular structure, functions, etc.) breaks persistence,
 * which silently discards the step advance and causes the engine to re-run the
 * step forever. Round-tripping through JSON drops the unsafe parts; on failure
 * (circular refs) we fall back to a stringified form.
 */
function toSerializable(value: any): any {
  if (value === null || value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    try {
      return { value: String(value) };
    } catch {
      return {};
    }
  }
}

/** Race a step execution against a timeout (ms). */
async function withTimeout<T>(p: Promise<T>, ms: number, stepId: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Step "${stepId}" timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

/**
 * Resolve a `sleep` directive to an absolute instant. `until` (ISO-8601) wins over
 * `durationMs`; an unparseable or past value collapses to "as soon as possible"
 * (now), which re-queues the instance on the next poll rather than sleeping forever.
 */
function resolveSleepUntil(sleep: NonNullable<StepControlDirective['sleep']>): Date {
  if (sleep.until) {
    const parsed = new Date(sleep.until);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const durationMs = typeof sleep.durationMs === 'number' && sleep.durationMs > 0 ? sleep.durationMs : 0;
  return new Date(Date.now() + durationMs);
}

/**
 * No-op anchor step. workflow-es control-flow combinators (.if/.while/.foreach/
 * .parallel) attach to an existing step, so every (sub)workflow must begin with
 * a real step. The builder uses this as the entry anchor.
 */
export class NoOpStepBody extends StepBody {
  public run(context: StepExecutionContext): Promise<ExecutionResult> {
    if ((context as any).pointer) (context as any).pointer.stepName = '(start)';
    return ExecutionResult.next();
  }
}

/**
 * Lightweight named marker step.
 *
 * The structural combinators (condition/for_each/while/parallel/saga/join) are
 * built with native workflow-es primitives whose bodies never set
 * `pointer.stepName`. Prepending this marker before such a combinator stamps a
 * mapped, human-readable name onto the container step's entry pointer, so the
 * inspectors and visual designer can identify it (leaf steps get their name via
 * YamlStepBody). It completes immediately and continues to the combinator.
 */
export class NamedMarkerStepBody extends StepBody {
  /** The YAML step id, stamped onto the pointer for identification. */
  public stepName: string;

  public run(context: StepExecutionContext): Promise<ExecutionResult> {
    const pointer: any = (context as any).pointer;
    if (pointer && this.stepName) pointer.stepName = this.stepName;
    return ExecutionResult.next();
  }
}

/**
 * Durable "wait for event" step body.
 *
 * workflow-es ships a native `WaitFor` primitive, but its body never sets
 * `pointer.stepName`, so a suspended wait_event pointer carries no step name and
 * cannot be mapped back to its YAML step id by the inspectors / visual designer.
 * This body replicates the native suspend/resume semantics exactly, and
 * additionally stamps the pointer with the YAML step id so the waiting step is
 * identifiable everywhere (CLI, inspector, visual inspector, event signalling).
 */
export class WaitForEventStepBody extends StepBody {
  /** Event name to subscribe to (set via an input expression). */
  public eventName: string;
  /** Resolved correlation key (set via an input expression). */
  public eventKey: string;
  /**
   * Effective-date threshold for matching events (set via an input expression).
   *
   * MUST be "now" (or earlier). The engine matches a subscription only when
   * `subscribeAsOf <= event.eventTime`, so a FUTURE value makes the subscription
   * deaf to every event published before it — the event is marked processed and
   * lost, and the wait then never ends. There is no timer that could expire an
   * event-wait pointer, so a `wait_event` step declaring `timeout` is REJECTED at
   * validation time (see validators/WaitEventTimeoutContract.ts); expiry has to
   * be delivered as an event on the same name/key.
   */
  public effectiveDate: Date;
  /** The YAML step id, stamped onto the pointer for identification. */
  public stepName: string;
  /** Captured event payload, exposed to the step's output expression. */
  public eventData: any;

  public run(context: StepExecutionContext): Promise<ExecutionResult> {
    const pointer: any = (context as any).pointer;
    if (pointer && this.stepName) pointer.stepName = this.stepName;

    if (!pointer?.eventPublished) {
      const eff = this.effectiveDate || new Date(2000, 1, 1);
      return ExecutionResult.waitForEvent(this.eventName, this.eventKey, eff);
    }

    this.eventData = pointer.eventData;
    return ExecutionResult.next();
  }
}

/**
 * Flush + close the instance log manager and unregister it. Idempotent: a second
 * call is a no-op (forInstance returns null once unregistered), so it is safe to
 * invoke from both the success and compensation (failure) paths.
 */
async function closeInstanceManager(
  instanceId: string | undefined,
  message: string,
  level: 'info' | 'warn',
): Promise<void> {
  if (!instanceId) return;
  try {
    const manager = InstanceResourceManager.forInstance(instanceId);
    if (manager) {
      try {
        manager[level](message, { instanceId });
      } catch {
        /* ignore log failure */
      }
      await manager.close();
    }
  } catch {
    /* ignore — best-effort cleanup */
  }
}

/**
 * Terminal step appended by the builder to the workflow's top-level sequence
 * (success path). Flushes and closes the instance log manager once the
 * workflow's main flow completes successfully.
 */
export class FinalizeStepBody extends StepBody {
  public async run(context: StepExecutionContext): Promise<ExecutionResult> {
    if ((context as any).pointer) (context as any).pointer.stepName = '(finalize)';
    await closeInstanceManager((context as any).workflow?.id, 'Workflow instance completed', 'info');
    return ExecutionResult.next();
  }
}

/** workflow-es numeric statuses for terminal detection. */
const ENGINE_STATUS_COMPLETE = 2;
const ENGINE_STATUS_TERMINATED = 3;
/**
 * Retries exhausted. This is where a failing YAML step now ends (the final failure
 * dead-letters the instance), so it must count as terminal and failed. Without it,
 * the sweeper never closed the instance log of a dead-lettered run.
 */
const ENGINE_STATUS_DEAD_LETTERED = 4;

/**
 * Finalize the instance log manager IFF the engine instance has reached a
 * terminal state (Complete, Terminated or DeadLettered). Used by the WorkflowRunner's
 * out-of-graph sweeper so the manager is closed even when a step fails and the
 * workflow terminates (the happy path is closed in-graph by FinalizeStepBody).
 *
 * Returns true when the instance was terminal and finalization was attempted
 * (so the caller can stop watching it), false otherwise.
 */
export async function finalizeInstanceIfTerminal(
  persistence: { getWorkflowInstance?: (id: string) => Promise<any> } | null | undefined,
  instanceId: string,
): Promise<boolean> {
  if (!instanceId || !persistence?.getWorkflowInstance) return false;
  let status: number | undefined;
  try {
    const instance = await persistence.getWorkflowInstance(instanceId);
    status = instance?.status;
  } catch {
    return false; // not persisted yet / transient — keep watching
  }
  if (
    status === ENGINE_STATUS_COMPLETE ||
    status === ENGINE_STATUS_TERMINATED ||
    status === ENGINE_STATUS_DEAD_LETTERED
  ) {
    const failed = status !== ENGINE_STATUS_COMPLETE;
    await closeInstanceManager(
      instanceId,
      failed
        ? 'Workflow instance terminated (failed) — finalizing and closing log'
        : 'Workflow instance finalized',
      failed ? 'warn' : 'info',
    );
    return true;
  }
  return false;
}

/**
 * Universal adapter that executes a single YAML step via the registry.
 * `def` (the IYamlWorkflowStep) and `itemVariable` (for foreach scopes) are
 * injected by the builder through the `.input(...)` setup hook.
 */
export class YamlStepBody extends StepBody {
  /** The YAML step definition, injected at build time. */
  public def: any;
  /** foreach item variable name for the enclosing scope, if any. */
  public itemVariable?: string;
  /** foreach index variable name for the enclosing scope, if any. */
  public indexVariable?: string;
  /** Trust tier of the definition, bound by the builder (never from instance data). */
  public tier?: WorkflowTrustTier;
  /** Owner of a user-owned definition, bound by the builder (never from instance data). */
  public definitionOwner?: IDefinitionOwner | null;
  /** Workflow-level `metadata.retryPolicy`, injected at build time. Steps inherit it field by field. */
  public workflowRetryPolicy?: RetryPolicyInput;

  /**
   * Apply the step's retry policy to a failed attempt.
   *
   * Retries are scheduled HERE, not by the engine: the step sleeps its own pointer
   * for the backoff delay and re-runs. The attempt count travels in that pointer's
   * persistence data (`__retry`), so it is per instance, survives a restart, and
   * never touches the step definition that all instances share. The engine only
   * sees the FINAL failure: the builder registers leaves with a retry budget of 0,
   * so that throw dead-letters the instance at once with this message as the
   * recorded reason. Inside a saga the leaf has no engine error behaviour, so the
   * final throw runs the compensation instead.
   *
   * A failure is final when the attempt budget is spent or when `retryOnErrors`
   * rules the error out. In a restricted definition (the tier bound into this
   * step) the `retryOnErrors` patterns are tested under the bounds of
   * `policy/BoundedRegex.ts`; when one is reached the filter cannot be
   * evaluated, and the failure is final and says so.
   *
   * The caller passes a message that is already redacted, and the redacting
   * logger: the message is logged, persisted in the pointer (`__retry.lastError`)
   * and thrown to the engine, and none of those may carry a resolved secret.
   */
  private handleFailure(
    context: StepExecutionContext,
    def: any,
    message: string,
    logger: { warn: (m: string) => void; error: (m: string) => void },
    thrownPrefix: string,
  ): Promise<ExecutionResult> {
    const policy = resolveRetryPolicy(def.retryPolicy, this.workflowRetryPolicy);
    const persisted = ((context as any).persistenceData || {}) as Record<string, any>;
    const previous = persisted.__retry && typeof persisted.__retry.attempt === 'number' ? persisted.__retry.attempt : 0;
    const attempt = previous + 1;
    const tester = this.tier === 'restricted' ? createBoundedRegexTester() : undefined;
    const filter = evaluateRetryFilter(policy, message, tester);
    const retryable = filter.retryable;
    const label = `Step "${def.id}" (${def.type}) attempt ${attempt} of ${policy.maxAttempts}`;

    if (retryable && hasAttemptsLeft(policy, attempt)) {
      const delay = computeRetryDelay(policy, attempt);
      logger.warn(`${label} failed: ${message} — retrying in ${delay}ms (${describeRetryPolicy(policy)})`);
      return ExecutionResult.sleep(new Date(Date.now() + delay), {
        ...persisted,
        __stepId: def.id,
        __retry: { attempt, lastError: message, at: new Date().toISOString() },
      });
    }

    const why = filter.unevaluated
      ? `not retried: the retryOnErrors filter could not be evaluated within its limits (${filter.unevaluated})`
      : !retryable
      ? `not retried: the error matches none of retryOnErrors [${policy.retryOnErrors.join(', ')}]`
      : policy.maxAttempts <= 1
        ? 'no retries configured'
        : `all ${policy.maxAttempts} attempts failed`;
    logger.error(`${label} failed: ${message} — ${why}; the workflow stops here`);
    throw new Error(`${thrownPrefix}${message} (${why})`);
  }

  public async run(context: StepExecutionContext): Promise<ExecutionResult> {
    // LAST-ACTIVITY HEARTBEAT.
    //
    // Stamped on the server-side instance object the engine is about to persist
    // anyway, so it costs ZERO extra writes: the next engine persist carries it.
    // A consumer can then distinguish "the engine is stuck" (no progress, but a
    // recent heartbeat) from "the engine lost track of a run that kept working"
    // (lastActivity hours old while files are still being written — exactly the
    // 41-completed-steps-then-2.5-hours-of-writes incident).
    stampLastActivity(context.workflow);

    const data = ensureYamlWorkflowData(context.workflow?.data || {});
    const def = this.def;

    if (!def || !def.type) {
      return ExecutionResult.next();
    }

    // Label the engine execution pointer with the YAML step id so the instance
    // inspector shows meaningful step names instead of "Step <n>".
    if ((context as any).pointer) {
      (context as any).pointer.stepName = def.name || def.id;
    }

    // Expose the current foreach element (and index, when known) as variables.
    if (context.item !== undefined && context.item !== null && this.itemVariable) {
      data.variables[this.itemVariable] = context.item;
    }

    // Build the logger up front so setup failures (config validation, etc.) are
    // also captured in the instance log, not just step-execution failures.
    const logger = makeLogger(context, data);
    // A privileged step in a restricted definition is refused before anything runs.
    // One of a promoted user-owned definition in a run that is not its owner's
    // needs an approval for this execution (WP-34, WP-37). One decision, acted on here.
    const pointer: any = (context as any).pointer;
    const trust = decideStepTrust({
      tier: this.tier, definitionOwner: this.definitionOwner, data, step: def, registry: getYamlStepRegistry(),
    });
    const refused = trust.outcome === 'refuse'
      ? recordStepTrustRefusal({ decision: trust, step: def, instance: context.workflow, data, logger })
      : null;
    if (refused) {
      // The refusal terminated the run; the engine must not dead-letter the throw.
      keepTerminatedByStep(context.workflow, pointer);
      stampLastActivity(context.workflow);
      throw refused;
    }

    // The approver, for an execution that runs under an approval. Only the
    // server's approval record names one; the step then acts as that person.
    let approverContext: any = null;
    if (trust.outcome === 'approval') {
      let gate: Awaited<ReturnType<typeof gateStepApproval>>;
      try {
        gate = await gateStepApproval({
          instance: context.workflow, pointer, def, data, owner: this.definitionOwner, tier: this.tier, registry: getYamlStepRegistry(),
        });
      } catch (err) {
        // The approval records could not be read or written. The step does not run;
        // the attempt is retried under the step's retry policy, then dead-letters.
        // continueOnError does not apply: a step never runs, or is skipped, without
        // its approval.
        stampLastActivity(context.workflow);
        const message = `Step "${def.id}" (${def.type}) could not check its approval: ${err instanceof Error ? err.message : String(err)}`;
        return this.handleFailure(context, def, message, logger, `[${def.id}] `);
      }
      if (gate.kind === 'end') {
        delete (data as any).__approval;
        const ended = recordStepTrustRefusal({
          decision: { outcome: 'refuse', stepType: trust.stepType, tier: trust.tier, reason: gate.reason, sharedRunOfPromoted: true },
          step: def,
          instance: context.workflow,
          data,
          logger,
        });
        keepTerminatedByStep(context.workflow, pointer);
        stampLastActivity(context.workflow);
        throw ended;
      }
      if (gate.kind === 'queue') {
        // Over the run's open-request limit: no request yet. Wait for one of the
        // run's requests to change state, then look again.
        (data as any).__approval = { status: 'queued', stepId: def.id, stepType: trust.stepType };
        logger.info(`Step "${def.id}" (${def.type}) waits for room to ask for approval (at most ${gate.limit} open requests per run)`);
        if (pointer) {
          pointer.eventPublished = false;
          pointer.eventData = undefined;
        }
        stampLastActivity(context.workflow);
        const instanceId = String((context as any).workflow?.id || data.__workflow?.instanceId || '');
        return ExecutionResult.waitForEvent(STEP_APPROVAL_QUEUE_EVENT, instanceId, new Date());
      }
      if (gate.kind === 'wait') {
        // What readers of the run see: which step waits, since when, until when.
        (data as any).__approval = {
          status: 'waiting',
          stepId: def.id,
          stepType: trust.stepType,
          requestedAt: gate.request.requestedAt.toISOString(),
          expiresAt: gate.request.expiresAt.toISOString(),
        };
        logger.info(
          `Step "${def.id}" (${def.type}) waits for approval (request ${gate.request.id}, expires ${gate.request.expiresAt.toISOString()})`,
        );
        // Subscribe again even after a wake: the event only wakes the step, and a
        // woken pointer is subscribed only once it is marked unpublished.
        if (pointer) {
          pointer.eventPublished = false;
          pointer.eventData = undefined;
        }
        stampLastActivity(context.workflow);
        return ExecutionResult.waitForEvent(STEP_APPROVAL_EVENT, gate.request.id, new Date());
      }
      delete (data as any).__approval;
      approverContext = gate.approverContext;
      logger.info(
        `Step "${def.id}" (${def.type}) runs under approval ${gate.request.id}, as its approver`,
        { approverId: gate.request.answer?.by, scope: gate.request.answer?.scope },
      );
      // The wake that brought the step here was the approval's, not the step's own:
      // the step starts fresh, as if it had never waited.
      if (pointer && (pointer.eventName === STEP_APPROVAL_EVENT || pointer.eventName === STEP_APPROVAL_QUEUE_EVENT)) {
        pointer.eventPublished = false;
        pointer.eventData = undefined;
        pointer.eventName = undefined;
        pointer.eventKey = undefined;
      }
    }

    // An identity that cannot be resolved fails the step (and, unless the lookup
    // itself failed, terminates the run). It never falls back to the system context.
    // For an approved step this is still the run's own identity: secrets resolve
    // under it, never under the approver's (rule D10 holds for the approver too).
    let reactoryContext: Awaited<ReturnType<typeof createWorkflowContext>>;
    try {
      reactoryContext = await createWorkflowContext(data.__identity);
    } catch (err) {
      stampLastActivity(context.workflow);
      const failure = failStepForIdentity({ instance: context.workflow, data, step: def, error: err, logger });
      // A refused identity terminated the run: it is not retried.
      if (keepTerminatedByStep(context.workflow, (context as any).pointer)) throw failure;
      // The lookup itself failed. The step has not run, and the attempt is retried
      // under the step's retry policy like any other failed attempt; when the budget
      // is spent the final failure dead-letters the run. continueOnError does not
      // apply: a step never runs, or is skipped, without its identity.
      return this.handleFailure(context, def, failure.message, logger, `[${def.id}] `);
    }
    const registry = getYamlStepRegistry();
    // Whether this is a shared run, and whose authority bounds it: the run's
    // record, and the owner bound into this step when the definition is user-owned.
    const runAuthority = effectiveRunAuthority(data, this.definitionOwner, data.__identity?.userId);

    // Secret values the step resolves are redacted from everything it logs,
    // returns or leaves in TData. The step writes through `stepLogger`.
    const redactor = new SecretRedactor();
    const stepLogger = redactingLogger(logger, redactor);

    // Marker so the catch-all below doesn't double-log a failure already logged
    // and rethrown by the !result.success branch.
    const thrownPrefix = `[${def.id}] `;

    try {
      // Secrets first. A reference the run cannot satisfy fails the step before
      // it is created, through the same handling as a failed result below.
      const resolution = await resolveStepSecrets({
        step: def,
        inputs: data.inputs,
        identity: data.__identity,
        reactoryContext,
        authority: runAuthority,
        registry,
        purpose: {
          workflowId: data.__workflow?.id,
          instanceId: (context as any).workflow?.id || data.__workflow?.instanceId,
          scheduleId: (data as any).__origin?.scheduleId,
        },
      });

      let result: StepExecutionResult;
      if ('message' in resolution) {
        result = { success: false, error: resolution.message, outputs: {}, metadata: { secretReference: 'refused' } };
      } else {
        resolution.values.forEach((value, name) => redactor.add(name, value));
        const params: StepCreationParams = {
          id: def.id,
          type: def.type,
          config: resolveStepConfig(def),
          inputs: def.inputs,
        };

        const step = registry.createStep(params);

        // The step's own context: the approver's for an approved execution
        // (WP-37), the run's otherwise. Only this execution gets it.
        const stepReactoryContext = approverContext ?? reactoryContext;
        const stepCtx: any = {
          inputs: data.inputs,
          // legacy field name still read by BaseYamlStep.resolveTemplate
          workflowInputs: data.inputs,
          variables: data.variables, // by reference → variable mutations persist into TData
          env: data.env,
          stepResults: data.stepResults,
          logger: stepLogger,
          // The ENGINE instance id wins over the one carried in TData: workflow data is
          // built before host.startWorkflow() returns, so __workflow.instanceId is an
          // empty placeholder. Steps that correlate external work back to this instance
          // (a Temporal completion watch, a user task) need the real id, and the engine
          // instance is the only place it exists at run time.
          //
          // tenantId likewise: the engine matches event subscriptions strictly by
          // tenant, so anything that will later publish an event to wake this step must
          // know which tenant the instance actually runs under — not the tenant of
          // whatever context happens to be executing the step.
          workflow: {
            ...(data.__workflow || { id: '', nameSpace: '', name: '', version: '' }),
            instanceId: (context as any).workflow?.id || data.__workflow?.instanceId || '',
            tenantId: (context as any).workflow?.tenantId,
          },
          reactoryContext: stepReactoryContext,
          utils: stepReactoryContext?.utils,
          // Restricted runs resolve ${env.X} from the instance env only.
          trustTier: this.tier,
          // Durable control channel. `eventPublished`/`eventData` are set by the
          // engine when a waitForEvent suspension is satisfied (the SAME step body
          // re-runs); `persistenceData` carries state across a sleep directive.
          control: {
            supportsSuspend: true,
            eventPublished: !!pointer?.eventPublished,
            eventData: pointer?.eventData,
            persistenceData: (context as any).persistenceData,
          },
        };

        // The run's authority, for invoke_workflow and service_invoke. Frozen, and
        // not enumerable, so a step that copies its context copies none of it.
        Object.defineProperty(stepCtx, 'runAuthority', {
          value: runAuthority,
          enumerable: false,
          writable: false,
          configurable: false,
        });

        // The resolved secrets, for BaseYamlStep's template resolution. Not
        // enumerable, and StepSecretValues serialises to {}, so the values cannot
        // reach TData even if a step copies its context.
        if (resolution.values.size > 0) {
          Object.defineProperty(stepCtx, 'secrets', {
            value: new StepSecretValues(resolution.values, redactor),
            enumerable: false,
            writable: false,
            configurable: false,
          });
        }

        const timeoutMs = typeof def.timeout === 'number' && def.timeout > 0 ? def.timeout : 0;
        const execution = step.execute(stepCtx);
        result = timeoutMs > 0 ? await withTimeout(execution, timeoutMs, def.id) : await execution;
      }
      result = redactResult(result, redactor);

      // Record outputs into the workflow data — sanitized to JSON-serializable
      // form so a step returning non-serializable data can never break the
      // durable instance persistence (which would loop the step forever).
      const safeOutputs = toSerializable(result.outputs || {});
      data.stepResults[def.id] = {
        success: result.success,
        outputs: safeOutputs,
        metadata: toSerializable(result.metadata || {}),
      };
      data.outputs[def.id] = safeOutputs;

      // Durable control directives — evaluated AFTER outputs are recorded into TData
      // (above), so a step that suspends can read its own outputs back on resume via
      // context.stepResults[<stepId>].outputs. Only honoured on a successful result;
      // failure handling below always wins.
      const control = (result as StepExecutionResult).control;
      if (result.success && control) {
        const alreadyResumed = !!(context as any).pointer?.eventPublished;
        if (control.waitForEvent && !alreadyResumed) {
          const { eventName, eventKey } = control.waitForEvent;
          if (!eventName) {
            throw new Error(`${thrownPrefix}waitForEvent directive requires an eventName`);
          }
          stepLogger.info(
            `Step "${def.id}" (${def.type}) suspending until event "${eventName}" (key: ${eventKey ?? ''})`,
          );
          // effectiveDate is ALWAYS now: the engine matches a subscription only when
          // subscribeAsOf <= event.eventTime, so a future effectiveDate would make
          // the subscription ignore events published before it — delaying eligibility
          // rather than timing the wait out, and DISCARDING the signal (the queue
          // worker marks an unmatched event processed). Timeouts must be delivered
          // as events; that rule is ENFORCED for wait_event, where a declared
          // `timeout` fails validation (validators/WaitEventTimeoutContract.ts),
          // and followed here by never deriving the date from a timeout.
          return ExecutionResult.waitForEvent(eventName, eventKey ?? '', new Date());
        }
        if (control.sleep) {
          const until = resolveSleepUntil(control.sleep);
          stepLogger.debug(
            `Step "${def.id}" (${def.type}) sleeping until ${until.toISOString()}`,
          );
          // Carry the retry counter across a poll-style sleep: the engine replaces
          // persistenceData on every result, and a step that fails between two
          // sleeps must keep counting toward the same attempt budget.
          const retryState = ((context as any).persistenceData || {}).__retry;
          return ExecutionResult.sleep(until, {
            ...(control.persist || {}),
            __stepId: def.id,
            ...(retryState ? { __retry: retryState } : {}),
          });
        }
      }

      if (!result.success) {
        const message = result.error || 'Step execution failed';
        data.__errors = data.__errors || [];
        data.__errors.push({ stepId: def.id, message });

        // continueOnError: record + log a warning and proceed; otherwise hand the
        // failure to handleFailure, which either sleeps and retries under the step's
        // retry policy or throws the final failure for the engine to act on.
        if (def.continueOnError === true) {
          stepLogger.warn(`Step "${def.id}" (${def.type}) failed (continueOnError): ${message}`);
          return ExecutionResult.next();
        }
        return await this.handleFailure(context, def, message, stepLogger, thrownPrefix);
      }

      return ExecutionResult.next();
    } catch (err) {
      // Catch-all for setup/timeout/unexpected exceptions, which are retried under
      // the same policy as a failed result. The final failure thrown by handleFailure
      // carries the marker prefix, so it passes straight through.
      //
      // The message is redacted before anything else uses it, and what is rethrown
      // is redacted too: the engine records and logs what is thrown, never a value.
      const msg = redactor.redactString(err instanceof Error ? err.message : String(err));
      if (msg.startsWith(thrownPrefix)) throw redactor.redactError(err);

      data.__errors = data.__errors || [];
      data.__errors.push({ stepId: def.id, message: msg });
      if (def.continueOnError === true) {
        // Same contract as a failed result: record, warn, carry on.
        stepLogger.warn(`Step "${def.id}" (${def.type}) error (continueOnError): ${msg}`);
        return ExecutionResult.next();
      }
      return this.handleFailure(context, def, msg, stepLogger, thrownPrefix);
    } finally {
      // Anything the step wrote into TData by reference (variables, its own
      // keys) loses every resolved value before the engine persists it.
      redactor.redactInPlace(data);
      // Step boundary: the engine made progress (success, failure or suspend).
      // Stamped here as well as at entry so a long step is visible as "started at
      // T, finished at T+n" rather than only "started".
      stampLastActivity(context.workflow);
    }
  }
}

/**
 * YamlFlowBuilder — translates a declarative YamlWorkflowDefinition into a
 * workflow-es WorkflowBase class so YAML workflows execute through the durable
 * engine (control flow, persistence, replay, scheduling) exactly like code
 * workflows.
 *
 * Each ordinary YAML step becomes a `YamlStepBody` leaf (which delegates to the
 * existing IYamlStep registry). Structural step types are interpreted into the
 * engine's fluent control-flow combinators:
 *
 *   condition   → .if(cond).do(then) [+ .if(!cond).do(else)]
 *   for_each    → .foreach(items).do(body)        (item exposed as a variable)
 *   while       → .while(cond).do(body)
 *   parallel    → .parallel().do(branch)...join()
 *   saga        → .saga(body).compensateWithSequence(compensate)
 *   wait_event  → WaitForEventStepBody (eventName, eventKey, effectiveDate = now;
 *                 `timeout` is REJECTED, never translated into a deadline)
 *   join        → no-op (parallel already synchronises)
 *
 * Per-step `retryPolicy` (falling back to the workflow's `metadata.retryPolicy`)
 * is executed by YamlStepBody (see execution/RetryPolicy.ts): it sleeps and re-runs
 * the step with backoff, then throws the final failure. The engine's own retry
 * budget is 0 for YAML workflows, so that final failure dead-letters the instance at
 * once instead of being retried again by the engine default (3 retries 60 s apart).
 * `timeout` is enforced inside YamlStepBody — for EVERY step type except
 * `wait_event`, which REJECTS `timeout` outright (see
 * validators/WaitEventTimeoutContract.ts and `buildYamlWorkflowClass` below):
 * a wait_event must be expired by an event, never by a clock, so a declared
 * timeout fails the definition instead of being silently misinterpreted.
 *
 * Trust tier: `buildYamlWorkflowClass(def, tier)` takes `trusted` (the default)
 * or `restricted`. The tier is bound into every leaf's input closure here, at
 * build time, so the run-time check in YamlStepBody reads what was built and
 * never anything in instance data. In a restricted build, a structural step
 * whose type is not registered as safe (`wait_event`) is attached as an
 * ordinary leaf instead of being interpreted, so its expressions and child
 * steps are never evaluated and the leaf is refused when it is reached.
 * `condition`, `for_each` and `while` are interpreted in both tiers, but a
 * restricted build evaluates their expressions with the safe evaluator
 * (expressions/SafeExpression.ts), never with `new Function`, and bounds both
 * loops (execution/ExpressionGuard.ts). A refused expression or a loop past its
 * ceiling terminates the run with a recorded reason.
 *
 * Expression scope (conditions, foreach items, event keys) — all evaluated
 * against the workflow data (TData):
 *   input / inputs  → workflow inputs
 *   variables       → workflow variables
 *   env             → environment snapshot
 *   steps           → { <stepId>: <outputs> }
 *   stepResults     → { <stepId>: { success, outputs, metadata } }
 *   workflow        → workflow metadata
 */

import { createHash } from 'crypto';
import { WorkflowBase, WorkflowBuilder } from '@reactorynet/workflow-es';
import { RetryPolicyInput } from './execution/RetryPolicy';
import { YamlStepBody, NoOpStepBody, FinalizeStepBody, WaitForEventStepBody, NamedMarkerStepBody, YamlWorkflowData } from './execution/YamlStepBody';
import { getYamlStepRegistry } from './execution/YamlFlowRuntime';
import { WorkflowTrustTier, normaliseWorkflowTier } from './types/StepTrust';
import {
  CompiledSafeExpression,
  SafeExpressionError,
  SafeExpressionScope,
  compileSafeExpression,
  evaluateSafeExpression,
} from './expressions/SafeExpression';
import {
  assertForEachWithinLimit,
  countWhileIteration,
  failRunForExpression,
  restrictedWhileCeiling,
} from './execution/ExpressionGuard';
import { makeLogger } from './execution/YamlStepBody';
import { keepTerminatedByStep } from './execution/TerminatedByStep';
import type { IDefinitionOwner } from './execution/RunAuthority';
import {
  assertNoWaitEventTimeouts,
  findWaitEventTimeoutViolations,
  waitEventTimeoutMessage,
} from './validators/WaitEventTimeoutContract';

type AnyChain = any;
type AnyStep = any;

interface ScopeOpts {
  itemVariable?: string;
  indexVariable?: string;
  /** Trust tier of the definition being built; inherited by every nested scope. */
  tier: WorkflowTrustTier;
  /** Owner of a user-owned definition; inherited by every nested scope. */
  owner?: IDefinitionOwner | null;
  /** Workflow-level `metadata.retryPolicy`; steps inherit it field by field. */
  workflowRetryPolicy?: RetryPolicyInput;
}

/** Step types the builder interprets structurally rather than executing as leaves. */
const STRUCTURAL_TYPES = new Set([
  'condition',
  'for_each',
  'while',
  'parallel',
  'join',
  'saga',
  'wait_event',
]);

/** Canonical engine workflow id for a YAML definition. */
export function engineWorkflowId(def: { nameSpace: string; name: string; version: string }): string {
  return `${def.nameSpace}.${def.name}@${def.version}`;
}

/**
 * Recursively key-sorted JSON, so two structurally identical definitions serialise
 * identically regardless of the key order js-yaml happened to produce.
 */
function canonicalJson(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * M10 — content digest of a YAML workflow definition, fed to the engine as
 * `WorkflowBase.fingerprintSeed`.
 *
 * The engine's structural fingerprint hashes graph SHAPE only; a YAML leaf step's
 * configuration lives inside an input closure (`attachLeaf` binds `s.def = step`) and is
 * invisible to it. Without this seed, editing a step's URL or template in the designer
 * and saving over the same version would leave in-flight instances unprotected.
 *
 * Digests `steps` and `inputs` — the parts that determine what the workflow DOES. Not
 * the raw file text: hashing the text would make a comment or re-indent invalidate every
 * running instance, and a false positive here dead-letters live work. Metadata that
 * cannot change behaviour (description, author, tags) is excluded for the same reason.
 */
export function yamlDefinitionFingerprintSeed(def: {
  steps?: AnyStep[];
  inputs?: Record<string, any>;
}): string {
  const canonical = canonicalJson({ steps: def.steps || [], inputs: def.inputs || {} });
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32);
}

/**
 * Fill in a YAML workflow's declared `inputs.<key>.default` values for any key
 * the caller's start payload didn't supply (or supplied as undefined).
 * Caller-provided values always win. Without this, a workflow started with no
 * (or a partial) input payload never sees the defaults declared in its own
 * `inputs:` schema.
 */
export function applyYamlInputDefaults(
  definitionInputs: Record<string, { default?: any }> | undefined,
  input: any,
): Record<string, any> {
  const provided = input && typeof input === 'object' ? input : {};
  const schema = definitionInputs || {};
  const withDefaults: Record<string, any> = { ...provided };
  for (const [key, param] of Object.entries(schema)) {
    if (withDefaults[key] === undefined && param && param.default !== undefined) {
      withDefaults[key] = param.default;
    }
  }
  return withDefaults;
}

// ── Expression evaluation ────────────────────────────────────────────────────

function stepsAccessor(data: YamlWorkflowData): Record<string, any> {
  const out: Record<string, any> = {};
  const results = data.stepResults || {};
  for (const id of Object.keys(results)) {
    out[id] = results[id]?.outputs ?? {};
  }
  return out;
}

/**
 * Evaluate a workflow-author expression against the workflow data and return its
 * value. `${...}` wrappers are stripped. Errors resolve to undefined.
 *
 * NOTE: like the existing ConditionStep/WhileStep, this uses `new Function`, so
 * expressions are workflow-author-trusted (same risk surface as today).
 */
function evalExpression(expr: any, data: YamlWorkflowData): any {
  if (expr == null) return undefined;
  if (typeof expr !== 'string') return expr;
  let e = expr.trim();
  const tpl = e.match(/^\$\{([\s\S]+)\}$/);
  if (tpl) e = tpl[1].trim();
  if (e.length === 0) return undefined;
  try {
    // eslint-disable-next-line no-new-func
    const fn = new Function(
      'input',
      'inputs',
      'variables',
      'env',
      'steps',
      'stepResults',
      'workflow',
      `"use strict"; try { return (${e}); } catch (e) { return undefined; }`,
    );
    return fn(
      data.inputs,
      data.inputs,
      data.variables,
      data.env,
      stepsAccessor(data),
      data.stepResults,
      data.__workflow,
    );
  } catch {
    return undefined;
  }
}

function evalBoolean(expr: any, data: YamlWorkflowData): boolean {
  return Boolean(evalExpression(expr, data));
}

/**
 * Bindings for an expression in a restricted definition: the same names
 * `evalExpression` binds, to the same values. `step` is not bound here, as it
 * is not bound there.
 */
export function builderExpressionScope(data: YamlWorkflowData): SafeExpressionScope {
  return {
    input: data.inputs,
    inputs: data.inputs,
    variables: data.variables,
    env: data.env,
    steps: stepsAccessor(data),
    stepResults: data.stepResults,
    workflow: data.__workflow,
  };
}

/**
 * A restricted definition's expression, compiled once at build time. Returns
 * the evaluator for the expression's value: non-strings evaluate to themselves
 * and blank text to undefined, as in `evalExpression`. A refused expression
 * still builds; its evaluator throws the refusal when the step is reached, so
 * the run fails closed there.
 */
function restrictedExpression(expr: any): (data: YamlWorkflowData) => any {
  if (expr == null) return () => undefined;
  if (typeof expr !== 'string') return () => expr;
  if (expr.trim().length === 0) return () => undefined;
  let compiled: CompiledSafeExpression | SafeExpressionError;
  try {
    compiled = compileSafeExpression(expr);
  } catch (err) {
    if (!(err instanceof SafeExpressionError)) throw err;
    compiled = err;
  }
  return (data: YamlWorkflowData) => {
    if (compiled instanceof SafeExpressionError) {
      throw new SafeExpressionError(compiled.reason, compiled.detail);
    }
    return evaluateSafeExpression(compiled, builderExpressionScope(data));
  };
}

/**
 * Evaluate a workflow-author expression the way a definition of the given tier
 * does: `new Function` when trusted, the safe evaluator when restricted. Used
 * by tests that compare the two.
 */
export function evaluateYamlExpression(expr: any, data: YamlWorkflowData, tier: WorkflowTrustTier = 'trusted'): any {
  return normaliseWorkflowTier(tier) === 'restricted' ? restrictedExpression(expr)(data) : evalExpression(expr, data);
}

/** Placeholder for a fluent combinator whose value a restricted input sets instead. */
const SET_BY_RESTRICTED_INPUT = (): any => undefined;

/**
 * Add the input that does a restricted structural step's work. It runs after
 * the combinator's own (placeholder) input, with the engine context, and only
 * when the container starts or re-checks (no persistence data); otherwise the
 * container ignores the value anyway. A refusal or a passed loop ceiling
 * terminates the run; see execution/ExpressionGuard.ts.
 */
function restrictedInput(
  stepBuilder: AnyChain,
  step: AnyStep,
  assign: (body: any, data: YamlWorkflowData, context: any) => void,
): AnyChain {
  stepBuilder.step.inputs.push((body: any, data: YamlWorkflowData, context: any) => {
    if (context?.persistenceData) return;
    try {
      assign(body, data, context);
    } catch (err) {
      let logger: { error: (message: string, meta?: any) => void } | null = null;
      try {
        logger = makeLogger(context, data);
      } catch {
        logger = null;
      }
      const failure = failRunForExpression({ step, error: err, instance: context?.workflow, data, logger });
      // A refusal terminated the run; the engine must not dead-letter the throw.
      // Any other error left the run alone and fails the step as before.
      keepTerminatedByStep(context?.workflow, context?.pointer);
      throw failure;
    }
  });
  return stepBuilder;
}

/** Resolve an expression to an array (for foreach). Non-arrays yield []. */
function resolveArray(expr: any, data: YamlWorkflowData): any[] {
  if (Array.isArray(expr)) return expr;
  const value = evalExpression(expr, data);
  return Array.isArray(value) ? value : [];
}

// ── Ordering ─────────────────────────────────────────────────────────────────

/**
 * Topologically order steps within a scope by `dependsOn`, preserving authored
 * order for independent steps. Dependencies that fall outside the scope (e.g. a
 * nested step depending on an outer step) are ignored for ordering.
 */
function topoSort(steps: AnyStep[]): AnyStep[] {
  const list = Array.isArray(steps) ? steps : [];
  const byId = new Map<string, AnyStep>(list.map((s) => [s.id, s]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: AnyStep[] = [];

  const visit = (step: AnyStep): void => {
    if (visited.has(step.id) || visiting.has(step.id)) return;
    visiting.add(step.id);
    const deps = step.dependsOn
      ? Array.isArray(step.dependsOn)
        ? step.dependsOn
        : [step.dependsOn]
      : [];
    for (const dep of deps) {
      const depStep = byId.get(dep);
      if (depStep) visit(depStep);
    }
    visiting.delete(step.id);
    visited.add(step.id);
    ordered.push(step);
  };

  for (const step of list) visit(step);
  return ordered;
}

// ── Config + attachment ──────────────────────────────────────────────────────

/** Effective config for a step: prefer `config`, fall back to parsed `inputs`. */
function stepConfig(step: AnyStep): Record<string, any> {
  if (step.config && typeof step.config === 'object' && Object.keys(step.config).length > 0) {
    return step.config;
  }
  if (step.inputs && typeof step.inputs === 'object') {
    return step.inputs;
  }
  if (step.inputs && typeof step.inputs === 'string') {
    try {
      return JSON.parse(step.inputs);
    } catch {
      return {};
    }
  }
  return {};
}

/** Attach an ordinary (registry-backed) step as a YamlStepBody leaf. */
function attachLeaf(chain: AnyChain, step: AnyStep, opts: ScopeOpts): AnyChain {
  let sb = chain.then(YamlStepBody, (b: AnyChain) => {
    b.input((s: YamlStepBody) => {
      s.def = step;
      // Bound at build time; YamlStepBody refuses privileged steps when restricted.
      s.tier = opts.tier;
      // Bound at build time too: a run of a user-owned definition by anyone but
      // its owner is a shared run, whatever the instance data says.
      if (opts.owner) s.definitionOwner = opts.owner;
      if (opts.itemVariable) s.itemVariable = opts.itemVariable;
      if (opts.indexVariable) s.indexVariable = opts.indexVariable;
      if (opts.workflowRetryPolicy) s.workflowRetryPolicy = opts.workflowRetryPolicy;
    });
  });
  // Retries are run by YamlStepBody (see execution/RetryPolicy.ts). No per-step
  // onError() here: setting one would stop a failing leaf inside a saga from
  // triggering its compensation.
  return sb;
}

/**
 * Prepend a named marker step so a structural combinator's container node is
 * identifiable (the native combinator bodies don't set pointer.stepName). The
 * combinator then attaches to the returned chain.
 */
function markNamed(chain: AnyChain, step: AnyStep): AnyChain {
  return chain.then(NamedMarkerStepBody, (b: AnyChain) => {
    b.input((s: NamedMarkerStepBody) => { s.stepName = step.name || step.id; });
  });
}

/** Attach a single step (leaf or structural) to the chain; returns the new chain. */
function attach(chain: AnyChain, step: AnyStep, opts: ScopeOpts): AnyChain {
  const type = step.type;

  if (!STRUCTURAL_TYPES.has(type)) {
    return attachLeaf(chain, step, opts);
  }

  // A restricted definition never gets a privileged structural step interpreted:
  // attached as a leaf, it is refused by YamlStepBody before anything in it runs.
  if (opts.tier === 'restricted' && getYamlStepRegistry().getStepTrust(type) !== 'safe') {
    return attachLeaf(chain, step, opts);
  }
  const restricted = opts.tier === 'restricted';

  const config = stepConfig(step);
  // Stamp the container node's entry pointer with the YAML step id so the
  // inspectors / visual designer can map the structural step to its node.
  // wait_event is excluded: its WaitForEventStepBody already stamps the name.
  if (type !== 'wait_event') {
    chain = markNamed(chain, step);
  }

  switch (type) {
    case 'join':
      // Parallel already synchronises; a standalone join is a structural no-op.
      // The named marker above provides the passthrough (and a mapped name).
      return chain;

    case 'condition': {
      const cond = config.condition;
      const thenSteps = config.thenSteps || [];
      const elseSteps = config.elseSteps || [];
      if (restricted) {
        const value = restrictedExpression(cond);
        const thenIf = restrictedInput(chain.if(SET_BY_RESTRICTED_INPUT), step, (body, data) => {
          body.condition = Boolean(value(data));
        });
        let rc = thenIf.do((then: WorkflowBuilder<YamlWorkflowData>) => walk(thenSteps, then, opts));
        if (elseSteps.length > 0) {
          const elseIf = restrictedInput(rc.if(SET_BY_RESTRICTED_INPUT), step, (body, data) => {
            body.condition = !value(data);
          });
          rc = elseIf.do((then: WorkflowBuilder<YamlWorkflowData>) => walk(elseSteps, then, opts));
        }
        return rc;
      }
      let c = chain
        .if((data: YamlWorkflowData) => evalBoolean(cond, data))
        .do((then: WorkflowBuilder<YamlWorkflowData>) => walk(thenSteps, then, opts));
      if (elseSteps.length > 0) {
        c = c
          .if((data: YamlWorkflowData) => !evalBoolean(cond, data))
          .do((then: WorkflowBuilder<YamlWorkflowData>) => walk(elseSteps, then, opts));
      }
      return c;
    }

    case 'for_each': {
      const itemsExpr = config.items;
      const childOpts: ScopeOpts = {
        ...opts,
        itemVariable: config.itemVariable || 'item',
        indexVariable: config.indexVariable,
        tier: opts.tier,
        ...(opts.owner ? { owner: opts.owner } : {}),
      };
      const body = config.steps || [];
      if (restricted) {
        const value = restrictedExpression(itemsExpr);
        const label = `for_each "${step.id}"`;
        const loop = restrictedInput(chain.foreach(SET_BY_RESTRICTED_INPUT), step, (b, data) => {
          const resolved = Array.isArray(itemsExpr) ? itemsExpr : value(data);
          const items = Array.isArray(resolved) ? resolved : [];
          assertForEachWithinLimit(items, label);
          b.collection = items;
        });
        return loop.do((then: WorkflowBuilder<YamlWorkflowData>) => walk(body, then, childOpts));
      }
      return chain
        .foreach((data: YamlWorkflowData) => resolveArray(itemsExpr, data))
        .do((then: WorkflowBuilder<YamlWorkflowData>) => walk(body, then, childOpts));
    }

    case 'while': {
      const cond = config.condition;
      const body = config.steps || [];
      if (restricted) {
        const value = restrictedExpression(cond);
        const label = `while "${step.id}"`;
        const loop = restrictedInput(chain.while(SET_BY_RESTRICTED_INPUT), step, (b, data, context) => {
          const continuing = Boolean(value(data));
          // One counter per loop pointer, so a loop nested in another starts from zero each time.
          const loopKey = String(context?.pointer?.id ?? step.id);
          countWhileIteration(data, loopKey, continuing, restrictedWhileCeiling(config.maxIterations), label);
          b.condition = continuing;
        });
        return loop.do((then: WorkflowBuilder<YamlWorkflowData>) => walk(body, then, opts));
      }
      return chain
        .while((data: YamlWorkflowData) => evalBoolean(cond, data))
        .do((then: WorkflowBuilder<YamlWorkflowData>) => walk(body, then, opts));
    }

    case 'parallel': {
      const branches = config.branches || [];
      let p = chain.parallel();
      for (const branch of branches) {
        p = p.do((b: WorkflowBuilder<YamlWorkflowData>) => walk(branch.steps || [], b, opts));
      }
      return p.join();
    }

    case 'saga': {
      const body = config.steps || [];
      const compensate = config.compensate || config.compensateSteps || [];
      let sb = chain.saga((s: WorkflowBuilder<YamlWorkflowData>) => walk(body, s, opts));
      if (Array.isArray(compensate) && compensate.length > 0) {
        sb = sb.compensateWithSequence((c: WorkflowBuilder<YamlWorkflowData>) => walk(compensate, c, opts));
      }
      return sb;
    }

    case 'wait_event': {
      const eventName = config.eventName || config.event || step.id;
      const eventKeyExpr = config.eventKey;
      const outputVariable = config.outputVariable;

      // Defence in depth: buildYamlWorkflowClass() already rejects a wait_event
      // timeout for the WHOLE definition (including nested scopes) before this
      // walk runs, which is the path that fails at definition load. This guard
      // covers a direct `walk()`/registry use of this branch, so no code path can
      // ever construct a future event watermark again.
      const violations = findWaitEventTimeoutViolations([step]);
      if (violations.length > 0) {
        throw new Error(waitEventTimeoutMessage(violations[0]));
      }

      // Use the Reactory WaitForEventStepBody (rather than the native
      // chain.waitFor primitive) so the suspended pointer is stamped with the
      // YAML step id — native WaitFor leaves pointer.stepName unset, which makes
      // the waiting step unidentifiable to the inspectors and visual designer.
      let w = chain.then(WaitForEventStepBody, (b: AnyChain) => {
        b.input((s: WaitForEventStepBody, data: YamlWorkflowData) => {
          s.eventName = String(eventName);
          const key = eventKeyExpr != null ? evalExpression(eventKeyExpr, data) : undefined;
          s.eventKey = key == null ? '' : String(key);
          // effectiveDate is ALWAYS now, never a deadline. The engine matches a
          // subscription only when subscribeAsOf <= event.eventTime (a LOWER BOUND
          // on the event's publish time), so a future effectiveDate would make the
          // subscription ignore every event published before it — discarding the
          // signal rather than timing the wait out, and leaving nothing to wake the
          // instance. Timeouts must be delivered as EVENTS, which is why a
          // wait_event `timeout` is rejected at validation time (see
          // validators/WaitEventTimeoutContract.ts) and why this branch has no
          // timeout handling at all. Same rule as YamlStepBody's waitForEvent
          // directive.
          s.effectiveDate = new Date();
          s.stepName = step.name || step.id;
        });
      });
      if (outputVariable) {
        w = w.output((s: any, data: YamlWorkflowData) => {
          data.variables[outputVariable] = s.eventData;
          data.stepResults[step.id] = { success: true, outputs: { eventData: s.eventData }, metadata: {} };
        });
      }
      return w;
    }

    default:
      return attachLeaf(chain, step, opts);
  }
}

/**
 * Walk a list of steps within a (sub)workflow scope, anchoring with a no-op so
 * control-flow combinators (which attach to a step) always have a predecessor.
 */
function walk(steps: AnyStep[], builder: WorkflowBuilder<YamlWorkflowData>, opts: ScopeOpts): AnyChain {
  let chain: AnyChain = builder.startWith(NoOpStepBody);
  const ordered = topoSort(steps || []);
  for (const step of ordered) {
    if (step.enabled === false) continue;
    chain = attach(chain, step, opts);
  }
  return chain;
}

/**
 * Build a workflow-es WorkflowBase class from a YAML workflow definition.
 * The returned constructor can be registered with the workflow host.
 *
 * `tier` is the definition's trust tier: `trusted` (the default, and what every
 * module and catalog definition gets) or `restricted` (user-authored). A
 * restricted build refuses privileged steps at run time and keeps templates off
 * the server's process.env; see types/StepTrust.ts.
 */
export function buildYamlWorkflowClass(
  def: {
    nameSpace: string;
    name: string;
    version: string;
    steps: AnyStep[];
    metadata?: { retryPolicy?: RetryPolicyInput; [key: string]: any };
  },
  tier?: WorkflowTrustTier,
  owner?: IDefinitionOwner | null,
): { new (): WorkflowBase<YamlWorkflowData> & { trustTier: WorkflowTrustTier } } {
  const id = engineWorkflowId(def);
  const trustTier = normaliseWorkflowTier(tier);
  // M11 — the engine version IS the semantic version. No truncation to a major.
  const version = def.version;
  const steps = def.steps || [];
  // Workflow-level default for every leaf that does not declare its own policy.
  const workflowRetryPolicy = def.metadata?.retryPolicy;

  // REACTORY-302016408 — fail at definition load / registration, before any
  // instance exists, when a wait_event declares a `timeout`. A wait_event cannot
  // expire itself (a timeout only makes the subscription deaf and loses the
  // signal), so the author MUST be told now rather than discovering a wait that
  // never ends. Recurses into nested scopes; the message names the supported
  // alternative (publish a sentinel event at the deadline).
  assertNoWaitEventTimeouts(steps, id);
  // M10 — bind the definition's CONTENT to the engine fingerprint. The engine hashes
  // graph shape; this seed adds the step configuration, which lives in closures the
  // engine cannot see. Together they mean an instance started on this YAML can never
  // resume against an edited copy published under the same version.
  const fingerprintSeed = yamlDefinitionFingerprintSeed(def);
  // A promoted version also carries what a step approval request names (WP-37):
  // the version and its promoted content hash, from this build, never from a run.
  const definitionOwner: IDefinitionOwner | null = owner && owner.ownerId && owner.clientKey
    ? Object.freeze({
      ownerId: String(owner.ownerId),
      clientKey: String(owner.clientKey),
      ...(owner.contentHash
        ? {
          definition: Object.freeze({
            nameSpace: def.nameSpace,
            name: def.name,
            version: def.version,
            contentHash: String(owner.contentHash),
            steps: steps,
          }),
        }
        : {}),
    })
    : null;

  return class GeneratedYamlWorkflow implements WorkflowBase<YamlWorkflowData> {
    public id: string = id;

    public version: string = version;

    public fingerprintSeed: string = fingerprintSeed;

    /** The tier this class was built with. Informational: leaves carry their own copy. */
    public trustTier: WorkflowTrustTier = trustTier;

    public build(builder: WorkflowBuilder<YamlWorkflowData>): void {
      // The engine must not retry on top of YamlStepBody's own retries. With the
      // engine default (Retry, 3 retries, 60 s) every final failure ran 3 more
      // times. Budget 0: the final failure dead-letters immediately.
      (builder as any).maxRetries = 0;
      const chain = walk(steps, builder, {
        tier: trustTier,
        ...(definitionOwner ? { owner: definitionOwner } : {}),
        workflowRetryPolicy,
      });
      // Happy-path finalize: close the instance log manager once the top-level
      // sequence completes. The FAILURE path is handled out-of-graph by the
      // WorkflowRunner's terminal-status sweeper (a top-level saga would have
      // broken wait_event suspend/resume), so closeInstanceManager is idempotent.
      chain.then(FinalizeStepBody);
    }
  };
}

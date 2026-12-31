/**
 * What an approver is shown of a step, and the fingerprint an approval is
 * bound to (WP-37, rule "exactly that runs").
 *
 * The step's configuration (its `inputs` and `config`, merged as the step
 * body merges them) is walked, and every `${…}` reference in it is resolved
 * against the run's data the way the step itself resolves it
 * (`BaseYamlStep.resolveTemplateValue`), with three exceptions that keep
 * values out of the view:
 *
 * - `${secrets.NAME}` stays a reference: `{ "$secretReference": "NAME" }`;
 * - a run input that is, or holds, a `{ "$secret": "NAME" }` marker stays the
 *   marker: the secret is shown by name and place, never by value;
 * - `${env.NAME}` is not resolved: the approver sees the reference, never a
 *   value of the server's environment.
 *
 * Nothing is created or run: the step instance that executes is created only
 * after an approval exists. The run's data holds no secret value (the step
 * body redacts every resolved value before the data is stored), so neither
 * does the view.
 *
 * The fingerprint is a SHA-256 over the version's content hash, the step id
 * and type, and the resolved configuration in canonical form (keys sorted).
 * On resume the step is resolved again; a different fingerprint means the
 * approval is not used.
 */
import crypto from 'crypto';
import { BaseYamlStep } from '../YamlFlow/steps/base/BaseYamlStep';
import type { StepExecutionContext, StepExecutionResult } from '../YamlFlow/steps/interfaces/IYamlStep';

/** The largest configuration shown whole, in characters of JSON. Larger ones are shown cut, and marked. */
export const STEP_APPROVAL_VIEW_LIMIT = 64 * 1024;

/** How deep the configuration is walked. Deeper values are fingerprinted as they are, not resolved. */
const MAX_DEPTH = 32;

/** Resolves references for the preview without revealing secrets or the server environment. */
class ApprovalPreviewResolver extends BaseYamlStep {
  public readonly stepType = 'step_approval_preview';

  constructor() {
    super('step-approval-preview', {});
  }

  protected async executeStep(): Promise<StepExecutionResult> {
    throw new Error('The approval preview never runs');
  }

  protected resolveExpression(expr: string, context: StepExecutionContext): any {
    const trimmed = expr.trim();
    const secret = trimmed.match(/^secrets\.(.+)$/);
    if (secret) return { $secretReference: secret[1] };
    if (/^(?:process\.)?env\./.test(trimmed)) return undefined;
    const input = trimmed.match(/^(?:input|inputs)\.(.+)$/);
    if (input) {
      let current: any = (context as any).workflowInputs;
      for (const key of input[1].split('.')) {
        if (current && typeof current === 'object' && key in current) current = current[key];
        else return undefined;
      }
      // Markers stay markers: the secret by name and place.
      return current;
    }
    return super.resolveExpression(expr, context);
  }

  /** The value with every `${…}` resolved, walking objects and arrays. */
  resolveValue(value: unknown, context: StepExecutionContext, depth = 0, ancestors = new Set<object>()): unknown {
    if (typeof value === 'string') return this.resolveTemplateValue(value, context);
    if (!value || typeof value !== 'object' || value instanceof Date) return value;
    if (depth >= MAX_DEPTH || ancestors.has(value as object)) return value;
    ancestors.add(value as object);
    try {
      if (Array.isArray(value)) return value.map((entry) => this.resolveValue(entry, context, depth + 1, ancestors));
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, this.resolveValue(entry, context, depth + 1, ancestors)]),
      );
    } finally {
      ancestors.delete(value as object);
    }
  }
}

/** The step body's merge of a step's `inputs` and `config` (config wins). */
export function stepConfiguration(def: any): Record<string, unknown> {
  let config: Record<string, unknown> = {};
  if (def?.inputs && typeof def.inputs === 'string') {
    try {
      const parsed = JSON.parse(def.inputs);
      config = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      config = {};
    }
  } else if (def?.inputs && typeof def.inputs === 'object') {
    config = { ...def.inputs };
  }
  if (def?.config && typeof def.config === 'object') config = { ...config, ...def.config };
  return config;
}

/** JSON with object keys sorted at every level; undefined and functions dropped. */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const normalise = (entry: unknown): unknown => {
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') return undefined;
    if (entry === null || typeof entry !== 'object') {
      return typeof entry === 'number' && !Number.isFinite(entry) ? String(entry) : entry;
    }
    if (entry instanceof Date) return entry.toISOString();
    if (seen.has(entry as object)) return '[circular]';
    seen.add(entry as object);
    try {
      if (Array.isArray(entry)) {
        return entry.map((item) => {
          const normalised = normalise(item);
          return normalised === undefined ? null : normalised;
        });
      }
      const out: Record<string, unknown> = {};
      Object.keys(entry as Record<string, unknown>).sort().forEach((key) => {
        const normalised = normalise((entry as Record<string, unknown>)[key]);
        if (normalised !== undefined) out[key] = normalised;
      });
      return out;
    } finally {
      seen.delete(entry as object);
    }
  };
  return JSON.stringify(normalise(value) ?? null);
}

export interface IStepApprovalPreview {
  /** The resolved configuration, as the approver is shown it. */
  configuration: unknown;
  truncated: boolean;
  fingerprint: string;
}

/**
 * The preview of one step against the run's data. Pure: reads `data`, never
 * changes it.
 */
export function previewStepForApproval(args: {
  def: any;
  data: { inputs?: any; variables?: any; stepResults?: any; env?: any } | null | undefined;
  contentHash: string;
  trustTier?: string;
}): IStepApprovalPreview {
  const data = args.data || {};
  const resolver = new ApprovalPreviewResolver();
  const context: any = {
    inputs: data.inputs || {},
    workflowInputs: data.inputs || {},
    variables: data.variables || {},
    stepResults: data.stepResults || {},
    env: {},
    trustTier: args.trustTier,
  };
  const resolved = resolver.resolveValue(stepConfiguration(args.def), context);
  const canonical = canonicalJson(resolved);
  const fingerprint = crypto.createHash('sha256')
    .update(canonicalJson({
      v: 1,
      contentHash: String(args.contentHash || ''),
      stepId: String(args.def?.id ?? ''),
      stepType: String(args.def?.type ?? ''),
    }))
    .update('\n')
    .update(canonical)
    .digest('hex');
  if (canonical.length <= STEP_APPROVAL_VIEW_LIMIT) {
    return { configuration: JSON.parse(canonical), truncated: false, fingerprint };
  }
  return { configuration: `${canonical.slice(0, STEP_APPROVAL_VIEW_LIMIT)}…`, truncated: true, fingerprint };
}

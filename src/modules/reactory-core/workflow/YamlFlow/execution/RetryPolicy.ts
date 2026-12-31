/**
 * RetryPolicy — the single translation from a YAML `retryPolicy` to the
 * workflow-es error behaviour of a step.
 *
 * WHY THIS EXISTS
 *
 * Before this module the builder passed `retryPolicy.maxAttempts` straight to
 * `onError(Retry, interval, maxRetries)`. That was wrong in four ways:
 *
 *   1. Off by one. The engine's `maxRetries` counts RE-tries after the first
 *      attempt (total attempts = maxRetries + 1). `maxAttempts: 1` therefore ran a
 *      step twice, and `maxAttempts: 3` ran it four times.
 *   2. Workflow-level `metadata.retryPolicy` was ignored. Every step without its
 *      own policy fell through to the ENGINE default: Retry, 3 retries, 60 s apart.
 *      A failing step therefore ran 4 times over about 3.5 minutes before the instance
 *      dead-lettered, even in workflows that declare `maxAttempts: 1` at the top.
 *   3. `backoffStrategy` and `maxDelay` were accepted by the schema and never used.
 *      The engine retries at a fixed interval, so the backoff is computed here and
 *      applied by YamlStepBody, which sleeps the pointer for the computed delay.
 *   4. `retryOnErrors` was accepted and never used, so a non-retryable failure (a bad
 *      input, a missing file) was retried exactly like a transient one.
 *
 * THE CONTRACT
 *
 *   maxAttempts      TOTAL attempts, including the first. 1 = no retry. Default 3,
 *                    the schema's documented default (RetryPolicy.maxAttempts). It
 *                    replaces the engine's implicit 4 attempts 60 s apart.
 *   initialDelay     Delay before the first retry, ms. Default 1000.
 *   backoffStrategy  fixed | linear | exponential. Default exponential.
 *                      fixed       → initialDelay
 *                      linear      → initialDelay × n
 *                      exponential → initialDelay × 2^(n-1)
 *                    where n is the retry number (1 for the first retry).
 *   maxDelay         Upper bound for any computed delay, ms. Default 30000.
 *   retryOnErrors    Optional list of substrings or /regex/ patterns. When given, a
 *                    failure whose message matches none of them is NOT retried.
 *                    In a restricted definition a /regex/ entry is tested under the
 *                    bounds of policy/BoundedRegex.ts (pattern length, input length,
 *                    a time limit per test, a budget per evaluation), as a
 *                    `validation` step's patterns are. When a bound is reached the
 *                    filter cannot be evaluated and the failure is final.
 *
 *   Precedence: step.retryPolicy → workflow metadata.retryPolicy → defaults. Fields
 *   merge, so a step may override only `maxAttempts` and keep the workflow backoff.
 *
 * HOW IT IS APPLIED
 *
 *   YamlStepBody owns the whole retry. On a failed attempt it either:
 *     - sleeps its own execution pointer for the computed delay and re-runs. The
 *       attempt count is kept in the pointer's persistence data, so it belongs to
 *       ONE instance and survives a server restart; or
 *     - throws the final failure, with "attempt n of N" and the reason in the
 *       message, when the budget is spent or `retryOnErrors` rules the error out.
 *   The builder sets the engine's own retry budget to 0 for YAML workflows, so that
 *   final throw dead-letters the instance at once and the runner records the
 *   message as the termination reason. The builder sets no per-step error
 *   behaviour, so a leaf inside a `saga` still triggers compensation.
 *
 *   Timing: a retry is resumed by the engine's poll worker, which runs every
 *   pollIntervalMs (10 s by default). The effective delay is therefore at least the
 *   computed delay, rounded up to the next poll.
 */

import { RegexBoundError, type RegexTester } from '../policy/BoundedRegex';

export type BackoffStrategy = 'fixed' | 'linear' | 'exponential';

/** The YAML `retryPolicy` shape (the schema's RetryPolicy definition). */
export interface RetryPolicyInput {
  maxAttempts?: number;
  backoffStrategy?: BackoffStrategy | string;
  initialDelay?: number;
  maxDelay?: number;
  retryOnErrors?: string[];
}

/** A fully-resolved policy. Every field is set. */
export interface ResolvedRetryPolicy {
  maxAttempts: number;
  backoffStrategy: BackoffStrategy;
  initialDelay: number;
  maxDelay: number;
  retryOnErrors: string[];
  /** Where the effective maxAttempts came from, for log messages. */
  source: 'step' | 'workflow' | 'default';
}

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_INITIAL_DELAY_MS = 1000;
export const DEFAULT_MAX_DELAY_MS = 30000;
export const DEFAULT_BACKOFF: BackoffStrategy = 'exponential';
/** The schema caps maxAttempts at 10; a hand-built definition is clamped to the same. */
export const MAX_ATTEMPTS_CEILING = 10;
/** Floor for any delay. The poll worker cannot resume sooner than its own interval anyway. */
export const MIN_DELAY_MS = 100;

const STRATEGIES: ReadonlySet<string> = new Set(['fixed', 'linear', 'exponential']);

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function asPolicy(value: unknown): RetryPolicyInput | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return typeof value === 'object' ? (value as RetryPolicyInput) : undefined;
}

/** The `retryOnErrors` entries a policy value names, as `resolveRetryPolicy` reads them. */
export function retryOnErrorsOf(value: unknown): string[] {
  const policy = asPolicy(value);
  const entries = Array.isArray(policy?.retryOnErrors) ? policy!.retryOnErrors : [];
  return entries.filter((p) => typeof p === 'string' && p.trim() !== '');
}

/**
 * Merge the step policy over the workflow policy over the defaults.
 * Never throws: an unusable value falls back to the next level.
 */
export function resolveRetryPolicy(stepPolicy?: unknown, workflowPolicy?: unknown): ResolvedRetryPolicy {
  const step = asPolicy(stepPolicy) || {};
  const wf = asPolicy(workflowPolicy) || {};

  const stepAttempts = finiteNumber(step.maxAttempts);
  const wfAttempts = finiteNumber(wf.maxAttempts);
  const rawAttempts = stepAttempts ?? wfAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const source: ResolvedRetryPolicy['source'] =
    stepAttempts !== undefined ? 'step' : wfAttempts !== undefined ? 'workflow' : 'default';
  // maxAttempts: 0 is treated as 1. A step always runs at least once.
  const maxAttempts = Math.min(MAX_ATTEMPTS_CEILING, Math.max(1, Math.floor(rawAttempts)));

  const strategyRaw = String(step.backoffStrategy ?? wf.backoffStrategy ?? DEFAULT_BACKOFF).toLowerCase();
  const backoffStrategy = (STRATEGIES.has(strategyRaw) ? strategyRaw : DEFAULT_BACKOFF) as BackoffStrategy;

  const initialDelay = Math.max(
    MIN_DELAY_MS,
    finiteNumber(step.initialDelay) ?? finiteNumber(wf.initialDelay) ?? DEFAULT_INITIAL_DELAY_MS,
  );
  const maxDelay = Math.max(
    initialDelay,
    finiteNumber(step.maxDelay) ?? finiteNumber(wf.maxDelay) ?? Math.max(DEFAULT_MAX_DELAY_MS, initialDelay),
  );

  const patterns = Array.isArray(step.retryOnErrors)
    ? step.retryOnErrors
    : Array.isArray(wf.retryOnErrors)
      ? wf.retryOnErrors
      : [];
  const retryOnErrors = patterns.filter((p) => typeof p === 'string' && p.trim() !== '');

  return { maxAttempts, backoffStrategy, initialDelay, maxDelay, retryOnErrors, source };
}

/**
 * Delay before retry number `retryNumber` (1 = the first retry), in ms, capped
 * at maxDelay.
 */
export function computeRetryDelay(policy: ResolvedRetryPolicy, retryNumber: number): number {
  const n = Math.max(1, Math.floor(retryNumber));
  let delay: number;
  switch (policy.backoffStrategy) {
    case 'fixed':
      delay = policy.initialDelay;
      break;
    case 'linear':
      delay = policy.initialDelay * n;
      break;
    case 'exponential':
    default:
      // 2^30 is far past any sane maxDelay; bounding the exponent avoids Infinity.
      delay = policy.initialDelay * Math.pow(2, Math.min(n - 1, 30));
      break;
  }
  return Math.max(MIN_DELAY_MS, Math.min(policy.maxDelay, Math.round(delay)));
}

/**
 * A `retryOnErrors` entry written as `/source/flags`, split into its parts.
 * Null for a plain-text entry.
 */
export function parseRetryPattern(entry: string): { source: string; flags: string } | null {
  const re = String(entry).match(/^\/(.+)\/([a-z]*)$/);
  return re ? { source: re[1], flags: re[2] } : null;
}

/**
 * Compile one retryOnErrors entry. "/x/i" is a regex; anything else is a
 * case-insensitive substring. An invalid regex is matched literally.
 *
 * With a `tester` (restricted definitions) a regex is tested through it, and a
 * `RegexBoundError` it throws is passed on to the caller.
 */
function matcher(pattern: string, tester?: RegexTester): (message: string) => boolean {
  const needle = pattern.toLowerCase();
  const literal = (m: string) => m.toLowerCase().includes(needle);
  const re = parseRetryPattern(pattern);
  if (re && tester) {
    return (m) => {
      try {
        return tester.test(re.source, m, re.flags);
      } catch (error) {
        if (error instanceof RegexBoundError) throw error;
        // An invalid pattern or flags: matched literally, as below.
        return literal(m);
      }
    };
  }
  if (re) {
    try {
      const compiled = new RegExp(re.source, re.flags);
      return (m) => compiled.test(m);
    } catch {
      /* an invalid regex is matched literally */
    }
  }
  return literal;
}

/**
 * Should a failure with this message be retried under this policy?
 * Only answers the "which errors" question. The attempt budget is checked by
 * `hasAttemptsLeft`.
 *
 * Without `tester`, regex entries run on native RegExp, as trusted definitions
 * always have. With one, they run through it, and a bound it reaches is thrown
 * as `RegexBoundError`; `evaluateRetryFilter` turns that into an answer.
 */
export function isRetryableError(policy: ResolvedRetryPolicy, message: string, tester?: RegexTester): boolean {
  if (policy.retryOnErrors.length === 0) return true;
  const text = String(message || '');
  return policy.retryOnErrors.some((p) => matcher(p, tester)(text));
}

/** The answer of the retry filter for one failure. */
export interface RetryFilterResult {
  retryable: boolean;
  /**
   * Set when the filter could not be evaluated within its limits (restricted
   * definitions only): why, without the failure message. The failure is then
   * not retried.
   */
  unevaluated?: string;
}

/**
 * `isRetryableError` for the step body: never throws. A filter that cannot be
 * evaluated within its limits answers "do not retry", with the reason.
 */
export function evaluateRetryFilter(policy: ResolvedRetryPolicy, message: string, tester?: RegexTester): RetryFilterResult {
  try {
    return { retryable: isRetryableError(policy, message, tester) };
  } catch (error) {
    return {
      retryable: false,
      unevaluated: error instanceof RegexBoundError ? error.message : 'the filter failed',
    };
  }
}

/** `attempt` is 1-based: the attempt that just failed. */
export function hasAttemptsLeft(policy: ResolvedRetryPolicy, attempt: number): boolean {
  return attempt < policy.maxAttempts;
}

/** One-line human summary for logs: "3 attempts, exponential backoff from 2000ms (max 30000ms)". */
export function describeRetryPolicy(policy: ResolvedRetryPolicy): string {
  if (policy.maxAttempts <= 1) return '1 attempt (no retry)';
  const backoff = policy.backoffStrategy === 'fixed'
    ? `${policy.initialDelay}ms apart`
    : `${policy.backoffStrategy} backoff from ${policy.initialDelay}ms (max ${policy.maxDelay}ms)`;
  const filter = policy.retryOnErrors.length > 0 ? `, only for: ${policy.retryOnErrors.join(' | ')}` : '';
  return `${policy.maxAttempts} attempts, ${backoff}${filter}`;
}

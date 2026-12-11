/**
 * Limits that apply to restricted (user-authored) workflow runs only.
 *
 * Each limit has a generous default and can be changed with an environment
 * variable, documented in docs/ENVIRONMENT_CONFIGURATION.md. Values are read on
 * every use, so a test or an operator can change them without a restart of the
 * module. A missing, non-numeric, zero or negative value means the default.
 */

/**
 * Longest a `delay` step may wait in a restricted run: 30 days. A delay that
 * long sleeps in the engine (see steps/core/DelayStep.ts), not in a timer.
 */
export const DEFAULT_RESTRICTED_MAX_DELAY_MS = 30 * 24 * 60 * 60 * 1000;

/** Longest one regular expression test may run in a restricted `validation` step. */
export const DEFAULT_RESTRICTED_REGEX_TIMEOUT_MS = 100;

/** Total regular expression time one restricted `validation` step may spend. */
export const DEFAULT_RESTRICTED_REGEX_STEP_BUDGET_MS = 1000;

/** Longest pattern a restricted `validation` step may compile, in characters. */
export const RESTRICTED_REGEX_MAX_PATTERN_LENGTH = 1000;

/** Longest input a restricted `validation` step may test a pattern against, in characters. */
export const RESTRICTED_REGEX_MAX_INPUT_LENGTH = 100_000;

/** Default and maximum time for one restricted `api_call`, redirects included. */
export const DEFAULT_OUTBOUND_TIMEOUT_MS = 30_000;

/** Largest response body a restricted `api_call` accepts: 5 MiB. */
export const DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/** Redirects a restricted `api_call` follows before it gives up. */
export const OUTBOUND_MAX_REDIRECTS = 5;

/** Retries a restricted `api_call` may ask for, and the longest wait between them. */
export const RESTRICTED_API_MAX_RETRIES = 5;
export const RESTRICTED_API_MAX_RETRY_DELAY_MS = 60_000;

export const ENV_RESTRICTED_MAX_DELAY_MS = 'REACTORY_WORKFLOW_RESTRICTED_MAX_DELAY_MS';
export const ENV_RESTRICTED_REGEX_TIMEOUT_MS = 'REACTORY_WORKFLOW_RESTRICTED_REGEX_TIMEOUT_MS';
export const ENV_OUTBOUND_TIMEOUT_MS = 'REACTORY_WORKFLOW_OUTBOUND_TIMEOUT_MS';
export const ENV_OUTBOUND_MAX_RESPONSE_BYTES = 'REACTORY_WORKFLOW_OUTBOUND_MAX_RESPONSE_BYTES';

function positiveIntegerFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function restrictedMaxDelayMs(): number {
  return positiveIntegerFromEnv(ENV_RESTRICTED_MAX_DELAY_MS, DEFAULT_RESTRICTED_MAX_DELAY_MS);
}

export function restrictedRegexTimeoutMs(): number {
  return positiveIntegerFromEnv(ENV_RESTRICTED_REGEX_TIMEOUT_MS, DEFAULT_RESTRICTED_REGEX_TIMEOUT_MS);
}

/** Ten single-test timeouts, and never less than the default budget. */
export function restrictedRegexStepBudgetMs(): number {
  return Math.max(DEFAULT_RESTRICTED_REGEX_STEP_BUDGET_MS, restrictedRegexTimeoutMs() * 10);
}

export function outboundTimeoutMs(): number {
  return positiveIntegerFromEnv(ENV_OUTBOUND_TIMEOUT_MS, DEFAULT_OUTBOUND_TIMEOUT_MS);
}

export function outboundMaxResponseBytes(): number {
  return positiveIntegerFromEnv(ENV_OUTBOUND_MAX_RESPONSE_BYTES, DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES);
}

/**
 * Where a failed provider sign-in ends, and why it failed.
 *
 * The browser goes back to the tenant's login page with a reason code, which
 * the login form turns into a message. Only these codes travel in the URL,
 * never the provider's own text: anyone can write a link, and the login page
 * must not show words it did not choose.
 */

export const LOGIN_FAILURE_REASONS = ['not_assigned', 'denied', 'expired', 'failed'] as const;

/**
 * - `not_assigned`: the provider knows the person, but they have no access to the application
 * - `denied`: the provider refused, or the person cancelled
 * - `expired`: the sign-in took too long, or its state was already used
 * - `failed`: anything else
 */
export type LoginFailureReason = (typeof LOGIN_FAILURE_REASONS)[number];

/** Callback failures (`completeTenantOAuth`) that a new attempt solves. */
const STATE_ERRORS = ['missing_state', 'state_mismatch', 'invalid_state'];

/** The reason for an error code of ours: a reason, or a `completeTenantOAuth` error. */
export const toLoginFailureReason = (error: unknown): LoginFailureReason => {
  if (LOGIN_FAILURE_REASONS.includes(error as LoginFailureReason)) return error as LoginFailureReason;
  return STATE_ERRORS.includes(error as string) ? 'expired' : 'failed';
};

/**
 * The reason a provider gives in its callback: `error` and `error_description`
 * in the query, or in the body when the provider posts them.
 */
export const providerFailureReason = (req: any): LoginFailureReason => {
  const { error, error_description: description } = providerError(req);
  // Okta: access_denied, "User is not assigned to the client application."
  // Microsoft: AADSTS50105, "... is not assigned to a role for the application"
  if (error && /not assigned/i.test(description)) return 'not_assigned';
  return error === 'access_denied' ? 'denied' : 'failed';
};

/** The provider's own error, for the log. */
export const providerError = (req: any): { error: string; error_description: string } => {
  const source = req?.query?.error ? req.query : req?.body;
  const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 300) : '');
  return { error: text(source?.error), error_description: text(source?.error_description) };
};

/** The tenant's login page, told which provider failed and why. */
export const loginFailureUrl = (siteUrl: string, provider: string, reason: LoginFailureReason): string =>
  `${String(siteUrl || '').replace(/\/+$/, '')}/login?auth_error=${reason}&provider=${encodeURIComponent(provider)}`;

import { loginFailureUrl, providerError, providerFailureReason, toLoginFailureReason } from '../loginFailure';

describe('providerFailureReason', () => {
  it.each([
    ['Okta, no access', { query: { error: 'access_denied', error_description: 'User is not assigned to the client application.' } }, 'not_assigned'],
    ['Microsoft, no access, posted', { query: {}, body: { error: 'interaction_required', error_description: "AADSTS50105: The signed in user is not assigned to a role for the application." } }, 'not_assigned'],
    ['cancelled', { query: { error: 'access_denied' } }, 'denied'],
    ['another provider error', { query: { error: 'login_required', error_description: 'x' } }, 'failed'],
    ['no provider error', { query: { code: 'c' } }, 'failed'],
    ['a description without an error', { query: { error_description: 'not assigned' } }, 'failed'],
    ['repeated parameters', { query: { error: ['access_denied', 'x'] } }, 'failed'],
    ['an empty request', {}, 'failed'],
  ])('%s', (_name, req, reason) => {
    expect(providerFailureReason(req)).toBe(reason);
  });
});

describe('toLoginFailureReason', () => {
  it.each([
    ['not_assigned', 'not_assigned'],
    ['state_mismatch', 'expired'],
    ['missing_state', 'expired'],
    ['invalid_state', 'expired'],
    ['provider_disabled', 'failed'],
    ['<script>', 'failed'],
    [undefined, 'failed'],
    [['not_assigned'], 'failed'],
  ])('%p gives %s', (error, reason) => {
    expect(toLoginFailureReason(error)).toBe(reason);
  });
});

describe('loginFailureUrl', () => {
  it.each(['https://app.example.com', 'https://app.example.com/', 'https://app.example.com//'])('goes to the login page of %s', (siteUrl) => {
    expect(loginFailureUrl(siteUrl, 'okta', 'denied')).toBe('https://app.example.com/login?auth_error=denied&provider=okta');
  });
});

describe('providerError', () => {
  it('limits what reaches the log', () => {
    expect(providerError({ query: { error: 'e', error_description: 'x'.repeat(1000) } }).error_description).toHaveLength(300);
  });
});

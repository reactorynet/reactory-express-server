import { WorkspaceError } from '../../workspaceFile';
import { GIT_MUTATION_LIMIT, GitMutationLimiter } from '../rateLimit';

/**
 * The per-user mutation window (WP-07, §6.10). Pure in-memory bookkeeping, so
 * the clock is injected and the window can be made to pass without waiting.
 */
describe('GitMutationLimiter — the per-user git mutation window', () => {
  it('counts the calls it allows and refuses the one past the limit with RATE_LIMITED', () => {
    const limiter = new GitMutationLimiter({ max: 3, windowMs: 60_000 });

    limiter.check('ann');
    limiter.check('ann');
    limiter.check('ann');
    expect(limiter.count('ann')).toBe(3);

    let refusal: unknown;
    try {
      limiter.check('ann');
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toBeInstanceOf(WorkspaceError);
    expect((refusal as WorkspaceError).code).toBe('RATE_LIMITED');
    expect((refusal as WorkspaceError).message).toContain('at most 3');
    expect((refusal as WorkspaceError).message).toMatch(/Try again in \d+s/);
    // A refused call is not counted, so trying again does not push the window out.
    expect(limiter.count('ann')).toBe(3);
  });

  it('counts per user: one user over the limit does not refuse another', () => {
    const limiter = new GitMutationLimiter({ max: 1, windowMs: 60_000 });

    limiter.check('ann');
    expect(() => limiter.check('ann')).toThrow(WorkspaceError);
    expect(() => limiter.check('quinn')).not.toThrow();
    expect(limiter.count('ann')).toBe(1);
    expect(limiter.count('quinn')).toBe(1);
    // A user who was never seen is at zero — count() reads, it does not create.
    expect(limiter.count('nobody')).toBe(0);
  });

  it('lets the window pass: once the calls are older than windowMs they no longer count', () => {
    let now = 1_000_000;
    const limiter = new GitMutationLimiter({ max: 2, windowMs: 60_000 }, () => now);

    limiter.check('ann');
    limiter.check('ann');
    expect(() => limiter.check('ann')).toThrow(WorkspaceError);

    now += 59_000;
    expect(() => limiter.check('ann')).toThrow(WorkspaceError); // still inside the window

    now += 2_000; // 61 s after the first two: both have fallen out
    expect(limiter.count('ann')).toBe(0);
    expect(() => limiter.check('ann')).not.toThrow();
    expect(limiter.count('ann')).toBe(1);
  });

  it('reset() forgets every window', () => {
    const limiter = new GitMutationLimiter({ max: 1, windowMs: 60_000 });
    limiter.check('ann');
    limiter.check('quinn');
    expect(limiter.count('ann')).toBe(1);

    limiter.reset();

    expect(limiter.count('ann')).toBe(0);
    expect(limiter.count('quinn')).toBe(0);
    expect(() => limiter.check('ann')).not.toThrow();
  });

  it('remembers a bounded number of users, forgetting the oldest windows first', () => {
    const limiter = new GitMutationLimiter({ max: 5, windowMs: 60_000 });

    // Past MAX_TRACKED_USERS (5,000) the limiter starts dropping the oldest —
    // a long-lived process must not grow a map entry per user that ever pushed.
    for (let index = 0; index < 5_001; index += 1) limiter.check(`user-${index}`);

    expect(limiter.count('user-0')).toBe(0); // the oldest window was forgotten
    expect(limiter.count('user-1')).toBe(1);
    expect(limiter.count('user-5000')).toBe(1); // the newest is still tracked
  });

  it('tracks a blank or missing user id under one key instead of throwing', () => {
    const limiter = new GitMutationLimiter({ max: 1, windowMs: 60_000 });

    // The service always passes a real id; this is the defensive arm, and an
    // absent id must be one bucket rather than an exception.
    limiter.check(undefined as unknown as string);
    expect(limiter.count('')).toBe(1);
    expect(limiter.count('never-seen')).toBe(0);
    expect(() => limiter.check('')).toThrow(WorkspaceError);
  });

  it('has a generous default: 60 mutations in a minute', () => {
    expect(GIT_MUTATION_LIMIT).toEqual({ max: 60, windowMs: 60_000 });
  });
});

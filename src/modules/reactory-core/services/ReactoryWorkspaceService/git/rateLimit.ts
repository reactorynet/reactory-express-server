/**
 * How often one user may ask for a git mutation (WP-07, security model §6.10).
 *
 * Pull and push are network-bound and reach a host this server does not own, so
 * a signed-in user must not be able to turn the workspace explorer into a
 * request amplifier — by clicking, by script, or by a prompt-injected agent.
 * The limit is per user and in-process, which is the same lifetime as the
 * mutex in `write.ts`: a second server process on this host has its own window
 * and its own lock.
 *
 * A refusal is `RATE_LIMITED` — a code of its own, so the client can say
 * "slow down" rather than "git failed".
 */
import { WorkspaceError } from '../workspaceFile';

export interface IGitMutationLimit {
  /** Calls allowed inside one window. */
  max: number;
  /** The length of the window, in milliseconds. */
  windowMs: number;
}

/** Generous for a person — a branch dialog is a handful of calls a minute. */
export const GIT_MUTATION_LIMIT: IGitMutationLimit = { max: 60, windowMs: 60_000 };

/** How many users the limiter remembers before it forgets the oldest windows. */
const MAX_TRACKED_USERS = 5_000;

export class GitMutationLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  /** userId → the timestamps of the calls inside the current window, oldest first. */
  private readonly recent = new Map<string, number[]>();

  constructor(limit: IGitMutationLimit = GIT_MUTATION_LIMIT, now: () => number = Date.now) {
    this.max = Math.max(1, limit.max);
    this.windowMs = Math.max(1, limit.windowMs);
    this.now = now;
  }

  /**
   * Count one mutation for `userId`, or refuse it.
   *
   * A refused call is not counted: a user who is over the limit is not pushed
   * further out by trying again, and the window expires at a fixed time.
   */
  check(userId: string): void {
    const key = String(userId ?? '');
    const at = this.now();
    const window = (this.recent.get(key) ?? []).filter((stamp) => at - stamp < this.windowMs);

    if (window.length >= this.max) {
      const oldest = window[0];
      const retryInSeconds = Math.max(1, Math.ceil((this.windowMs - (at - oldest)) / 1000));
      this.recent.set(key, window);
      throw new WorkspaceError(
        'RATE_LIMITED',
        `Too many git operations: at most ${this.max} may be started in ${Math.round(this.windowMs / 1000)} seconds. Try again in ${retryInSeconds}s.`,
        `userId=${key} limit=${this.max}/${Math.round(this.windowMs / 1000)}s`,
      );
    }

    window.push(at);
    this.recent.set(key, window);
    this.trim();
  }

  /** Forget every window. For tests: a shared limiter must not carry state between them. */
  reset(): void {
    this.recent.clear();
  }

  /** The calls recorded for `userId` inside the current window — for tests and diagnostics. */
  count(userId: string): number {
    const at = this.now();
    return (this.recent.get(String(userId ?? '')) ?? []).filter((stamp) => at - stamp < this.windowMs).length;
  }

  private trim(): void {
    while (this.recent.size > MAX_TRACKED_USERS) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }
}

/** The limiter the workspace service uses — one window per user for this process. */
export const gitMutationLimiter = new GitMutationLimiter();

/**
 * Regular expression tests with a time bound, for restricted workflow runs.
 *
 * A `validation` step compiles patterns the author supplies. JavaScript's
 * regular expression engine backtracks, so a pattern such as `^(a+)+$` against a
 * long non-matching input runs for a very long time and blocks the event loop,
 * stalling every other request the server is handling.
 *
 * Approach: run each test inside a `vm` script with a `timeout`. Node enforces
 * the timeout from a watchdog thread that interrupts the isolate, and V8 checks
 * for that interrupt while the regular expression engine backtracks, so a slow
 * match is stopped after the timeout instead of running to the end. The pattern,
 * flags and input are passed in as strings, never as code, and the script text
 * is fixed. One context is created per process and reused.
 *
 * Chosen over the alternatives because it needs no new dependency and keeps
 * JavaScript's regular expression syntax exactly, so a pattern behaves the same
 * in a trusted and a restricted run: a linear-time engine such as RE2 is a
 * native module and rejects lookaround and backreferences; V8's linear engine
 * needs a process-wide flag; static "is this pattern safe" checks have false
 * negatives; and a worker thread per test costs far more than a `vm` call.
 *
 * Limits: pattern length, input length, a timeout per test, and a total budget
 * per step so a definition with many patterns cannot add up to a long stall.
 * The event loop is still held for at most the timeout of one test.
 */

import * as vm from 'vm';
import { performance } from 'perf_hooks';
import {
  RESTRICTED_REGEX_MAX_INPUT_LENGTH,
  RESTRICTED_REGEX_MAX_PATTERN_LENGTH,
  restrictedRegexStepBudgetMs,
  restrictedRegexTimeoutMs,
} from './RestrictedLimits';

/** Thrown when a restricted pattern test breaks one of the limits. The step fails. */
export class RegexBoundError extends Error {
  public readonly code = 'REGEX_BOUND_EXCEEDED';

  constructor(message: string) {
    super(message);
    this.name = 'RegexBoundError';
  }
}

let sandbox: vm.Context | null = null;
const TEST_SCRIPT = new vm.Script('new RegExp(__pattern, __flags).test(__input)', {
  filename: 'workflow-bounded-regex.vm',
});

function getSandbox(): vm.Context {
  if (!sandbox) sandbox = vm.createContext(Object.create(null));
  return sandbox;
}

export interface RegexTester {
  /** Whether `input` matches `pattern`. Throws RegexBoundError when a limit is reached. */
  test(pattern: string, input: string, flags?: string): boolean;
}

/** Native RegExp, as trusted runs have always used it. */
export const unboundedRegexTester: RegexTester = {
  test: (pattern, input, flags) => new RegExp(pattern, flags).test(input),
};

/**
 * A tester for one restricted step: each test is limited in time, and all tests
 * made through it share one budget.
 */
export function createBoundedRegexTester(
  options: {
    timeoutMs?: number;
    budgetMs?: number;
    /** Milliseconds, monotonic. For tests; defaults to `performance.now`. */
    now?: () => number;
  } = {},
): RegexTester {
  const timeoutMs = options.timeoutMs ?? restrictedRegexTimeoutMs();
  let budgetLeft = options.budgetMs ?? restrictedRegexStepBudgetMs();
  const now = options.now ?? (() => performance.now());

  return {
    test(pattern: string, input: string, flags = ''): boolean {
      const source = String(pattern);
      const text = String(input);
      if (source.length > RESTRICTED_REGEX_MAX_PATTERN_LENGTH) {
        throw new RegexBoundError(
          `the pattern is ${source.length} characters long; restricted workflows allow at most ${RESTRICTED_REGEX_MAX_PATTERN_LENGTH}`,
        );
      }
      if (text.length > RESTRICTED_REGEX_MAX_INPUT_LENGTH) {
        throw new RegexBoundError(
          `the value is ${text.length} characters long; restricted workflows test patterns against at most ${RESTRICTED_REGEX_MAX_INPUT_LENGTH}`,
        );
      }
      if (budgetLeft <= 0) {
        throw new RegexBoundError('the step has used its time budget for pattern matching');
      }

      // vm needs a whole number of milliseconds.
      const limit = Math.max(1, Math.floor(Math.min(timeoutMs, budgetLeft)));
      const context = getSandbox() as any;
      context.__pattern = source;
      context.__flags = String(flags);
      context.__input = text;
      const started = now();
      let stopped = false;
      try {
        return TEST_SCRIPT.runInContext(context, { timeout: limit }) === true;
      } catch (err: any) {
        if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
          stopped = true;
          throw new RegexBoundError(
            `the pattern ${truncate(source)} did not finish within ${limit}ms and was stopped`,
          );
        }
        // An invalid pattern raises a SyntaxError from the sandbox's realm; rethrow
        // it as an error of this realm so callers can treat it like `new RegExp`.
        const message = err && typeof err.message === 'string' ? err.message : String(err);
        throw new SyntaxError(message);
      } finally {
        // A stopped pattern used its whole allowance. The measured time can come
        // out a little below the timeout (the watchdog and the clock are read at
        // slightly different moments), and charging that would let one more slow
        // pattern through than the budget allows.
        const elapsed = Math.max(0, now() - started);
        budgetLeft -= stopped ? Math.max(elapsed, limit) : elapsed;
        context.__pattern = undefined;
        context.__flags = undefined;
        context.__input = undefined;
      }
    },
  };
}

function truncate(text: string): string {
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

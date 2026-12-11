/**
 * Time-bounded regular expression tests for restricted runs (policy/BoundedRegex.ts).
 */

import {
  RegexBoundError,
  createBoundedRegexTester,
  unboundedRegexTester,
} from '../../policy/BoundedRegex';
import {
  RESTRICTED_REGEX_MAX_INPUT_LENGTH,
  RESTRICTED_REGEX_MAX_PATTERN_LENGTH,
} from '../../policy/RestrictedLimits';

/**
 * The time bound is wall-clock: a pattern is stopped when the process has not
 * finished it in time, including time it spent waiting for a CPU. Tests whose
 * patterns must finish use this generous timeout so a busy runner cannot stop
 * them; the budget tests drive the budget with a clock they control instead.
 */
const FINISHES = 10_000;

/** Exponential backtracking: each extra `a` doubles the work. */
const SLOW_PATTERN = '^(a+)+$';
const SLOW_INPUT = `${'a'.repeat(40)}!`;

describe('createBoundedRegexTester', () => {
  it('answers like RegExp for ordinary patterns', () => {
    const tester = createBoundedRegexTester({ timeoutMs: FINISHES, budgetMs: 10 * FINISHES });
    const cases: Array<[string, string, string?]> = [
      ['^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$', 'someone@example.com'],
      ['^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$', 'not an email'],
      ['^\\d{4}-\\d{2}-\\d{2}$', '2026-12-11'],
      ['(?<=\\$)\\d+', 'cost $42'],
      ['^(\\w)\\1$', 'aa'],
      ['^HELLO$', 'hello', 'i'],
    ];
    for (const [pattern, input, flags] of cases) {
      expect(tester.test(pattern, input, flags)).toBe(new RegExp(pattern, flags).test(input));
    }
  });

  it('stops a catastrophically backtracking pattern within the bound', () => {
    const tester = createBoundedRegexTester({ timeoutMs: 50 });
    const started = Date.now();
    expect(() => tester.test(SLOW_PATTERN, SLOW_INPUT)).toThrow(RegexBoundError);
    // Unbounded, this pattern runs for minutes.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('says which pattern was stopped', () => {
    const tester = createBoundedRegexTester({ timeoutMs: 20 });
    expect(() => tester.test(SLOW_PATTERN, SLOW_INPUT)).toThrow(/the pattern \^\(a\+\)\+\$ did not finish within 20ms/);
  });

  /**
   * The budget tests read time from a clock the test controls, so the charges
   * are exact on any runner. The patterns still run, and slow ones are still
   * stopped by the real timeout.
   */
  const stepClock = (advancePerRead: number) => {
    let t = 0;
    return () => (t += advancePerRead);
  };

  /** Run slow patterns until the tester refuses; returns the timeout each stopped one got. */
  const stopUntilRefused = (tester: ReturnType<typeof createBoundedRegexTester>) => {
    const limits: number[] = [];
    for (let i = 0; i < 10; i++) {
      try {
        tester.test(SLOW_PATTERN, SLOW_INPUT);
        throw new Error('a slow pattern finished');
      } catch (err: any) {
        expect(err).toBeInstanceOf(RegexBoundError);
        const stopped = /did not finish within (\d+)ms/.exec(err.message);
        if (!stopped) {
          expect(err.message).toBe('the step has used its time budget for pattern matching');
          return limits;
        }
        limits.push(Number(stopped[1]));
      }
    }
    throw new Error('the budget never ran out');
  };

  it('shares one budget between the tests of a step, and refuses once it is spent', () => {
    // A clock that never moves: every stopped pattern is charged exactly its timeout.
    const tester = createBoundedRegexTester({ timeoutMs: 40, budgetMs: 100, now: () => 0 });
    const started = Date.now();
    expect(stopUntilRefused(tester)).toEqual([40, 40, 20]);
    // Nothing else runs once the budget is spent, not even a fast pattern.
    expect(() => tester.test('^a$', 'a')).toThrow('the step has used its time budget for pattern matching');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('charges a stopped pattern at least its full timeout, even if the clock shows less', () => {
    // Each read of this clock moves 5ms, so a stopped pattern measures 5ms; it must
    // still cost its 40ms timeout, or a fourth slow pattern would get through.
    const tester = createBoundedRegexTester({ timeoutMs: 40, budgetMs: 100, now: stepClock(5) });
    expect(stopUntilRefused(tester)).toEqual([40, 40, 20]);
  });

  it('charges a stopped pattern the time it took when that is longer than its timeout', () => {
    const tester = createBoundedRegexTester({ timeoutMs: 40, budgetMs: 100, now: stepClock(70) });
    expect(stopUntilRefused(tester)).toEqual([40, 30]);
  });

  it('charges patterns that finish the time they took, from the same budget', () => {
    // Each test measures 7.5s on this clock: three fit in 25s, the fourth starts
    // with 2.5s left and overdraws, the fifth is refused. The units are large so
    // that the real timeout each test gets (the budget left, at most 10s) is
    // never reached by a pattern that finishes.
    const tester = createBoundedRegexTester({ timeoutMs: FINISHES, budgetMs: 25_000, now: stepClock(7_500) });
    for (let i = 0; i < 4; i++) expect(tester.test('^a+$', 'aaa')).toBe(true);
    expect(() => tester.test('^a+$', 'aaa')).toThrow('the step has used its time budget for pattern matching');
  });

  it('gives each step its own budget', () => {
    const first = createBoundedRegexTester({ timeoutMs: 40, budgetMs: 100, now: () => 0 });
    stopUntilRefused(first);
    const second = createBoundedRegexTester({ timeoutMs: FINISHES, budgetMs: 10 * FINISHES, now: () => 0 });
    expect(second.test('^a$', 'a')).toBe(true);
  });

  it('refuses a pattern longer than the limit', () => {
    const tester = createBoundedRegexTester({ timeoutMs: FINISHES, budgetMs: 10 * FINISHES });
    const long = 'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1);
    expect(() => tester.test(long, 'a')).toThrow(/restricted workflows allow at most/);
    expect(tester.test('a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH), 'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH))).toBe(true);
  });

  it('refuses an input longer than the limit', () => {
    const tester = createBoundedRegexTester({ timeoutMs: FINISHES, budgetMs: 10 * FINISHES });
    expect(() => tester.test('a', 'a'.repeat(RESTRICTED_REGEX_MAX_INPUT_LENGTH + 1))).toThrow(RegexBoundError);
    expect(tester.test('a$', 'a'.repeat(RESTRICTED_REGEX_MAX_INPUT_LENGTH))).toBe(true);
  });

  it('reports an invalid pattern as a SyntaxError of this realm', () => {
    const tester = createBoundedRegexTester({ timeoutMs: FINISHES, budgetMs: 10 * FINISHES });
    let caught: unknown;
    try {
      tester.test('([a-z', 'x');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SyntaxError);
    expect(caught).not.toBeInstanceOf(RegexBoundError);
  });

  it('passes the pattern as data, never as code', () => {
    const tester = createBoundedRegexTester({ timeoutMs: FINISHES, budgetMs: 10 * FINISHES });
    (globalThis as any).__wp21Touched = false;
    expect(tester.test('globalThis.__wp21Touched = true', 'x')).toBe(false);
    expect(() => tester.test('"); globalThis.__wp21Touched = true; ("', 'x')).toThrow(SyntaxError);
    expect(() => tester.test("'); globalThis.__wp21Touched = true; ('", 'x')).toThrow(SyntaxError);
    expect((globalThis as any).__wp21Touched).toBe(false);
    delete (globalThis as any).__wp21Touched;
  });
});

describe('unboundedRegexTester', () => {
  it('is RegExp', () => {
    expect(unboundedRegexTester.test('^a+$', 'aaa')).toBe(true);
    expect(unboundedRegexTester.test('^a+$', 'aab')).toBe(false);
  });
});

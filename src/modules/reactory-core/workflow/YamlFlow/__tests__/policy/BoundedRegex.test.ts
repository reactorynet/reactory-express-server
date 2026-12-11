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

/** Exponential backtracking: each extra `a` doubles the work. */
const SLOW_PATTERN = '^(a+)+$';
const SLOW_INPUT = `${'a'.repeat(40)}!`;

describe('createBoundedRegexTester', () => {
  it('answers like RegExp for ordinary patterns', () => {
    const tester = createBoundedRegexTester();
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

  it('shares one budget between the tests of a step', () => {
    const tester = createBoundedRegexTester({ timeoutMs: 40, budgetMs: 100 });
    const started = Date.now();
    let stopped = 0;
    let refusedForBudget = false;
    for (let i = 0; i < 10; i++) {
      try {
        tester.test(SLOW_PATTERN, SLOW_INPUT);
      } catch (err: any) {
        expect(err).toBeInstanceOf(RegexBoundError);
        if (/time budget/.test(err.message)) {
          refusedForBudget = true;
          break;
        }
        stopped++;
      }
    }
    expect(refusedForBudget).toBe(true);
    expect(stopped).toBeLessThanOrEqual(3);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refuses a pattern longer than the limit', () => {
    const tester = createBoundedRegexTester();
    const long = 'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1);
    expect(() => tester.test(long, 'a')).toThrow(/restricted workflows allow at most/);
    expect(tester.test('a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH), 'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH))).toBe(true);
  });

  it('refuses an input longer than the limit', () => {
    const tester = createBoundedRegexTester();
    expect(() => tester.test('a', 'a'.repeat(RESTRICTED_REGEX_MAX_INPUT_LENGTH + 1))).toThrow(RegexBoundError);
    expect(tester.test('a$', 'a'.repeat(RESTRICTED_REGEX_MAX_INPUT_LENGTH))).toBe(true);
  });

  it('reports an invalid pattern as a SyntaxError of this realm', () => {
    const tester = createBoundedRegexTester();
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
    const tester = createBoundedRegexTester();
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

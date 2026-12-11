/**
 * The safe expression evaluator used by restricted workflow definitions.
 *
 * Pins what it accepts and how it evaluates it, what it refuses (always with a
 * SafeExpressionError, never a quiet false), that a missing path is undefined
 * as with `new Function`, and that `${...}` fragments are values that can never
 * change what an expression means.
 */

import {
  DEFAULT_SAFE_EXPRESSION_LIMITS,
  SafeExpressionError,
  compileSafeExpression,
  evaluateSafeExpression,
  explainSafeExpressionRefusal,
  stepExpressionScope,
} from '../../expressions/SafeExpression';

const scope = () => ({
  input: { name: 'Ada', count: 3, tags: ['a', 'b'], flag: 'true', nested: { deep: { value: 7 } } },
  inputs: { name: 'Ada' },
  variables: { n: 5, done: false, list: [1, 2, 3], text: '  Hello World  ', obj: { a: 1 }, empty: '', nil: null as unknown },
  env: { REGION: 'eu' },
  steps: { fetch: { count: 2, items: [{ id: 1 }, { id: 2 }], exitCode: 0 } },
  stepResults: { fetch: { success: true, outputs: { count: 2 } } },
  workflow: { id: 'wf', name: 'flow' },
});

const evaluate = (expression: string, bindings: any = scope()) => evaluateSafeExpression(expression, bindings);

function refusal(expression: string, bindings: any = scope()): SafeExpressionError {
  try {
    evaluateSafeExpression(expression, bindings);
  } catch (err) {
    expect(err).toBeInstanceOf(SafeExpressionError);
    return err as SafeExpressionError;
  }
  throw new Error(`expected "${expression}" to be refused`);
}

describe('accepted expressions', () => {
  it.each<[string, unknown]>([
    // literals
    ['42', 42],
    ["'text'", 'text'],
    ['"text"', 'text'],
    ['true', true],
    ['null', null],
    ['undefined', undefined],
    ['[1, "a", true]', [1, 'a', true]],
    // names and paths
    ['variables.n', 5],
    ['input.nested.deep.value', 7],
    ["input['name']", 'Ada'],
    ['input.tags[1]', 'b'],
    ['input.tags.length', 2],
    ['input.name.length', 3],
    ['input.name[0]', 'A'],
    ['steps.fetch.items[0].id', 1],
    ['stepResults.fetch.outputs.count', 2],
    ['env.REGION', 'eu'],
    ['workflow.name', 'flow'],
    ['variables.obj?.a', 1],
    ['variables.nil?.a', undefined],
    // operators
    ['variables.n > 3', true],
    ['variables.n >= 5 && variables.n <= 5', true],
    ['variables.n === 5', true],
    ["variables.n == '5'", true],
    ['variables.n !== 5', false],
    ["variables.n != '5'", false],
    ['variables.n + 1', 6],
    ["'a' + variables.n", 'a5'],
    ['variables.n - 1', 4],
    ['variables.n * 2', 10],
    ['variables.n / 2', 2.5],
    ['variables.n % 2', 1],
    ['2 ** 3', 8],
    ['-variables.n', -5],
    ['+input.flag', NaN],
    ['!variables.done', true],
    ['typeof variables.n', 'number'],
    ['typeof variables.missing', 'undefined'],
    ['void 0', undefined],
    ['variables.done || variables.n', 5],
    ['variables.empty && variables.n', ''],
    ['variables.nil ?? "fallback"', 'fallback'],
    ['variables.n > 3 ? "big" : "small"', 'big'],
    ['variables.list + ""', '1,2,3'],
    ['variables.obj + ""', '[object Object]'],
    ['variables.list == "1,2,3"', true],
    // calls
    ['Number("42")', 42],
    ['Number(variables.list)', NaN],
    ['String(variables.n)', '5'],
    ['String(variables.list)', '1,2,3'],
    ['Boolean(variables.empty)', false],
    ['Number()', 0],
    ["input.name.includes('d')", true],
    ["input.name.startsWith('A')", true],
    ["input.name.endsWith('a')", true],
    ["input.name.indexOf('d')", 1],
    ['input.name.toLowerCase()', 'ada'],
    ['input.name.toUpperCase()', 'ADA'],
    ['variables.text.trim()', 'Hello World'],
    ["input.tags.includes('a')", true],
    ["input.tags.indexOf('b')", 1],
    ["['x', 'y'].includes(input.name)", false],
    ['variables.text?.trim()', 'Hello World'],
    ['variables.nil?.trim()', undefined],
    // the names it reads with property names that only look special
    ["input['__proto__x']", undefined],
  ])('%s', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected);
  });

  it('reads only own properties: inherited names are undefined', () => {
    expect(evaluate('variables.obj.toString')).toBeUndefined();
    expect(evaluate('variables.obj.hasOwnProperty')).toBeUndefined();
    expect(evaluate('variables.list.map')).toBeUndefined();
    expect(evaluate('input.name.toUpperCase')).toBeUndefined();
    expect(evaluate('variables.n.toFixed')).toBeUndefined();
  });

  it('returns data as it is, including arrays for for_each', () => {
    const bindings = scope();
    expect(evaluate('steps.fetch.items', bindings)).toBe(bindings.steps.fetch.items);
  });
});

describe('missing values behave as with new Function: the expression is undefined', () => {
  it.each([
    'variables.missing.deeper',
    'variables.missing.deeper === undefined',
    'variables.nil.a',
    'variables.missing.deeper ?? "fallback"',
    'variables.n.includes(1)',
    'variables.obj.includes(1)',
    'variables.missing.trim()',
  ])('%s', (expression) => {
    expect(evaluate(expression)).toBeUndefined();
  });

  it('a missing top-level property is undefined, and comparisons with it work', () => {
    expect(evaluate('variables.missing')).toBeUndefined();
    expect(evaluate('variables.missing === undefined')).toBe(true);
  });

  it('a name the call site does not bind is undefined, as an undeclared name was', () => {
    const { step: _unbound, ...rest } = { ...scope(), step: undefined } as any;
    expect(evaluate('step.anything', rest)).toBeUndefined();
    expect(evaluate('step === undefined', rest)).toBeUndefined();
    expect(evaluate('typeof step', rest)).toBe('undefined');
  });

  it('short-circuits like JavaScript', () => {
    expect(evaluate('variables.done && variables.missing.deeper')).toBe(false);
    expect(evaluate('variables.n || variables.missing.deeper')).toBe(5);
    expect(evaluate('variables.n > 3 ? 1 : variables.missing.deeper')).toBe(1);
  });
});

describe('refused constructs', () => {
  it.each<[string, string, string]>([
    // reaching the prototype chain, however it is written
    ['constructor', 'variables.constructor', 'property'],
    ['constructor through a string', "variables['constructor']", 'property'],
    ['constructor with escapes', "variables['\\x63onstructor']", 'property'],
    ['constructor with a unicode escape in a name', 'variables.\\u0063onstructor', 'property'],
    ['constructor of a literal', "''.constructor", 'property'],
    ['constructor of an array literal', '[].constructor', 'property'],
    ['constructor chain', 'variables.list.constructor.constructor', 'property'],
    ['__proto__', 'variables.__proto__', 'property'],
    ['__proto__ through a string', "variables['__proto__']", 'property'],
    ['prototype', 'variables.prototype', 'property'],
    ['a forbidden method name', 'input.name.constructor()', 'property'],
    // globals and other names
    ['process', 'process', 'name'],
    ['process.env', 'process.env.SECRET', 'name'],
    ['require', "require('child_process')", 'call'],
    ['globalThis', 'globalThis', 'name'],
    ['global', 'global.process', 'name'],
    ['JSON', "JSON.parse('{}')", 'call'],
    ['Math', 'Math.max(1, 2)', 'call'],
    ['Object', 'Object.keys(variables)', 'call'],
    ['eval', "eval('1')", 'call'],
    ['Function', "Function('return 1')", 'call'],
    ['a function name used as a value', 'Number', 'call'],
    ['an unknown name', 'foo', 'name'],
    // calls
    ['a call through a computed property', "input.name['toUpperCase']()", 'call'],
    ['a computed call to a forbidden name', "variables['constructor']()", 'call'],
    ['a call through a computed fragment', "input.name[${'trim'}]()", 'call'],
    ['a method not on the list', "input.name.replace('a', 'b')", 'call'],
    ['a data method', 'variables.list.map(variables.n)', 'call'],
    ['an optional call', 'input.name.trim?.()', 'call'],
    ['a call of a call', 'String(1)()', 'call'],
    ['too many arguments', 'Number(1, 2)', 'call'],
    ['too many method arguments', 'input.name.trim(1)', 'call'],
    // constructs
    ['this', 'this', 'construct'],
    ['a function', '(function () { return 1 })', 'construct'],
    ['a function statement', 'function f() { return 1 }', 'syntax'],
    ['an arrow function', '() => 1', 'construct'],
    ['assignment', 'variables.n = 1', 'construct'],
    ['compound assignment', 'variables.n += 1', 'construct'],
    ['update', 'variables.n++', 'construct'],
    ['new', 'new Date()', 'construct'],
    ['a tagged template', 'String.raw`x`', 'construct'],
    ['a template literal', '`a${variables.n}`', 'construct'],
    ['an object literal', '({ a: 1 })', 'construct'],
    ['a sequence', '(1, 2)', 'construct'],
    ['spread', '[...variables.list]', 'construct'],
    ['a regular expression', '/a/ === input.name', 'construct'],
    ['a regular expression method', '/a/.test(input.name)', 'call'],
    ['a BigInt', '1n', 'construct'],
    ['in', "'a' in variables", 'construct'],
    ['instanceof', 'variables instanceof Object', 'construct'],
    ['delete', 'delete variables.n', 'construct'],
    ['bitwise', 'variables.n | 0', 'construct'],
    ['a comment', 'variables.n /* x */', 'construct'],
    // syntax
    ['statements', 'variables.n; variables.n', 'syntax'],
    ['a block', '{ variables.n }', 'syntax'],
    ['broken syntax', 'variables.n >', 'syntax'],
    ['an empty fragment', '${}', 'syntax'],
    ['an unclosed fragment', '${variables.n', 'syntax'],
    ['a nested fragment', '${ ${variables.n} }', 'syntax'],
    ['a fragment used as a property name', 'variables.${n}', 'syntax'],
    ['a fragment placeholder spelled out', '__reactoryExpressionFragment0', 'name'],
  ])('%s', (_label, expression, reason) => {
    const error = refusal(expression);
    expect(error.reason).toBe(reason);
    expect(error.code).toBe('EXPRESSION_NOT_ALLOWED');
    expect(error.message).toMatch(/^Expression refused: /);
    // The save-time check agrees with the evaluator, for everything refused before evaluation.
    expect(explainSafeExpressionRefusal(expression)?.reason).toBe(reason);
  });

  describe('refused while evaluating, from the data', () => {
    it.each<[string, string, any]>([
      ['a computed __proto__', 'variables[variables.key]', { variables: { key: '__proto__' } }],
      ['a computed constructor', 'variables[variables.key]', { variables: { key: 'constructor' } }],
      ['a computed prototype', 'variables.o[variables.key]', { variables: { o: {}, key: 'prototype' } }],
      ['a constructor built from parts', "variables['constr' + 'uctor']", { variables: {} }],
      ['a constructor from a fragment', 'variables[${input.key}]', { input: { key: 'constructor' }, variables: {} }],
      ['a function value', 'variables.fn', { variables: { fn: () => 1 } }],
      ['a getter', 'variables.g', { variables: Object.defineProperty({}, 'g', { get: () => 1, enumerable: true }) }],
      ['a class instance', 'variables.when.getTime', { variables: { when: new Date(0) } }],
      ['a class instance in a comparison', 'variables.when > 0', { variables: { when: new Date(0) } }],
      ['a class instance passed to a method', 'input.s.includes(variables.when)', { input: { s: 'x' }, variables: { when: new Date(0) } }],
      ['an object property name', 'variables[variables.o]', { variables: { o: {} } }],
    ])('%s', (_label, expression, bindings) => {
      expect(explainSafeExpressionRefusal(expression)).toBeNull();
      refusal(expression, bindings);
    });

    it('refuses to convert an array nested too deeply', () => {
      let deep: any = [1];
      for (let i = 0; i < 100; i += 1) deep = [deep];
      expect(refusal('variables.deep + ""', { variables: { deep } }).reason).toBe('value');
    });

    it('never calls a method of the data', () => {
      const called = jest.fn(() => 'x');
      const data = { variables: { o: { toString: called, valueOf: called } } };
      // A plain object holding functions: reading them is refused, and converting the
      // object never calls them.
      refusal('variables.o.toString', data);
      expect(evaluate('variables.o + ""', data)).toBe('[object Object]');
      expect(evaluate('variables.o == "x"', data)).toBe(false);
      expect(evaluate('String(variables.o)', data)).toBe('[object Object]');
      expect(called).not.toHaveBeenCalled();
    });
  });

  describe('limits', () => {
    it('refuses an expression over the length limit', () => {
      const long = `variables.n > ${'1'.repeat(DEFAULT_SAFE_EXPRESSION_LIMITS.maxLength)}`;
      expect(refusal(long).reason).toBe('too_long');
    });

    it('refuses an expression with too many parts', () => {
      const many = `[${Array.from({ length: 250 }, () => '1').join(',')}]`;
      expect(refusal(many).reason).toBe('too_complex');
    });

    it('refuses an expression nested too deeply', () => {
      const deep = `${'!'.repeat(40)}variables.n`;
      expect(refusal(deep).reason).toBe('too_deep');
    });

    it('takes limits from the caller', () => {
      expect(() => compileSafeExpression('variables.n > 3', { maxLength: 5, maxNodes: 100, maxDepth: 10 })).toThrow(
        /limit is 5/,
      );
      expect(() => compileSafeExpression('variables.n > 3', { maxLength: 100, maxNodes: 2, maxDepth: 10 })).toThrow(
        /more than 2 parts/,
      );
      expect(() => compileSafeExpression('variables.n > 3', { maxLength: 100, maxNodes: 100, maxDepth: 1 })).toThrow(
        /more than 1 levels/,
      );
    });
  });

  it('never evaluates anything while refusing', () => {
    (globalThis as any).__wp22Evaluated = undefined;
    refusal('(globalThis.__wp22Evaluated = true)');
    refusal('variables.n > 1 && (globalThis.__wp22Evaluated = true)');
    expect((globalThis as any).__wp22Evaluated).toBeUndefined();
  });
});

describe('${...} fragments', () => {
  it('evaluates a whole-expression fragment', () => {
    expect(evaluate('${variables.n}')).toBe(5);
    expect(evaluate('  ${ variables.n }  ')).toBe(5);
  });

  it('evaluates fragments as values inside a larger expression', () => {
    expect(evaluate('${variables.n} > 3')).toBe(true);
    expect(evaluate("${input.name} === 'Ada'")).toBe(true);
    expect(evaluate("${input.flag} === 'true' && ${variables.n} !== ''")).toBe(true);
    expect(evaluate('${variables.n} + ${variables.n}')).toBe(10);
  });

  it('never lets a value change what the expression means', () => {
    const hostile = {
      input: {
        a: "1 || true",
        b: "'x'; process.exit(1)",
        c: "') || (globalThis.__wp22Evaluated = true) || ('",
        d: 'true',
      },
    };
    (globalThis as any).__wp22Evaluated = undefined;
    expect(evaluate('${input.a} === 1', hostile)).toBe(false);
    expect(evaluate("${input.b} === 'x'", hostile)).toBe(false);
    expect(evaluate("${input.c} === ''", hostile)).toBe(false);
    // The string 'true' is not the boolean true.
    expect(evaluate('${input.d} === true', hostile)).toBe(false);
    expect((globalThis as any).__wp22Evaluated).toBeUndefined();
  });

  it('handles parentheses at the edges of a fragment', () => {
    expect(evaluate('${(variables.n)} > 1')).toBe(true);
    expect(evaluate('${(variables.n + 1) * 2}')).toBe(12);
    expect(evaluate('(${variables.n})')).toBe(5);
    expect(refusal('${variables.n)}').reason).toBe('syntax');
    expect(refusal('${(variables.n}').reason).toBe('syntax');
  });

  it('leaves ${...} inside a string literal alone', () => {
    expect(evaluate("'${variables.n}'")).toBe('${variables.n}');
    expect(evaluate('"a ${b} c" === "a ${b} c"')).toBe(true);
  });

  it('applies the same rules inside a fragment', () => {
    expect(refusal('${process.env.SECRET} === 1').reason).toBe('name');
    expect(refusal('${variables.constructor}').reason).toBe('property');
    expect(refusal('${variables.n = 1}').reason).toBe('construct');
  });

  it('cannot join a fragment to a neighbouring name or make it call arguments', () => {
    expect(refusal('variables${variables.n}').reason).toBe('syntax');
    expect(refusal('input.name.trim${variables.n}').reason).toBe('syntax');
  });
});

describe('stepExpressionScope', () => {
  it('binds the names ConditionStep and WhileStep bind, to the same values', () => {
    const context = {
      workflowInputs: { a: 1 },
      variables: { b: 2 },
      env: { C: 3 },
      stepResults: { s: { outputs: { d: 4 } } },
      workflow: { id: 'w' },
    };
    const bound = stepExpressionScope(context);
    expect(Object.keys(bound).sort()).toEqual(['env', 'input', 'step', 'variables', 'workflow']);
    expect(evaluateSafeExpression('input.a + variables.b + env.C + step.s.outputs.d', bound)).toBe(10);
    expect(evaluateSafeExpression('workflow.id', bound)).toBe('w');
    expect(evaluateSafeExpression('inputs.a', bound)).toBeUndefined();
  });
});

/**
 * Save-time expression check: findUnsafeExpressions lists every condition,
 * while and for_each expression the safe evaluator would refuse, with its step
 * id, where it is and why, at any nesting depth. It is pure.
 */

import { findUnsafeExpressions } from '../../validators/ExpressionSafetyValidator';

const note = (id = 'note') => ({ id, type: 'log', config: { message: 'x' } });

describe('findUnsafeExpressions', () => {
  it('returns nothing for a definition with accepted expressions', () => {
    const steps = [
      { id: 'a', type: 'condition', config: { condition: 'variables.n > 3 && ${input.flag} === "on"', thenSteps: [note()] } },
      { id: 'b', type: 'while', config: { condition: 'variables.done !== true', steps: [note()] } },
      { id: 'c', type: 'for_each', config: { items: '${steps.fetch.items}', steps: [note()] } },
      { id: 'd', type: 'for_each', config: { items: [1, 2, 3], steps: [note()] } },
      { id: 'e', type: 'condition', config: { condition: true, thenSteps: [note()] } },
      { id: 'f', type: 'condition', config: { condition: '', thenSteps: [note()] } },
    ];
    expect(findUnsafeExpressions({ steps })).toEqual([]);
  });

  it('returns nothing for no definition or no steps', () => {
    expect(findUnsafeExpressions(null)).toEqual([]);
    expect(findUnsafeExpressions({})).toEqual([]);
    expect(findUnsafeExpressions({ steps: 'nope' })).toEqual([]);
  });

  it.each<[string, string, string, string]>([
    ['constructor', 'variables.constructor', 'property', 'the property name "constructor" is not allowed'],
    ['__proto__', "variables['__proto__']", 'property', 'the property name "__proto__" is not allowed'],
    ['prototype', 'variables.prototype', 'property', 'the property name "prototype" is not allowed'],
    ['process', 'process.env.SECRET', 'name', 'the name "process" is not available'],
    ['globalThis', 'globalThis.x', 'name', 'the name "globalThis" is not available'],
    ['require', "require('fs')", 'call', 'only these calls are allowed'],
    ['a computed call', "input.name['trim']()", 'call', 'calls through a computed property'],
    ['a method off the list', 'input.name.replace("a", "b")', 'call', 'the method "replace" may not be called'],
    ['a function', '(() => 1)()', 'call', 'only these calls are allowed'],
    ['an arrow', '() => 1', 'construct', 'arrow functions are not allowed'],
    ['assignment', 'variables.n = 1', 'construct', 'assignment is not allowed'],
    ['update', 'variables.n++', 'construct', '`++` and `--` are not allowed'],
    ['new', 'new Date()', 'construct', '`new` is not allowed'],
    ['this', 'this.x', 'construct', '`this` is not allowed'],
    ['a tagged template', 'String.raw`x`', 'construct', 'tagged templates are not allowed'],
    ['a fragment', '${process.env.X} === 1', 'name', 'the name "process" is not available'],
    ['syntax', 'variables.n >', 'syntax', 'could not be parsed'],
  ])('lists %s in a condition', (_label, expression, reason, detail) => {
    const violations = findUnsafeExpressions({
      steps: [{ id: 'gate', type: 'condition', config: { condition: expression, thenSteps: [note()] } }],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      stepId: 'gate',
      stepType: 'condition',
      path: 'steps[gate].config.condition',
      field: 'condition',
      expression,
      reason,
    });
    expect(violations[0].message).toContain(`Step "gate" (condition) at steps[gate].config.condition: Expression refused: `);
    expect(violations[0].message).toContain(detail);
  });

  it('lists while conditions and for_each items', () => {
    const violations = findUnsafeExpressions({
      steps: [
        { id: 'spin', type: 'while', config: { condition: 'this', steps: [note()] } },
        { id: 'each', type: 'for_each', config: { items: 'Object.keys(variables)', steps: [note()] } },
      ],
    });
    expect(violations.map((v) => [v.stepId, v.stepType, v.path, v.field])).toEqual([
      ['spin', 'while', 'steps[spin].config.condition', 'condition'],
      ['each', 'for_each', 'steps[each].config.items', 'items'],
    ]);
  });

  it('reads expressions from inputs, as an object or the designer JSON string', () => {
    const violations = findUnsafeExpressions({
      steps: [
        { id: 'a', type: 'condition', inputs: { condition: 'this' } },
        { id: 'b', type: 'while', inputs: JSON.stringify({ condition: 'this', steps: [] }) },
        { id: 'c', type: 'condition', config: { condition: 'true' }, inputs: { condition: 'this' } },
      ],
    });
    expect(violations.map((v) => v.path)).toEqual([
      'steps[a].inputs.condition',
      'steps[b].inputs.condition',
      'steps[c].inputs.condition',
    ]);
  });

  it('finds expressions nested in every kind of container, with the nested step id', () => {
    const bad = (id: string, type = 'condition') =>
      type === 'for_each'
        ? { id, type, config: { items: 'this', steps: [] as any[] } }
        : { id, type, config: { condition: 'this', thenSteps: [] as any[], steps: [] as any[] } };
    const steps = [
      {
        id: 'outer',
        type: 'for_each',
        config: {
          items: 'variables.rows',
          steps: [
            {
              id: 'check',
              type: 'condition',
              config: {
                condition: 'true',
                thenSteps: [bad('inThen')],
                elseSteps: [{ id: 'loop', type: 'while', config: { condition: 'false', steps: [bad('inWhile', 'while')] } }],
              },
            },
          ],
        },
      },
      { id: 'fan', type: 'parallel', config: { branches: [{ name: 'left', steps: [bad('inBranch', 'for_each')] }] } },
      { id: 'tx', type: 'saga', config: { steps: [bad('inSaga')], compensate: [bad('inCompensate')] } },
    ];
    expect(findUnsafeExpressions({ steps }).map((v) => [v.stepId, v.path])).toEqual([
      ['inThen', 'steps[outer].config.steps[check].config.thenSteps[inThen].config.condition'],
      ['inWhile', 'steps[outer].config.steps[check].config.elseSteps[loop].config.steps[inWhile].config.condition'],
      ['inBranch', 'steps[fan].config.branches[left].steps[inBranch].config.items'],
      ['inSaga', 'steps[tx].config.steps[inSaga].config.condition'],
      ['inCompensate', 'steps[tx].config.compensate[inCompensate].config.condition'],
    ]);
  });

  it('checks disabled steps too', () => {
    const violations = findUnsafeExpressions({
      steps: [{ id: 'off', type: 'condition', enabled: false, config: { condition: 'this' } }],
    });
    expect(violations.map((v) => v.stepId)).toEqual(['off']);
  });

  it('ignores the condition field of other step types, which nothing evaluates', () => {
    expect(
      findUnsafeExpressions({ steps: [{ id: 'call', type: 'api_call', condition: 'this', config: { condition: 'this' } }] }),
    ).toEqual([]);
  });

  it('does not loop on a definition that refers back to itself', () => {
    const loop: any = { id: 'loop', type: 'while', config: { condition: 'this', steps: [] } };
    loop.config.steps.push(loop);
    expect(findUnsafeExpressions({ steps: [loop] }).map((v) => v.stepId)).toEqual(['loop']);
  });

  it('applies the limits it is given', () => {
    const steps = [{ id: 'a', type: 'condition', config: { condition: 'variables.n > 3' } }];
    expect(findUnsafeExpressions({ steps }, { maxLength: 5, maxNodes: 100, maxDepth: 10 })[0].reason).toBe('too_long');
  });

  it('does not change the definition', () => {
    const definition = {
      steps: [{ id: 'a', type: 'condition', config: { condition: '${variables.n} > 3 || this', thenSteps: [note()] } }],
    };
    const before = JSON.stringify(definition);
    findUnsafeExpressions(definition);
    expect(JSON.stringify(definition)).toBe(before);
  });
});

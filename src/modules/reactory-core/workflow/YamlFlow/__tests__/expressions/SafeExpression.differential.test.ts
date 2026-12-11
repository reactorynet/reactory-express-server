/**
 * Differential test: every `condition`, `while` and `for_each` expression in
 * the shipped YAML definitions, evaluated by the trusted evaluator
 * (`new Function`) and by the safe evaluator a restricted definition uses, on
 * the same data. The builder is where both run, so both are called through
 * `evaluateYamlExpression`, with the builder's bindings.
 *
 * Results are compared as the step uses them: a condition by its truth value,
 * `for_each` items by the array iterated. Each expression is evaluated on many
 * data sets built from the paths it reads: every path missing, and every
 * path set to each of a list of values (including the literals the
 * expression compares against), alone and in combination.
 *
 * Every expression must give the same result under both, except those listed
 * in EXPECTED_DIFFERENCES, each with its reason.
 */

import * as fs from 'fs';
import * as path from 'path';
import { evaluateYamlExpression } from '../../YamlFlowBuilder';
import { YamlFlowParser } from '../../YamlFlowParser';
import { SafeExpressionError } from '../../expressions/SafeExpression';
import { asObject, childStepLists } from '../../validators/StepTrustValidator';
import { findUnsafeExpressions } from '../../validators/ExpressionSafetyValidator';

function yamlFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : yamlFiles(full);
    return /\.ya?ml$/.test(entry.name) ? [full] : [];
  });
}

const coreDir = path.resolve(__dirname, '../../../..');
const workflowsDir = path.join(coreDir, 'workflows');
const SHIPPED = [...yamlFiles(workflowsDir), path.resolve(__dirname, '../../samples/user-onboarding.yaml')];

interface Collected {
  file: string;
  stepId: string;
  kind: 'condition' | 'while' | 'for_each';
  expression: string;
}

function collect(): Collected[] {
  const found: Collected[] = [];
  for (const file of SHIPPED) {
    const parsed = new YamlFlowParser({ validateSchema: false }).parseFromFile(file);
    if (!parsed.success) throw new Error(`${file}: ${parsed.errors.map((e) => e.message).join('; ')}`);
    const relative = path.relative(coreDir, file);
    const visit = (list: unknown, basePath: string) => {
      if (!Array.isArray(list)) return;
      list.forEach((step: any, index) => {
        if (!step || typeof step !== 'object') return;
        const stepPath = `${basePath}[${step.id ?? index}]`;
        const field = step.type === 'for_each' ? 'items' : step.type === 'condition' || step.type === 'while' ? 'condition' : null;
        if (field) {
          for (const holder of [asObject(step.config), asObject(step.inputs)]) {
            const expression = holder?.[field];
            if (typeof expression === 'string') found.push({ file: relative, stepId: step.id, kind: step.type, expression });
          }
        }
        for (const child of childStepLists(step, stepPath)) visit(child.list, child.path);
      });
    };
    visit((parsed.workflow as any).steps, 'steps');
  }
  return found;
}

const ROOTS = ['input', 'inputs', 'variables', 'env', 'steps', 'step', 'stepResults', 'workflow'];
const PATH_PATTERN = new RegExp(`\\b(${ROOTS.join('|')})((?:\\.[A-Za-z_$][\\w$]*)+)`, 'g');

/** The property paths an expression reads, e.g. ['steps', 'build', 'outputs', 'exitCode']. */
function pathsOf(expression: string): string[][] {
  const paths = new Map<string, string[]>();
  for (const match of expression.matchAll(PATH_PATTERN)) {
    const parts = [match[1], ...match[2].slice(1).split('.')];
    paths.set(parts.join('.'), parts);
  }
  return [...paths.values()];
}

/** The literals an expression compares against. */
function literalsOf(expression: string): unknown[] {
  const literals: unknown[] = [];
  for (const match of expression.matchAll(/'([^']*)'|"([^"]*)"|\b(\d+)\b/g)) {
    if (match[3] !== undefined) literals.push(Number(match[3]));
    else literals.push(match[1] ?? match[2]);
  }
  return literals;
}

function emptyData(): any {
  return { inputs: {}, variables: {}, stepResults: {}, env: {}, outputs: {}, __workflow: { id: 'w', name: 'n' } };
}

/** Set a path in builder data, as the builder binds each root. */
function setPath(data: any, parts: string[], value: unknown) {
  const [root, ...rest] = parts;
  let target: any;
  let keys: string[];
  switch (root) {
    case 'input':
    case 'inputs':
      target = data.inputs; keys = rest; break;
    case 'variables':
      target = data.variables; keys = rest; break;
    case 'env':
      target = data.env; keys = rest; break;
    case 'workflow':
      target = data.__workflow; keys = rest; break;
    case 'steps':
      // steps.<id>.<path> reads stepResults[<id>].outputs.<path>
      target = data.stepResults; keys = [rest[0], 'outputs', ...rest.slice(1)]; break;
    case 'stepResults':
      target = data.stepResults; keys = rest; break;
    case 'step':
      // Not bound by the builder. Set where ConditionStep would read it, so the
      // data is there if either evaluator ever looks.
      target = data.stepResults; keys = rest; break;
    default:
      return;
  }
  for (const key of keys.slice(0, -1)) {
    if (!target[key] || typeof target[key] !== 'object') target[key] = {};
    target = target[key];
  }
  if (keys.length > 0) target[keys[keys.length - 1]] = value;
}

const BASE_VALUES: unknown[] = [0, 1, 2, -1, true, false, 'true', 'false', '', 'x', null, [], ['a'], {}, '{"healthy":true}'];
const ABSENT = Symbol('absent');

/** Data sets for one expression: all paths absent, each value everywhere, and small combinations. */
function dataSetsFor(expression: string): any[] {
  const paths = pathsOf(expression);
  const values = [...BASE_VALUES, ...literalsOf(expression)];
  const sets: any[] = [emptyData()];
  for (const value of values) {
    const data = emptyData();
    for (const p of paths) setPath(data, p, value);
    sets.push(data);
  }
  if (paths.length > 0 && paths.length <= 3) {
    const choices: unknown[] = [ABSENT, 0, 1, true, 'true', ...literalsOf(expression)];
    const combine = (index: number, assignment: unknown[]) => {
      if (index === paths.length) {
        const data = emptyData();
        paths.forEach((p, i) => {
          if (assignment[i] !== ABSENT) setPath(data, p, assignment[i]);
        });
        sets.push(data);
        return;
      }
      for (const choice of choices) combine(index + 1, [...assignment, choice]);
    };
    combine(0, []);
  }
  return sets;
}

type Outcome = { refused: string } | { value: unknown };

/** The result as the step uses it. */
function outcome(kind: Collected['kind'], evaluate: () => unknown): Outcome {
  try {
    const value = evaluate();
    if (kind === 'for_each') return { value: Array.isArray(value) ? value : [] };
    return { value: Boolean(value) };
  } catch (err) {
    if (err instanceof SafeExpressionError) return { refused: err.reason };
    throw err;
  }
}

/**
 * Expressions whose results differ, and why. Every other shipped expression
 * gives the same result under both evaluators on every data set.
 */
const EXPECTED_DIFFERENCES: Record<string, string> = {
  'JSON.parse(steps.evaluateHealth.stdout).healthy === true':
    'Refused: `JSON` is not an allowed name. The workflow is a reactory-dev workflow that runs shell commands, so it is trusted and never uses the safe evaluator.',
};

// Not collected: a `condition` field on a step that is not a `condition` step
// (DefaultUserOnboarding has three, on api_call steps). Neither the builder nor
// any step evaluates it; YamlValidator only checks its characters.
//
// The one `${...}` fragment inside a larger condition,
// "${step.checkExistingUser.userExists} !== true", gives false under both:
// trusted because `new Function` cannot parse it, restricted because the
// builder binds no `step` (it does not when trusted either), so the value is
// undefined. Where a fragment reads a bound name the results do differ; the
// engine test shows one.

const collected = collect();

describe('shipped expressions under both evaluators', () => {
  it('finds the shipped expressions', () => {
    expect(collected.length).toBeGreaterThan(40);
    expect(new Set(collected.map((c) => c.kind))).toEqual(new Set(['condition', 'while', 'for_each']));
  });

  it('give the same result on the same data, apart from the listed differences', () => {
    const differences = new Map<string, { file: string; stepId: string; trusted: Outcome; restricted: Outcome; data: any }>();
    for (const item of collected) {
      for (const data of dataSetsFor(item.expression)) {
        const trusted = outcome(item.kind, () => evaluateYamlExpression(item.expression, data, 'trusted'));
        const restricted = outcome(item.kind, () => evaluateYamlExpression(item.expression, data, 'restricted'));
        try {
          expect(restricted).toEqual(trusted);
        } catch {
          if (!differences.has(item.expression)) {
            differences.set(item.expression, { file: item.file, stepId: item.stepId, trusted, restricted, data });
          }
        }
      }
    }
    const unexpected = [...differences.entries()].filter(([expression]) => !EXPECTED_DIFFERENCES[expression]);
    expect(unexpected).toEqual([]);
    expect([...differences.keys()].sort()).toEqual(Object.keys(EXPECTED_DIFFERENCES).sort());
  });

  it('the save-time check refuses exactly the expressions the evaluator refuses', () => {
    const refusedByEvaluator = collected
      .filter((item) => outcome(item.kind, () => evaluateYamlExpression(item.expression, emptyData(), 'restricted')).hasOwnProperty('refused'))
      .map((item) => item.expression);
    const refusedAtSave = SHIPPED.flatMap((file) => {
      const parsed = new YamlFlowParser({ validateSchema: false }).parseFromFile(file);
      return findUnsafeExpressions(parsed.workflow as any).map((v) => v.expression);
    });
    expect(refusedAtSave.sort()).toEqual(refusedByEvaluator.sort());
    expect(refusedAtSave).toEqual(['JSON.parse(steps.evaluateHealth.stdout).healthy === true']);
  });
});

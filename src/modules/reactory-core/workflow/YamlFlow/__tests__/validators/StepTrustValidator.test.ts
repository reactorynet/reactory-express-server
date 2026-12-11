/**
 * Save-time trust validator.
 *
 * A restricted definition may hold only safe steps, wherever they are nested; a
 * trusted definition may hold anything. Every shipped definition is trusted and
 * must stay valid.
 */

import * as fs from 'fs';
import * as path from 'path';
import { findStepTrustViolations, STEP_NOT_ALLOWED_CODE } from '../../validators/StepTrustValidator';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { StepExecutionResult } from '../../steps/interfaces/IYamlStep';
import { YamlFlowParser } from '../../YamlFlowParser';

class ModuleStep extends BaseYamlStep {
  public readonly stepType = 'module_step';

  protected async executeStep(): Promise<StepExecutionResult> {
    return { success: true, outputs: {}, metadata: {} };
  }
}

const registry = new YamlStepRegistry();

const shell = (id = 'shell') => ({ id, type: 'cli_command', config: { command: 'true' } });
const note = (id = 'note') => ({ id, type: 'log', config: { message: 'hello' } });

function def(steps: any[]) {
  return { nameSpace: 'test', name: 'trust', version: '1.0.0', steps };
}

function violationsOf(steps: any[]) {
  return findStepTrustViolations(def(steps), 'restricted', registry);
}

describe('findStepTrustViolations', () => {
  it('exports a stable error code for callers to report', () => {
    expect(STEP_NOT_ALLOWED_CODE).toBe('STEP_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW');
  });

  it('accepts anything in a trusted definition', () => {
    expect(findStepTrustViolations(def([shell(), note()]), 'trusted', registry)).toEqual([]);
  });

  it('accepts a restricted definition that holds only safe steps, including safe containers', () => {
    const steps = [
      note('a'),
      { id: 'vars', type: 'set_variable', config: { action: 'set', key: 'k', value: 'v' } },
      {
        id: 'fan',
        type: 'parallel',
        config: { branches: [{ name: 'one', steps: [note('b')] }, { name: 'two', steps: [note('c')] }] },
      },
      { id: 'tx', type: 'saga', config: { steps: [note('d')], compensate: [note('e')] } },
    ];
    expect(violationsOf(steps)).toEqual([]);
  });

  it('lists a privileged step at the top level', () => {
    const violations = violationsOf([note(), shell()]);
    expect(violations).toEqual([
      {
        stepId: 'shell',
        stepType: 'cli_command',
        path: 'steps[shell]',
        reason: 'privileged',
        message:
          'Step "shell" (cli_command) at steps[shell]: the "cli_command" step type is privileged and cannot run in a restricted workflow',
      },
    ]);
  });

  // Each case nests one privileged step somewhere the engine can reach it.
  const nested: Array<[string, any, string]> = [
    [
      'parallel branches',
      { id: 'fan', type: 'parallel', config: { branches: [{ name: 'a', steps: [note()] }, { name: 'b', steps: [shell()] }] } },
      'steps[fan].config.branches[b].steps[shell]',
    ],
    [
      'saga body',
      { id: 'tx', type: 'saga', config: { steps: [shell()] } },
      'steps[tx].config.steps[shell]',
    ],
    [
      'saga compensate',
      { id: 'tx', type: 'saga', config: { steps: [note()], compensate: [shell()] } },
      'steps[tx].config.compensate[shell]',
    ],
    [
      'saga compensateSteps',
      { id: 'tx', type: 'saga', config: { steps: [note()], compensateSteps: [shell()] } },
      'steps[tx].config.compensateSteps[shell]',
    ],
    [
      'step.steps (off-spec nesting)',
      { id: 'tx', type: 'saga', steps: [shell()] },
      'steps[tx].steps[shell]',
    ],
    [
      'inputs given as an object',
      { id: 'fan', type: 'parallel', inputs: { branches: [{ name: 'x', steps: [shell()] }] } },
      'steps[fan].inputs.branches[x].steps[shell]',
    ],
    [
      'inputs given as the designer JSON string',
      { id: 'tx', type: 'saga', inputs: JSON.stringify({ steps: [shell()] }) },
      'steps[tx].inputs.steps[shell]',
    ],
    [
      'a branch without a name',
      { id: 'fan', type: 'parallel', config: { branches: [{ steps: [shell()] }] } },
      'steps[fan].config.branches[0].steps[shell]',
    ],
  ];

  it.each(nested)('finds a privileged step nested in %s', (_label, container, expectedPath) => {
    const violations = violationsOf([container]);
    expect(violations.map((v) => v.path)).toEqual([expectedPath]);
    expect(violations[0]).toMatchObject({ stepId: 'shell', stepType: 'cli_command', reason: 'privileged' });
  });

  // Branching and loop containers are safe: only the privileged step they hold is listed.
  const branchingContainers: Array<[string, any, string[]]> = [
    [
      'condition then branch',
      { id: 'check', type: 'condition', config: { condition: 'true', thenSteps: [shell()] } },
      ['steps[check].config.thenSteps[shell]'],
    ],
    [
      'condition else branch',
      { id: 'check', type: 'condition', config: { condition: 'true', thenSteps: [note()], elseSteps: [shell()] } },
      ['steps[check].config.elseSteps[shell]'],
    ],
    [
      'for_each body',
      { id: 'loop', type: 'for_each', config: { items: [1, 2], steps: [shell()] } },
      ['steps[loop].config.steps[shell]'],
    ],
    [
      'while body',
      { id: 'spin', type: 'while', config: { condition: 'false', steps: [shell()] } },
      ['steps[spin].config.steps[shell]'],
    ],
  ];

  it.each(branchingContainers)('lists only the privileged step nested in a %s', (_label, container, paths) => {
    expect(violationsOf([container]).map((v) => v.path)).toEqual(paths);
  });

  it('still lists wait_event, which stays privileged', () => {
    const waits = { id: 'wait', type: 'wait_event', config: { eventName: 'go' } };
    expect(violationsOf([waits]).map((v) => v.path)).toEqual(['steps[wait]']);
  });

  it('finds a privileged step several containers deep', () => {
    const steps = [
      {
        id: 'outer',
        type: 'parallel',
        config: {
          branches: [
            {
              name: 'left',
              steps: [
                {
                  id: 'tx',
                  type: 'saga',
                  config: {
                    steps: [
                      { id: 'inner', type: 'parallel', config: { branches: [{ name: 'deep', steps: [note(), shell('deepest')] }] } },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    ];
    expect(violationsOf(steps).map((v) => v.path)).toEqual([
      'steps[outer].config.branches[left].steps[tx].config.steps[inner].config.branches[deep].steps[deepest]',
    ]);
  });

  it('lists every privileged step, not just the first', () => {
    const steps = [shell('one'), note(), { id: 'q', type: 'mongo_query', config: {} }, { id: 's', type: 'service_invoke', config: {} }];
    expect(violationsOf(steps).map((v) => `${v.stepId}:${v.stepType}`)).toEqual([
      'one:cli_command',
      'q:mongo_query',
      's:service_invoke',
    ]);
  });

  it('lists a disabled privileged step', () => {
    expect(violationsOf([{ ...shell(), enabled: false }]).map((v) => v.stepId)).toEqual(['shell']);
  });

  it('lists a step type that is not registered', () => {
    const violations = violationsOf([{ id: 'odd', type: 'no_such_step', config: {} }]);
    expect(violations).toEqual([
      expect.objectContaining({
        stepId: 'odd',
        reason: 'unregistered',
        message: expect.stringContaining('the "no_such_step" step type is not registered'),
      }),
    ]);
  });

  it('ignores a step with no type, which the engine never runs', () => {
    expect(violationsOf([{ id: 'blank' }, { id: 'empty', type: '' }])).toEqual([]);
  });

  it('uses the path when a step has no id', () => {
    const violations = violationsOf([note(), { type: 'cli_command', config: {} }]);
    expect(violations).toEqual([expect.objectContaining({ stepId: 'steps[1]', path: 'steps[1]' })]);
  });

  it('follows the registry for module steps: privileged by default, allowed once registered safe', () => {
    const local = new YamlStepRegistry();
    local.registerStep('module_closed', ModuleStep as any, {}, undefined, 'module');
    local.registerStep('module_open', ModuleStep as any, { trust: 'safe' }, undefined, 'module');
    const violations = findStepTrustViolations(
      def([{ id: 'a', type: 'module_closed' }, { id: 'b', type: 'module_open' }]),
      'restricted',
      local,
    );
    expect(violations.map((v) => v.stepId)).toEqual(['a']);
  });

  it('does not change the definition it reads', () => {
    const definition = def([{ id: 'tx', type: 'saga', inputs: JSON.stringify({ steps: [shell()] }), config: { steps: [note()] } }]);
    const before = JSON.stringify(definition);
    findStepTrustViolations(definition, 'restricted', registry);
    expect(JSON.stringify(definition)).toBe(before);
  });

  it('terminates on a definition whose nodes refer back to their ancestors', () => {
    const loop: any = { id: 'tx', type: 'saga', config: { steps: [] as any[] } };
    loop.config.steps.push(loop, shell());
    expect(violationsOf([loop]).map((v) => v.path)).toEqual(['steps[tx].config.steps[shell]']);
  });

  it('copes with a definition that has no steps', () => {
    expect(findStepTrustViolations({}, 'restricted', registry)).toEqual([]);
    expect(findStepTrustViolations(null, 'restricted', registry)).toEqual([]);
    expect(findStepTrustViolations({ steps: 'nope' } as any, 'restricted', registry)).toEqual([]);
  });

  it('rejects an unknown tier instead of guessing', () => {
    expect(() => findStepTrustViolations(def([note()]), 'admin' as any, registry)).toThrow(/Unknown workflow trust tier/);
  });
});

describe('shipped workflow definitions', () => {
  const workflowsDir = path.resolve(__dirname, '../../../../workflows');

  function yamlFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : yamlFiles(full);
      return /\.ya?ml$/.test(entry.name) ? [full] : [];
    });
  }

  const files = yamlFiles(workflowsDir);

  it('finds the shipped definitions', () => {
    expect(files.length).toBeGreaterThan(30);
  });

  it.each(files.map((f) => [path.relative(workflowsDir, f), f]))('%s is valid as trusted', (_name, file) => {
    const parsed = new YamlFlowParser({ validateSchema: false }).parseFromFile(file);
    expect(parsed.success).toBe(true);
    expect(findStepTrustViolations(parsed.workflow as any, 'trusted', registry)).toEqual([]);
  });
});

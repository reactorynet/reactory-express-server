/**
 * WP-12: the save-time secret reference check, and which steps accept secrets.
 */
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { StepExecutionContext, StepExecutionResult } from '../../steps/interfaces/IYamlStep';
import { findSecretReferenceViolations } from '../../validators/SecretReferenceValidator';
import { YamlValidator } from '../../validators/YamlValidator';

const registry = new YamlStepRegistry();

const call = (id: string, header = '${secrets.api.token}') => ({
  id,
  type: 'api_call',
  config: { url: 'https://example.test/x', headers: { Authorization: `Bearer ${header}` } },
});

describe('which steps accept secrets', () => {
  it('only api_call, service_invoke and the graphql steps, among the core steps', () => {
    const accepting = registry.getRegisteredSteps().filter((type) => registry.acceptsSecrets(type));
    expect(accepting).toEqual(['api_call', 'graphql', 'graphql_mutate', 'graphql_query', 'service_invoke']);
  });

  it('an unknown type and a step registered without the option do not', () => {
    class ModuleStep extends BaseYamlStep {
      public readonly stepType = 'module_step';
      protected async executeStep(_context: StepExecutionContext): Promise<StepExecutionResult> {
        return { success: true, outputs: {} } as any;
      }
    }
    const local = new YamlStepRegistry();
    local.registerStep('module_step', ModuleStep as any, { trust: 'safe' }, undefined, 'module');
    local.registerStep('truthy_step', ModuleStep as any, { acceptsSecrets: 'yes' as any }, undefined, 'module');
    expect(local.acceptsSecrets('module_step')).toBe(false);
    expect(local.acceptsSecrets('truthy_step')).toBe(false);
    expect(local.acceptsSecrets('nope')).toBe(false);
    expect(local.getStepMetadata('module_step').acceptsSecrets).toBe(false);
  });

  it('the step catalog says so', () => {
    const catalog = registry.getStepCatalog();
    expect(catalog.find((entry) => entry.stepType === 'api_call')?.acceptsSecrets).toBe(true);
    expect(catalog.find((entry) => entry.stepType === 'log')?.acceptsSecrets).toBe(false);
  });
});

describe('findSecretReferenceViolations', () => {
  it('accepts declared references in steps that take secrets', () => {
    const definition = {
      secrets: [{ name: 'api.token', description: 'API token', required: true }, { name: 'unused' }],
      steps: [call('a'), { id: 'svc', type: 'service_invoke', config: { service: 's', method: 'm', params: { t: '${secrets.api.token}' } } }],
    };
    expect(findSecretReferenceViolations(definition, registry)).toEqual([]);
  });

  it('reports a step that does not accept secrets, an undeclared name and a malformed reference, with step ids, at any depth', () => {
    const definition = {
      secrets: [{ name: 'api.token' }],
      steps: [
        {
          id: 'loop',
          type: 'for_each',
          config: {
            items: '${variables.list}',
            steps: [
              {
                id: 'branch',
                type: 'condition',
                config: {
                  condition: 'true',
                  thenSteps: [{ id: 'leak', type: 'log', config: { message: 'value ${secrets.api.token}' } }],
                  elseSteps: [call('nested-undeclared', '${secrets.other}')],
                },
              },
            ],
          },
        },
        {
          id: 'fanout',
          type: 'parallel',
          config: {
            branches: [{ id: 'b1', steps: [{ id: 'designer', type: 'api_call', inputs: JSON.stringify({ url: 'x', headers: { A: '${secrets.}' } }) }] }],
          },
        },
      ],
    };

    const violations = findSecretReferenceViolations(definition, registry);
    expect(violations.map(({ stepId, stepType, reason, name, reference }) => ({ stepId, stepType, reason, name, reference }))).toEqual([
      { stepId: 'leak', stepType: 'log', reason: 'not_accepted', name: 'api.token', reference: undefined },
      { stepId: 'nested-undeclared', stepType: 'api_call', reason: 'undeclared', name: 'other', reference: undefined },
      { stepId: 'designer', stepType: 'api_call', reason: 'malformed', name: undefined, reference: 'secrets.' },
    ]);
    expect(violations[0].path).toBe('steps[loop].config.steps[branch].config.thenSteps[leak]');
    expect(violations[0].message).toMatch(/Step "leak" \(log\) at steps\[loop\]\.config\.steps\[branch\]\.config\.thenSteps\[leak\]: the "log" step type does not accept secrets/);
    expect(violations[2].path).toBe('steps[fanout].config.branches[b1].steps[designer]');
  });

  it('reports a reference in a step that neither accepts nor declares it twice', () => {
    const definition = { steps: [{ id: 'note', type: 'set_variable', config: { action: 'set', key: 'k', value: '${secrets.X}' } }] };
    expect(findSecretReferenceViolations(definition, registry).map((v) => v.reason)).toEqual(['not_accepted', 'undeclared']);
  });

  it('reports secrets used in a condition, loop or event key expression', () => {
    const definition = {
      steps: [
        { id: 'c', type: 'condition', config: { condition: "secrets.A === 'x'", thenSteps: [] as any[] } },
        { id: 'w', type: 'while', config: { condition: '!!secrets["A"]', steps: [] as any[] } },
        { id: 'f', type: 'for_each', config: { items: 'secrets.list', steps: [] as any[] } },
        { id: 'e', type: 'wait_event', config: { eventName: 'x', eventKey: 'secrets.A' } },
        { id: 'ok', type: 'condition', config: { condition: 'steps.secrets.ok === true', thenSteps: [] as any[] } },
      ],
    };
    expect(findSecretReferenceViolations(definition, registry).map((v) => [v.stepId, v.reason])).toEqual([
      ['c', 'not_accepted'],
      ['w', 'not_accepted'],
      ['f', 'not_accepted'],
      ['e', 'not_accepted'],
    ]);
  });

  it('reports problems in the declaration block', () => {
    const definition = {
      secrets: [
        { name: 'ok' },
        { name: 'ok' },
        { name: 'bad name' },
        'text',
        { name: 'typed', description: 5, required: 'yes' },
        { name: 'valued', value: 'should-not-be-here' },
      ],
      steps: [] as any[],
    };
    const violations = findSecretReferenceViolations(definition, registry);
    expect(violations.every((v) => v.reason === 'invalid_declaration' && v.stepId === '')).toBe(true);
    expect(violations.map((v) => v.path)).toEqual(['secrets[1]', 'secrets[2]', 'secrets[3]', 'secrets[4]', 'secrets[4]', 'secrets[5]']);
    expect(violations[5].message).toMatch(/unknown fields: value/);
    expect(violations[5].message).not.toContain('should-not-be-here');
    expect(findSecretReferenceViolations({ secrets: 'x', steps: [] as any[] }, registry).map((v) => v.path)).toEqual(['secrets']);
  });

  it('does not loop on a step that contains itself', () => {
    const step: any = { id: 'self', type: 'for_each', config: { items: '[]', steps: [] as any[] } };
    step.config.steps.push(step);
    expect(findSecretReferenceViolations({ steps: [step] }, registry)).toEqual([]);
  });

  it('finds nothing in the shipped example workflows', () => {
    const dir = path.resolve(__dirname, '../../../../workflows/examples');
    const files = fs.readdirSync(dir).filter((file) => /\.ya?ml$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const definition = yaml.load(fs.readFileSync(path.join(dir, file), 'utf8')) as any;
      expect([file, findSecretReferenceViolations(definition, registry)]).toEqual([file, []]);
    }
  });
});

describe('the secrets block in the YAML schema', () => {
  const base = {
    nameSpace: 'test',
    name: 'Secrets',
    version: '1.0.0',
    steps: [{ id: 'a', type: 'log', config: { message: 'x' } }],
  };

  it('accepts declarations with a name, a description and required', () => {
    const result = new YamlValidator().validateSchema({
      ...base,
      secrets: [{ name: 'api.token', description: 'API token', required: true }, { name: 'optional_key', required: false }],
    });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('refuses a declaration with a value, a bad name or no name', () => {
    const validator = new YamlValidator();
    expect(validator.validateSchema({ ...base, secrets: [{ name: 'bad name' }] }).valid).toBe(false);
    expect(validator.validateSchema({ ...base, secrets: [{ name: 'ok', value: 'x' }] }).valid).toBe(false);
    expect(validator.validateSchema({ ...base, secrets: [{ description: 'no name' }] }).valid).toBe(false);
  });
});

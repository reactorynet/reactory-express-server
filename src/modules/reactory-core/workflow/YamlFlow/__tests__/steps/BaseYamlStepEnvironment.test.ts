/**
 * `${env.X}` and `${process.env.X}` resolution by trust tier.
 *
 * A trusted (or untiered) run reads the instance env first and falls back to the
 * server's process.env, exactly as before. A restricted run reads the instance
 * env only, through every template form a step can use.
 */

import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { StepExecutionContext, StepExecutionResult } from '../../steps/interfaces/IYamlStep';

class ProbeStep extends BaseYamlStep {
  public readonly stepType = 'probe';

  protected async executeStep(): Promise<StepExecutionResult> {
    return { success: true, outputs: {}, metadata: {} };
  }

  public template(value: string, context: StepExecutionContext): string {
    return this.resolveTemplate(value, context);
  }

  public value(value: any, context: StepExecutionContext): any {
    return this.resolveTemplateValue(value, context);
  }
}

const SERVER_ONLY = 'WP20_TEST_SERVER_ONLY_VALUE';
const SHARED = 'WP20_TEST_SHARED_VALUE';

function makeContext(trustTier: any, env: Record<string, any> = {}): StepExecutionContext {
  return {
    inputs: {},
    workflowInputs: {},
    variables: {},
    env,
    stepResults: {},
    workflow: { id: 't', instanceId: 't', nameSpace: 'test', name: 'probe', version: '1.0.0' },
    logger: { log: jest.fn(), error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
    ...(trustTier === undefined ? {} : { trustTier }),
  } as any;
}

describe('BaseYamlStep environment templates by trust tier', () => {
  const step = new ProbeStep('probe1', {});

  beforeEach(() => {
    process.env[SERVER_ONLY] = 'server-secret';
    process.env[SHARED] = 'from-server';
  });

  afterEach(() => {
    delete process.env[SERVER_ONLY];
    delete process.env[SHARED];
  });

  describe.each([
    ['an untiered run', undefined],
    ['a trusted run', 'trusted'],
  ])('%s (unchanged behaviour)', (_label, tier) => {
    it('falls back to process.env for ${env.X} and ${process.env.X}', () => {
      const context = makeContext(tier);
      expect(step.template(`\${env.${SERVER_ONLY}}`, context)).toBe('server-secret');
      expect(step.template(`\${process.env.${SERVER_ONLY}}`, context)).toBe('server-secret');
      expect(step.value(`\${env.${SERVER_ONLY}}`, context)).toBe('server-secret');
    });

    it('prefers the instance env over process.env', () => {
      const context = makeContext(tier, { [SHARED]: 'from-instance' });
      expect(step.template(`\${env.${SHARED}}`, context)).toBe('from-instance');
    });
  });

  describe('a restricted run', () => {
    const forms: Array<[string, string]> = [
      ['${env.X}', `\${env.${SERVER_ONLY}}`],
      ['${process.env.X}', `\${process.env.${SERVER_ONLY}}`],
      ['${ env.X } with spaces', `\${ env.${SERVER_ONLY} }`],
      ['${ process.env.X } with spaces', `\${  process.env.${SERVER_ONLY}  }`],
      ['an || chain', `\${inputs.missing || env.${SERVER_ONLY}}`],
      ['an || chain with a literal fallback', `\${process.env.${SERVER_ONLY} || 'fallback'}`],
      ['interpolation inside text', `prefix-\${env.${SERVER_ONLY}}-suffix`],
    ];

    it.each(forms)('never reads process.env through %s', (_label, template) => {
      const context = makeContext('restricted');
      expect(step.template(template, context)).not.toContain('server-secret');
      expect(JSON.stringify(step.value(template, context))).not.toContain('server-secret');
    });

    it('leaves an unresolved reference as written, like any other unknown reference', () => {
      const context = makeContext('restricted');
      expect(step.template(`\${env.${SERVER_ONLY}}`, context)).toBe(`\${env.${SERVER_ONLY}}`);
      expect(step.template(`\${process.env.${SERVER_ONLY} || 'fallback'}`, context)).toBe('fallback');
    });

    it('still reads the instance env through both forms', () => {
      const context = makeContext('restricted', { [SHARED]: 'from-instance' });
      expect(step.template(`\${env.${SHARED}}`, context)).toBe('from-instance');
      expect(step.template(`\${process.env.${SHARED}}`, context)).toBe('from-instance');
      expect(step.value(`\${env.${SHARED}}`, context)).toBe('from-instance');
    });

    it('does not reach process.env for a name the instance env lacks', () => {
      const context = makeContext('restricted', { OTHER: 'x' });
      expect(step.template(`\${env.${SHARED}}`, context)).toBe(`\${env.${SHARED}}`);
    });
  });

  it('treats an unknown tier value as restricted', () => {
    const context = makeContext('elevated');
    expect(step.template(`\${env.${SERVER_ONLY}}`, context)).not.toContain('server-secret');
  });
});

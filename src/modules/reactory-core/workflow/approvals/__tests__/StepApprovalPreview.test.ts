/**
 * WP-37: what the approver is shown of a step, and the fingerprint an
 * approval is bound to.
 */
import { canonicalJson, previewStepForApproval, STEP_APPROVAL_VIEW_LIMIT, stepConfiguration } from '../StepApprovalPreview';

const HASH = 'a'.repeat(64);
const data = {
  inputs: { greeting: 'hello', token: { $secret: 'API_TOKEN' }, nested: { list: [1, { $secret: 'OTHER' }] } },
  variables: { target: 'first', count: 3 },
  stepResults: { lookup: { success: true, outputs: { email: 'someone@example.test' } } },
  env: { FROM_RUN: 'run-env-value' },
};

const step = (config: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: 'probe', type: 'custom', config, ...extra });

describe('the approver\'s view of a step', () => {
  it('resolves references to the run\'s inputs, variables and earlier outputs, keeping their types', () => {
    const preview = previewStepForApproval({
      def: step({
        greeting: '${input.greeting}',
        sentence: 'Say ${input.greeting} to ${variables.target}',
        count: '${variables.count}',
        email: '${steps.lookup.outputs.email}',
        fixed: { a: 1, list: ['${variables.target}', 2] },
      }),
      data,
      contentHash: HASH,
    });
    expect(preview.configuration).toEqual({
      greeting: 'hello',
      sentence: 'Say hello to first',
      count: 3,
      email: 'someone@example.test',
      fixed: { a: 1, list: ['first', 2] },
    });
    expect(preview.truncated).toBe(false);
  });

  it('shows a secret the starter passed by name and place, never by value', () => {
    const preview = previewStepForApproval({ def: step({ token: '${input.token}', both: '${input.nested}' }), data, contentHash: HASH });
    expect(preview.configuration).toEqual({ token: { $secret: 'API_TOKEN' }, both: { list: [1, { $secret: 'OTHER' }] } });
  });

  it('shows a secret written in the definition as a reference, and never reads it', () => {
    const preview = previewStepForApproval({ def: step({ token: '${secrets.API_TOKEN}' }), data, contentHash: HASH });
    expect(preview.configuration).toEqual({ token: { $secretReference: 'API_TOKEN' } });
  });

  it('never resolves the environment, the run\'s or the server\'s', () => {
    process.env.WP37_PREVIEW_SERVER_VALUE = 'server-only-value';
    try {
      const preview = previewStepForApproval({
        def: step({ a: '${env.WP37_PREVIEW_SERVER_VALUE}', b: '${process.env.WP37_PREVIEW_SERVER_VALUE}', c: '${env.FROM_RUN}' }),
        data,
        contentHash: HASH,
        trustTier: 'trusted',
      });
      expect(preview.configuration).toEqual({ a: '${env.WP37_PREVIEW_SERVER_VALUE}', b: '${process.env.WP37_PREVIEW_SERVER_VALUE}', c: '${env.FROM_RUN}' });
      expect(JSON.stringify(preview)).not.toContain('server-only-value');
      expect(JSON.stringify(preview)).not.toContain('run-env-value');
    } finally {
      delete process.env.WP37_PREVIEW_SERVER_VALUE;
    }
  });

  it('merges the step\'s inputs and config as the step body does (config wins; inputs may be JSON text)', () => {
    expect(stepConfiguration({ inputs: '{"a":1,"b":2}', config: { b: 3 } })).toEqual({ a: 1, b: 3 });
    expect(stepConfiguration({ inputs: 'not json', config: { b: 3 } })).toEqual({ b: 3 });
  });

  it('cuts a configuration that is too large to show, and marks it', () => {
    const big = 'x'.repeat(STEP_APPROVAL_VIEW_LIMIT + 10);
    const preview = previewStepForApproval({ def: step({ big }), data, contentHash: HASH });
    expect(preview.truncated).toBe(true);
    expect(typeof preview.configuration).toBe('string');
    expect((preview.configuration as string).length).toBeLessThanOrEqual(STEP_APPROVAL_VIEW_LIMIT + 1);
  });

  it('does not change the run\'s data', () => {
    const copy = JSON.parse(JSON.stringify(data));
    previewStepForApproval({ def: step({ token: '${input.token}', t: '${variables.target}' }), data, contentHash: HASH });
    expect(data).toEqual(copy);
  });
});

describe('the fingerprint', () => {
  const base = { def: step({ greeting: '${input.greeting}', b: 1, a: 2 }), data, contentHash: HASH };
  const fingerprint = (args: any) => previewStepForApproval(args).fingerprint;

  it('is the same for the same content, step and resolved configuration, whatever the key order', () => {
    expect(fingerprint(base)).toBe(fingerprint({ ...base, def: step({ a: 2, b: 1, greeting: '${input.greeting}' }) }));
    expect(canonicalJson({ b: 1, a: { d: 1, c: 2 } })).toBe(canonicalJson({ a: { c: 2, d: 1 }, b: 1 }));
  });

  it('changes with what the references resolve to', () => {
    expect(fingerprint(base)).not.toBe(fingerprint({ ...base, data: { ...data, inputs: { ...data.inputs, greeting: 'goodbye' } } }));
  });

  it('changes with the version\'s content, the step id and the step type', () => {
    expect(fingerprint(base)).not.toBe(fingerprint({ ...base, contentHash: 'b'.repeat(64) }));
    expect(fingerprint(base)).not.toBe(fingerprint({ ...base, def: { ...base.def, id: 'other' } }));
    expect(fingerprint(base)).not.toBe(fingerprint({ ...base, def: { ...base.def, type: 'graphql' } }));
  });

  it('binds a secret by name and place, not by value', () => {
    const withMarker = (name: string) => ({ ...base, def: step({ token: '${input.token}' }), data: { ...data, inputs: { ...data.inputs, token: { $secret: name } } } });
    expect(fingerprint(withMarker('API_TOKEN'))).toBe(fingerprint(withMarker('API_TOKEN')));
    expect(fingerprint(withMarker('API_TOKEN'))).not.toBe(fingerprint(withMarker('OTHER_TOKEN')));
  });
});

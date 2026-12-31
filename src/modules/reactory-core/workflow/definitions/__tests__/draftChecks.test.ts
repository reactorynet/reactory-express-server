/**
 * WP-32: the checks a draft goes through on save and before publish, and the
 * per-client limits for authors who are not workflow administrators.
 */
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { YamlStepRegistry } from '../../YamlFlow/steps/registry/YamlStepRegistry';
import { RESTRICTED_REGEX_MAX_PATTERN_LENGTH } from '../../YamlFlow/policy/RestrictedLimits';
import { STEP_NOT_ALLOWED_CODE } from '../../YamlFlow/validators/StepTrustValidator';
import { EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE } from '../../YamlFlow/validators/ExpressionSafetyValidator';
import { SECRET_REFERENCE_INVALID_CODE } from '../../YamlFlow/validators/SecretReferenceValidator';
import {
  DRAFT_PROBLEM_CODES,
  checkWorkflowDraft,
  countDefinitionSteps,
  declaredSecrets,
} from '../draftChecks';
import {
  DEFAULT_DEFINITION_LIMITS,
  DEFINITION_LIMITS_SETTING_NAME,
  definitionSourceBytes,
  normaliseDefinitionLimits,
  readClientDefinitionLimits,
} from '../definitionLimits';
import { privilegedYaml, refusedExpressionYaml, safeYaml, secretYaml } from './support/runnerScenarios';

const OWNER = 'a40000000000000000000001';
const record = (yaml: string) => ({
  nameSpace: `user-${OWNER}`,
  name: 'Draft',
  yaml,
  ownerId: OWNER,
  clientId: 'ca4000000000000000000000',
  clientKey: 'client-a',
}) as any;

describe('checkWorkflowDraft', () => {
  const steps = new YamlStepRegistry();
  const check = (yaml: string, maxSteps: number | null = null) => checkWorkflowDraft({ record: record(yaml), steps, maxSteps });

  it('passes a draft of safe steps, whatever namespace, name and version its YAML names', () => {
    const result = check(safeYaml());
    expect(result).toMatchObject({ ok: true, problems: [], stepCount: 1, secrets: [] });
  });

  it.each([
    ['a privileged step', privilegedYaml, STEP_NOT_ALLOWED_CODE],
    ['an expression the safe evaluator refuses', refusedExpressionYaml, EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE],
    ['a secret in a step that cannot take one', secretYaml, SECRET_REFERENCE_INVALID_CODE],
  ])('reports %s, as the runner would', (_label, yaml, code) => {
    const result = check(yaml);
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.code)).toContain(code);
  });

  it('reports YAML that does not parse, and YAML that is not a mapping', () => {
    expect(check('steps: [unclosed').problems[0].code).toBe(DRAFT_PROBLEM_CODES.YAML_PARSE_ERROR);
    expect(check('- just\n- a list\n').problems[0].code).toBe(DRAFT_PROBLEM_CODES.NOT_A_WORKFLOW);
    expect(check('').problems[0].code).toBe(DRAFT_PROBLEM_CODES.NOT_A_WORKFLOW);
  });

  it('reports a schema problem as an invalid definition', () => {
    const result = check('steps: []\n');
    expect(result.ok).toBe(false);
    expect(result.problems[0].code).toBe('USER_WORKFLOW_INVALID_DEFINITION');
  });

  it('counts nested steps against the step limit', () => {
    const nested = `steps:
  - id: branch
    type: parallel
    config:
      branches:
        - id: left
          steps:
            - id: a
              type: log
              config: { message: a }
        - id: right
          steps:
            - id: b
              type: log
              config: { message: b }
`;
    expect(countDefinitionSteps(require('yaml').parse(nested))).toBe(3);
    expect(check(nested, 3).problems.map((problem) => problem.code)).not.toContain(DRAFT_PROBLEM_CODES.TOO_MANY_STEPS);
    expect(check(nested, 2).problems).toContainEqual(expect.objectContaining({
      code: DRAFT_PROBLEM_CODES.TOO_MANY_STEPS,
      message: 'The definition has 3 steps; the limit is 2',
    }));
  });

  describe('secrets and the people a workflow is shared with (WP-35)', () => {
    const call = (header: string, extra = '') => `${extra}steps:
  - id: send
    type: api_call
    config:
      url: https://api.example.com/hook
      method: POST
      headers:
        X-Api-Token: ${header}
`;

    it.each([
      ['an input default', `inputs:\n  token:\n    type: object\n    default:\n      $secret: svc.token\n`, '\${input.token}', 'inputs.token.default'],
    ])('stops a publish when a secret marker is written in %s', (_label, extra, header, path) => {
      const result = check(call(header, extra));
      expect(result.ok).toBe(false);
      expect(result.problems).toEqual([expect.objectContaining({ code: 'SECRET_MARKER_IN_DEFINITION', path })]);
    });

    it('stops a publish when a secret marker is written in a step\'s configuration', () => {
      const yaml = `steps:
  - id: keep
    type: set_variable
    config:
      action: set
      key: token
      value:
        $secret: svc.token
`;
      expect(check(yaml).problems).toEqual([expect.objectContaining({
        code: 'SECRET_MARKER_IN_DEFINITION', stepId: 'keep', path: 'steps[keep].config.value',
      })]);
    });

    it('finds a marker in the JSON text the designer stores for a step\'s inputs', () => {
      const yaml = `steps:
  - id: launch
    type: invoke_workflow
    inputs: '{"workflowId":"test.Open@1.0.0","input":{"token":{"$secret":"svc.token"}}}'
`;
      expect(check(yaml).problems).toEqual([expect.objectContaining({ code: 'SECRET_MARKER_IN_DEFINITION', stepId: 'launch' })]);
    });

    it('warns, without stopping a publish, that a written reference resolves only for the owner', () => {
      const result = check(call('\${secrets.svc.token}', 'secrets:\n  - name: svc.token\n'));
      expect(result.ok).toBe(true);
      expect(result.warnings).toContainEqual(expect.objectContaining({
        code: 'SECRET_REFERENCE_OWNER_ONLY',
        stepId: 'send',
        message: expect.stringMatching(/resolves only in runs you start yourself/),
      }));
    });
  });

  describe('what a run by someone other than the owner may start (WP-35)', () => {
    const header = 'nameSpace: x\nname: x\nversion: 1.0.0\n';
    const invoking = (config: string) => `${header}steps:\n  - id: launch\n    type: invoke_workflow\n    config:\n${config}`;

    it.each([
      ['metadata.security', 'metadata:\n  security:\n    startFromSharedRuns: true\n', 'metadata.security.startFromSharedRuns'],
      ['metadata', 'metadata:\n  startFromSharedRuns: false\n', 'metadata.startFromSharedRuns'],
      ['the top level', 'startFromSharedRuns: yes\n', 'startFromSharedRuns'],
    ])('stops a publish when the draft names the operator\'s mark in %s', (_where, mark, path) => {
      const result = check(`${header}${mark}steps:\n  - id: a\n    type: log\n    config:\n      message: hi\n`);
      expect(result.ok).toBe(false);
      expect(result.problems).toContainEqual(expect.objectContaining({
        code: DRAFT_PROBLEM_CODES.SHARED_RUN_START_MARK_IN_DEFINITION,
        path,
        message: expect.stringMatching(/operator's mark for platform workflows/),
      }));
    });

    it('warns about a literal target the lookup says a shared run may not start, and about nothing else', () => {
      const lookup = jest.fn((workflowId: string) => workflowId === 'test.Marked@1.0.0');
      const yaml = invoking('      workflowId: test.Open@1.0.0\n')
        + '  - id: marked\n    type: invoke_workflow\n    config:\n      workflowId: test.Marked@1.0.0\n'
        + '  - id: templated\n    type: invoke_workflow\n    config:\n      workflowId: ${input.target}\n';
      const result = checkWorkflowDraft({ record: record(yaml), steps, invokeTargetStartsInSharedRuns: lookup });
      expect(result.ok).toBe(true);
      expect(result.warnings.filter((w) => w.code === 'INVOKE_TARGET_OWNER_ONLY')).toEqual([
        expect.objectContaining({ stepId: 'launch', path: 'steps[launch]', message: expect.stringMatching(/test\.Open@1\.0\.0 starts only in runs you start yourself/) }),
      ]);
      expect(lookup.mock.calls.map((call) => call[0])).toEqual(['test.Open@1.0.0', 'test.Marked@1.0.0']);
      // Without a lookup there is no such warning.
      expect(check(yaml).warnings.filter((w) => w.code === 'INVOKE_TARGET_OWNER_ONLY')).toEqual([]);
    });
  });

  describe('retryOnErrors patterns (WP-36)', () => {
    const header = 'nameSpace: x\nname: x\nversion: 1.0.0\n';
    const long = `/${'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1)}/`;
    const atLimit = `/${'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH)}/`;
    const logStep = (id: string, extra = '') => `  - id: ${id}\n    type: log\n    config:\n      message: hi\n${extra}`;
    const policy = (indent: string, entries: string[]) =>
      `${indent}retryPolicy:\n${indent}  maxAttempts: 2\n${indent}  retryOnErrors:\n${entries.map((e) => `${indent}    - '${e}'\n`).join('')}`;

    it('stops a publish when a step\'s pattern is over the restricted length limit', () => {
      const yaml = `${header}steps:\n${logStep('first', policy('    ', ['timeout', atLimit, long]))}`;
      const result = check(yaml);
      expect(result.ok).toBe(false);
      expect(result.problems).toEqual([expect.objectContaining({
        code: DRAFT_PROBLEM_CODES.RETRY_PATTERN_TOO_LONG,
        path: 'steps[first].retryPolicy.retryOnErrors[2]',
        stepId: 'first',
        message: expect.stringMatching(new RegExp(`${RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1} characters long; restricted workflows allow at most ${RESTRICTED_REGEX_MAX_PATTERN_LENGTH}`)),
      })]);
    });

    it('stops a publish when metadata.retryPolicy has one, and finds nested steps', () => {
      const yaml = `${header}metadata:\n${policy('  ', [long])}steps:\n`
        + '  - id: loop\n    type: for_each\n    config:\n      items: ${input.list}\n      steps:\n'
        + '        - id: inner\n          type: log\n          config:\n            message: hi\n'
        + policy('          ', [long]);
      const result = check(yaml);
      expect(result.problems.filter((p) => p.code === DRAFT_PROBLEM_CODES.RETRY_PATTERN_TOO_LONG).map((p) => p.path)).toEqual([
        'metadata.retryPolicy.retryOnErrors[0]',
        'steps[loop].config.steps[inner].retryPolicy.retryOnErrors[0]',
      ]);
    });

    it('accepts patterns within the limit and plain text of any length', () => {
      const plain = 'b'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 5);
      const yaml = `${header}metadata:\n${policy('  ', [atLimit, plain])}steps:\n${logStep('first', policy('    ', ['/time(d )?out/i']))}`;
      expect(check(yaml)).toMatchObject({ ok: true, problems: [] });
    });
  });

  it('reads the declared secrets from the YAML', () => {
    expect(declaredSecrets({ secrets: [
      { name: 'a.token', description: 'A' },
      { name: 'b', required: false },
      { name: 'a.token' },
      { name: '' },
    ] })).toEqual([
      { name: 'a.token', description: 'A', required: true },
      { name: 'b', description: null, required: false },
    ]);
  });
});

describe('definition limits', () => {
  it('uses the defaults when the client sets nothing or something malformed', () => {
    expect(DEFAULT_DEFINITION_LIMITS).toEqual({ maxDefinitionsPerUser: 20, maxVersionsPerWorkflow: 10, maxSourceBytes: 262144, maxSteps: 50 });
    expect(readClientDefinitionLimits(null)).toEqual(DEFAULT_DEFINITION_LIMITS);
    expect(normaliseDefinitionLimits({ maxDefinitionsPerUser: 'lots', maxVersionsPerWorkflow: 0, maxSourceBytes: -1, maxSteps: 2.7 }))
      .toEqual({ ...DEFAULT_DEFINITION_LIMITS, maxSteps: 2 });
  });

  it('reads the client setting without creating it', () => {
    const getSetting = jest.fn(() => ({ data: { maxDefinitionsPerUser: '3', maxVersionsPerWorkflow: 1 } }));
    expect(readClientDefinitionLimits({ getSetting })).toEqual({ ...DEFAULT_DEFINITION_LIMITS, maxDefinitionsPerUser: 3, maxVersionsPerWorkflow: 1 });
    expect(getSetting).toHaveBeenCalledWith(DEFINITION_LIMITS_SETTING_NAME, null, false);
  });

  it('measures the source as the UTF-8 bytes of YAML and designer layout', () => {
    expect(definitionSourceBytes('ab', 'é')).toBe(4);
    expect(definitionSourceBytes(undefined, null)).toBe(0);
  });
});

describe('the shipped client configuration', () => {
  it('seeds the limits setting with the defaults', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const settings = require('@reactory/server-core/data/clientConfigs/reactory/settings/settings').default as any[];
    const setting = settings.find((entry) => entry?.name === DEFINITION_LIMITS_SETTING_NAME);
    expect(setting?.data).toEqual(DEFAULT_DEFINITION_LIMITS);
    expect(normaliseDefinitionLimits(setting?.data)).toEqual(DEFAULT_DEFINITION_LIMITS);
  });

  it('offers the author role to the application and declares it in the core module', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const roles = require('@reactory/server-core/data/clientConfigs/reactory/authentication/roles').default as string[];
    expect(roles).toContain('WORKFLOW_AUTHOR');
    const source = require('fs').readFileSync(require('path').join(__dirname, '../../../index.ts'), 'utf8');
    expect(source).toMatch(/'WORKFLOW_AUTHOR',/);
  });
});

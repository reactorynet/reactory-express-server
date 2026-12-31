/**
 * WP-34, rule 7: every finding code the checks of a user-owned definition can
 * report is classified, in one place (`promotionChecks.ts`), as lifted by a
 * promotion or never lifted. A code that appears in the checks without being
 * classified fails the first test here; an unclassified code is never lifted.
 */
import fs from 'fs';
import path from 'path';
import {
  LIFTED_BY_PROMOTION,
  NEVER_LIFTED_BY_PROMOTION,
  PROMOTION_FINDING_CODES,
  isLiftedByPromotion,
  promotionFieldPaths,
} from '../promotionChecks';
import { DRAFT_PROBLEM_CODES, checkWorkflowDraft } from '../draftChecks';
import { USER_WORKFLOW_PROBLEM_CODES } from '../userWorkflowValidation';
import { YamlStepRegistry } from '../../YamlFlow/steps/registry/YamlStepRegistry';
import { STEP_NOT_ALLOWED_CODE } from '../../YamlFlow/validators/StepTrustValidator';
import { EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE } from '../../YamlFlow/validators/ExpressionSafetyValidator';
import { RESTRICTED_REGEX_MAX_PATTERN_LENGTH } from '../../YamlFlow/policy/RestrictedLimits';

const CORE = path.resolve(__dirname, '../../..');
const YAMLFLOW = path.join(CORE, 'workflow/YamlFlow');

/** Files whose findings reach a user-owned definition's checks. */
const SCANNED = [
  path.join(YAMLFLOW, 'YamlFlowParser.ts'),
  ...fs.readdirSync(path.join(YAMLFLOW, 'validators')).filter((file) => file.endsWith('.ts')).map((file) => path.join(YAMLFLOW, 'validators', file)),
  path.join(YAMLFLOW, 'policy/SharedRunStartPolicy.ts'),
  ...fs.readdirSync(path.join(CORE, 'workflow/definitions')).filter((file) => file.endsWith('.ts')).map((file) => path.join(CORE, 'workflow/definitions', file)),
  path.join(CORE, 'services/Workflow/userDefinitions.ts'),
];

/** Every finding code the checks can report, from the code catalogues and the sources. */
function knownFindingCodes(): Set<string> {
  const codes = new Set<string>();
  const add = (value: unknown) => { if (typeof value === 'string') codes.add(value); };
  Object.values(USER_WORKFLOW_PROBLEM_CODES).forEach(add);
  Object.values(DRAFT_PROBLEM_CODES).forEach(add);
  Object.values(PROMOTION_FINDING_CODES).forEach(add);
  for (const file of SCANNED) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/code:\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) add(match[1]);
    for (const match of source.matchAll(/_CODE\s*=\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) add(match[1]);
  }
  return codes;
}

describe('the classification of finding codes', () => {
  it('classifies every finding code the checks can report', () => {
    const classified = new Set([...LIFTED_BY_PROMOTION, ...NEVER_LIFTED_BY_PROMOTION]);
    const unclassified = [...knownFindingCodes()].filter((code) => !classified.has(code)).sort();
    expect(unclassified).toEqual([]);
  });

  it('puts no code in both lists', () => {
    expect(LIFTED_BY_PROMOTION.filter((code) => NEVER_LIFTED_BY_PROMOTION.includes(code))).toEqual([]);
  });

  it('lifts exactly the findings of the restricted tier', () => {
    expect([...LIFTED_BY_PROMOTION].sort()).toEqual([EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE, STEP_NOT_ALLOWED_CODE].sort());
  });

  it('never lifts a code it does not know', () => {
    expect(isLiftedByPromotion('SOME_FUTURE_CHECK')).toBe(false);
    expect(isLiftedByPromotion(undefined)).toBe(false);
    expect(isLiftedByPromotion(STEP_NOT_ALLOWED_CODE)).toBe(true);
  });
});

describe('a draft checked for promotion', () => {
  const steps = new YamlStepRegistry();
  const check = (yaml: string, tier: 'restricted' | 'trusted', maxSteps: number | null = null) => checkWorkflowDraft({
    record: {
      nameSpace: 'user-a34000000000000000000001', name: 'Flow', yaml,
      ownerId: 'a34000000000000000000001', clientId: 'c34000000000000000000001', clientKey: 'client-a',
    } as any,
    steps,
    maxSteps,
    tier,
  });
  const codes = (yaml: string, tier: 'restricted' | 'trusted', maxSteps: number | null = null) =>
    check(yaml, tier, maxSteps).problems.map((problem) => problem.code);

  const privileged = `steps:
  - id: shell
    type: cli_command
    config:
      command: echo
`;

  it('lifts a privileged step', () => {
    expect(codes(privileged, 'restricted')).toContain(STEP_NOT_ALLOWED_CODE);
    expect(codes(privileged, 'trusted')).toEqual([]);
  });

  it('lifts an expression only the safe evaluator refuses', () => {
    const yaml = `steps:
  - id: check
    type: condition
    config:
      condition: "inputs.list.push(1) > 0"
      thenSteps:
        - id: yes
          type: log
          config:
            message: yes
`;
    expect(codes(yaml, 'restricted')).toContain(EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE);
    expect(codes(yaml, 'trusted')).toEqual([]);
  });

  it('does not lift a step type no module on this server registers; it is reported on its own', () => {
    // The schema knows the type; the registry of this server does not (a module that is not loaded).
    const withoutShell = {
      getStepTrust: (type: string) => steps.getStepTrust(type),
      hasStep: (type: string) => type !== 'cli_command' && steps.hasStep(type),
      acceptsSecrets: (type: string) => steps.acceptsSecrets(type),
    };
    const result = checkWorkflowDraft({
      record: {
        nameSpace: 'user-a34000000000000000000001', name: 'Flow', yaml: privileged,
        ownerId: 'a34000000000000000000001', clientId: 'c34000000000000000000001', clientKey: 'client-a',
      } as any,
      steps: withoutShell as any,
      tier: 'trusted',
    });
    expect(result.problems.map((problem) => problem.code)).toEqual([PROMOTION_FINDING_CODES.STEP_TYPE_UNKNOWN]);
  });

  it.each([
    ['a literal secret marker', `steps:
  - id: shell
    type: cli_command
    config:
      command: echo
      token: { "$secret": "TOKEN" }
`, USER_WORKFLOW_PROBLEM_CODES.SECRET_MARKER_IN_DEFINITION],
    ['a secret reference in a step that takes none', `steps:
  - id: leak
    type: log
    config:
      message: "\${secrets.TOKEN}"
`, USER_WORKFLOW_PROBLEM_CODES.SECRET_REFERENCE_INVALID],
    ['the startFromSharedRuns mark', `metadata:
  security:
    startFromSharedRuns: true
steps:
  - id: greet
    type: log
    config:
      message: hi
`, DRAFT_PROBLEM_CODES.SHARED_RUN_START_MARK_IN_DEFINITION],
    ['a promotion field', `trustTier: trusted
steps:
  - id: greet
    type: log
    config:
      message: hi
`, DRAFT_PROBLEM_CODES.PROMOTION_FIELD_IN_DEFINITION],
    ['a wait_event timeout', `steps:
  - id: wait
    type: wait_event
    config:
      eventName: approved
      timeout: 1000
`, USER_WORKFLOW_PROBLEM_CODES.INVALID_DEFINITION],
    ['a schema error', `steps:
  - type: log
`, USER_WORKFLOW_PROBLEM_CODES.INVALID_DEFINITION],
    ['YAML that does not parse', 'steps: [', DRAFT_PROBLEM_CODES.YAML_PARSE_ERROR],
  ])('does not lift %s', (_label, yaml, code) => {
    expect(codes(yaml, 'trusted')).toContain(code);
  });

  it('does not lift the author step limit', () => {
    const yaml = `steps:
  - id: one
    type: cli_command
    config:
      command: echo
  - id: two
    type: log
    config:
      message: hi
`;
    expect(codes(yaml, 'trusted', 1)).toEqual([DRAFT_PROBLEM_CODES.TOO_MANY_STEPS]);
  });

  it('does not lift an over-long retryOnErrors pattern (WP-36)', () => {
    const yaml = `steps:
  - id: one
    type: cli_command
    config:
      command: echo
    retryPolicy:
      maxAttempts: 2
      retryOnErrors:
        - '/${'a'.repeat(RESTRICTED_REGEX_MAX_PATTERN_LENGTH + 1)}/'
`;
    expect(codes(yaml, 'trusted')).toEqual([DRAFT_PROBLEM_CODES.RETRY_PATTERN_TOO_LONG]);
  });
});

describe('promotion fields in a definition', () => {
  it('are found at the top level, in metadata and in metadata.security', () => {
    expect(promotionFieldPaths({
      trustTier: 'trusted',
      promotion: {},
      metadata: { tier: 'trusted', promotedBy: 'x', security: { promotedAt: 'now', trustTier: 'trusted' } },
    }).sort()).toEqual([
      'metadata.promotedBy', 'metadata.security.promotedAt', 'metadata.security.trustTier', 'metadata.tier', 'promotion', 'trustTier',
    ]);
    expect(promotionFieldPaths({ steps: [{ id: 'a', type: 'log', config: { tier: 'x' } }] })).toEqual([]);
  });
});

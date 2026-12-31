/**
 * WP-34 scenarios: promotion of a user-owned workflow to the trusted tier,
 * through ReactoryWorkflowService.
 *
 * Run twice: on the in-memory definition model
 * (`ReactoryWorkflowService.userPromotion.test.ts`) and on MongoDB
 * (`ReactoryWorkflowService.userPromotion.mongo.test.ts`). See
 * `userDefinitionHarness.ts` for the world and its callers: Alice and Bob are
 * authors, Carol a user without roles, the workflow administrator of client A,
 * an administrator of client B, and Eve, a user of client B.
 */
import { BadRequestError, InsufficientPermissions, RecordNotFoundError } from '@reactory/server-core/exceptions';
import { STEP_NOT_ALLOWED_CODE } from '../../../../workflow/YamlFlow/validators/StepTrustValidator';
import { SECRET_MARKER_IN_DEFINITION_CODE } from '../../../../workflow/YamlFlow/validators/SharedRunSecretValidator';
import { DRAFT_PROBLEM_CODES } from '../../../../workflow/definitions/draftChecks';
import { PROMOTION_DEFINITION_FIELDS } from '../../../../workflow/definitions/promotionChecks';
import { UserWorkflowDefinitions } from '../../../../workflow/definitions/UserWorkflowDefinitions';
import { isRetiredWorkflowEntry, workflowBuildTier } from '../../../../workflow/definitions/userWorkflowEntry';
import { DEFINITION_AUDIT_ACTIONS } from '../../userDefinitions';
import {
  IUserDefinitionWorld,
  ITestUser,
  ServiceTestRunner,
  createUserDefinitionWorld,
  privilegedYaml,
  safeYaml,
} from './userDefinitionHarness';
import type { IUserDefinitionModelHarness } from './userDefinitionScenarios';

const nsOf = (user: ITestUser) => `user-${user._id}`;

const markerYaml = `steps:
  - id: shell
    type: cli_command
    config:
      command: echo
      token: { "$secret": "TOKEN" }
`;

/** YAML naming a promotion field at the top level, in metadata or in metadata.security. */
const yamlWithField = (field: string, level: 'top' | 'metadata' | 'security'): string => {
  const steps = `steps:
  - id: greet
    type: log
    config:
      message: hi
`;
  if (level === 'top') return `${field}: trusted\n${steps}`;
  if (level === 'metadata') return `metadata:\n  ${field}: trusted\n${steps}`;
  return `metadata:\n  security:\n    ${field}: trusted\n${steps}`;
};

const errorOf = async (promise: Promise<unknown>): Promise<any> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the call to fail');
};

export function describeUserPromotion(title: string, harness: IUserDefinitionModelHarness) {
  describe(title, () => {
    let world: IUserDefinitionWorld;

    beforeEach(async () => {
      await harness.reset();
      world = createUserDefinitionWorld(harness.model());
    });

    afterEach(() => {
      world.stop();
    });

    const as = (user: ITestUser, client = world.clientA) => world.serviceFor(user, client);
    const alice = () => as(world.users.alice);
    const admin = () => as(world.users.wfAdmin);
    const ns = () => nsOf(world.users.alice);
    const registered = (id: string) => world.runner.workflows.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id) as any;

    /** Alice writes a draft; the administrator reads it for review and returns its hash. */
    const draftReviewed = async (yaml = privilegedYaml, name = 'Shell'): Promise<string> => {
      await alice().createUserWorkflow({ name, yaml });
      const reviewed = await admin().getUserWorkflow(ns(), name);
      expect(reviewed.contentHash).toMatch(/^[0-9a-f]{64}$/);
      return reviewed.contentHash as string;
    };

    describe('a workflow administrator of the client', () => {
      it('promotes the draft they reviewed to a new version built trusted', async () => {
        const hash = await draftReviewed();
        const result = await admin().promoteUserWorkflow(ns(), 'Shell', hash, 'Reviewed: echo only');

        expect(result).toMatchObject({
          promoted: true, version: '1.0.0', workflowId: `${ns()}.Shell@1.0.0`, sourceVersion: null,
          registered: true, trustTier: 'TRUSTED', problems: [], removedVersions: [],
        });
        expect(workflowBuildTier(registered(`${ns()}.Shell@1.0.0`))).toBe('trusted');

        const view = result.definition;
        expect(view.trustTier).toBe('RESTRICTED');
        expect(view.versions).toHaveLength(1);
        expect(view.versions[0]).toMatchObject({
          version: '1.0.0', trustTier: 'TRUSTED', contentHash: hash, registration: 'REGISTERED',
          promotion: {
            version: '1.0.0', contentHash: hash, promotedById: world.users.wfAdmin._id, sourceVersion: null,
            note: 'Reviewed: echo only', selfPromotion: false, withdrawnAt: null, holds: true,
          },
        });
      });

      it('is audited with the acting user, the owner, the version, the hash and the sharing at the time', async () => {
        const hash = await draftReviewed();
        expect(world.auditEvents(DEFINITION_AUDIT_ACTIONS.adminRead)).toHaveLength(1);
        await alice().setUserWorkflowAccess(ns(), 'Shell', { visibility: 'SHARED', users: [world.users.dave._id] } as any);
        await admin().promoteUserWorkflow(ns(), 'Shell', hash, null);

        const [event] = world.auditEvents(DEFINITION_AUDIT_ACTIONS.promote);
        expect(event).toMatchObject({
          action: 'workflow_definition.promote',
          actorId: world.users.wfAdmin._id,
          user: world.users.alice._id,
          resourceId: `${ns()}.Shell`,
          metadata: {
            ownerId: world.users.alice._id,
            version: '1.0.0',
            contentHash: hash,
            sourceVersion: null,
            promotedBy: world.users.wfAdmin._id,
            selfPromotion: false,
            sharing: { visibility: 'SHARED', users: [world.users.dave._id] },
          },
        });
      });

      it('may promote a workflow they own; the record and the audit event say so', async () => {
        await admin().createUserWorkflow({ name: 'Mine', yaml: privilegedYaml });
        const adminNs = nsOf(world.users.wfAdmin);
        const { contentHash } = await admin().getUserWorkflow(adminNs, 'Mine');
        const result = await admin().promoteUserWorkflow(adminNs, 'Mine', contentHash as string);
        expect(result.promoted).toBe(true);
        expect(result.definition.versions[0].promotion).toMatchObject({ selfPromotion: true });
        expect(world.auditEvents(DEFINITION_AUDIT_ACTIONS.promote)[0].metadata).toMatchObject({ selfPromotion: true });
      });
    });

    describe('the owner', () => {
      it('cannot publish the same content: the privileged step is refused at publish', async () => {
        await draftReviewed();
        const result = await alice().publishUserWorkflow(ns(), 'Shell');
        expect(result.published).toBe(false);
        expect(result.problems.map((problem: any) => problem.code)).toContain(STEP_NOT_ALLOWED_CODE);
      });

      it('publishes restricted versions after a promotion; the promoted version keeps its tier', async () => {
        const hash = await draftReviewed();
        await admin().promoteUserWorkflow(ns(), 'Shell', hash);
        await alice().saveUserWorkflowDraft(ns(), 'Shell', { yaml: safeYaml('after') });
        const published = await alice().publishUserWorkflow(ns(), 'Shell');

        expect(published.version).toBe('1.0.1');
        const tiers = Object.fromEntries(published.definition.versions.map((v: any) => [v.version, v.trustTier]));
        expect(tiers).toEqual({ '1.0.0': 'TRUSTED', '1.0.1': 'RESTRICTED' });
        expect(workflowBuildTier(registered(`${ns()}.Shell@1.0.1`))).toBe('restricted');
        expect(workflowBuildTier(registered(`${ns()}.Shell@1.0.0`))).toBe('trusted');
      });

      it('keeps the promotion when the sharing changes', async () => {
        const hash = await draftReviewed();
        await admin().promoteUserWorkflow(ns(), 'Shell', hash);
        const shared = await alice().setUserWorkflowAccess(ns(), 'Shell', { visibility: 'SHARED', users: [world.users.dave._id] } as any);
        expect(shared.versions[0]).toMatchObject({ trustTier: 'TRUSTED', registration: 'REGISTERED' });
        expect(workflowBuildTier(registered(`${ns()}.Shell@1.0.0`))).toBe('trusted');
      });
    });

    describe('exact content (rule 1)', () => {
      it('does not promote a draft edited between review and promotion', async () => {
        const hash = await draftReviewed();
        await alice().saveUserWorkflowDraft(ns(), 'Shell', { yaml: privilegedYaml.replace('command: echo', 'command: rm') });

        const error = await errorOf(admin().promoteUserWorkflow(ns(), 'Shell', hash));
        expect(error).toBeInstanceOf(BadRequestError);
        expect(error.meta).toMatchObject({ code: 'PROMOTION_CONTENT_CHANGED' });
        expect((await harness.all()).filter((doc) => doc.version)).toEqual([]);
        expect(world.auditEvents(DEFINITION_AUDIT_ACTIONS.promote)).toEqual([]);
      });

      it('refuses a value that is not a content hash', async () => {
        await draftReviewed();
        await expect(admin().promoteUserWorkflow(ns(), 'Shell', 'latest')).rejects.toBeInstanceOf(BadRequestError);
      });
    });

    describe('who may promote (rule 4)', () => {
      it('not the owner: their author role gives nothing here', async () => {
        const hash = await draftReviewed();
        await expect(alice().promoteUserWorkflow(ns(), 'Shell', hash)).rejects.toBeInstanceOf(InsufficientPermissions);
      });

      it('not another author, a signed-in user without roles, nor anyone of another client; none learns the workflow exists', async () => {
        const hash = await draftReviewed();
        const callers: Array<[ITestUser, any]> = [
          [world.users.bob, world.clientA],
          [world.users.carol, world.clientA],
          [world.users.adminB, world.clientB],
          [world.users.eve, world.clientB],
        ];
        for (const [caller, client] of callers) {
          const existing = await errorOf(as(caller, client).promoteUserWorkflow(ns(), 'Shell', hash));
          const missing = await errorOf(as(caller, client).promoteUserWorkflow(ns(), 'NoSuchFlow', hash));
          expect(existing).toBeInstanceOf(RecordNotFoundError);
          expect(missing).toBeInstanceOf(RecordNotFoundError);
          expect(existing.message.replace('Shell', 'X')).toBe(missing.message.replace('NoSuchFlow', 'X'));
        }
        expect((await harness.all()).filter((doc) => doc.version)).toEqual([]);
      });

      it('nobody but an administrator of its client may withdraw a promotion', async () => {
        const hash = await draftReviewed();
        await admin().promoteUserWorkflow(ns(), 'Shell', hash);
        await expect(alice().withdrawUserWorkflowPromotion(ns(), 'Shell', '1.0.0', 'mine'))
          .rejects.toBeInstanceOf(InsufficientPermissions);
        await expect(as(world.users.bob).withdrawUserWorkflowPromotion(ns(), 'Shell', '1.0.0', 'no'))
          .rejects.toBeInstanceOf(RecordNotFoundError);
        await expect(as(world.users.adminB, world.clientB).withdrawUserWorkflowPromotion(ns(), 'Shell', '1.0.0', 'no'))
          .rejects.toBeInstanceOf(RecordNotFoundError);
      });
    });

    describe('an author cannot write a promotion (rule 6)', () => {
      const cases = PROMOTION_DEFINITION_FIELDS.flatMap((field) =>
        (['top', 'metadata', 'security'] as const).map((level) => [field, level] as const));

      it.each(cases)('%s in YAML (%s) is refused on create', async (field, level) => {
        await expect(alice().createUserWorkflow({ name: 'Forged', yaml: yamlWithField(field, level) }))
          .rejects.toThrow(/set only by a workflow administrator's promotion/);
      });

      it.each(cases)('%s in YAML (%s) is refused on draft save', async (field, level) => {
        await alice().createUserWorkflow({ name: 'Forged', yaml: safeYaml() });
        await expect(alice().saveUserWorkflowDraft(ns(), 'Forged', { yaml: yamlWithField(field, level) }))
          .rejects.toThrow(/set only by a workflow administrator's promotion/);
      });

      it.each(['promotion', 'promotedBy', 'promotedAt', 'trustTier', 'tier'])('%s on the input is refused', async (field) => {
        await expect(alice().createUserWorkflow({ name: 'Forged', yaml: safeYaml(), [field]: 'trusted' } as any))
          .rejects.toThrow(/set by the server/);
        await alice().createUserWorkflow({ name: 'Plain', yaml: safeYaml() }).catch(() => undefined);
        await expect(alice().saveUserWorkflowDraft(ns(), 'Plain', { [field]: 'trusted' } as any))
          .rejects.toThrow(/set by the server/);
      });

      it('a stored draft that holds a promotion field cannot be published', async () => {
        await alice().createUserWorkflow({ name: 'Plain', yaml: safeYaml() });
        // Written past the service, as an older server might have stored it.
        await world.definitions.getStore().saveDraft({ ownerId: world.users.alice._id, name: 'Plain' }, { yaml: yamlWithField('trustTier', 'top') });
        const result = await alice().publishUserWorkflow(ns(), 'Plain');
        expect(result.published).toBe(false);
        expect(result.problems.map((problem: any) => problem.code)).toContain(DRAFT_PROBLEM_CODES.PROMOTION_FIELD_IN_DEFINITION);
      });
    });

    describe('what a promotion lifts (rule 7)', () => {
      it('lifts the privileged step and nothing else: a literal secret marker still stops it', async () => {
        const hash = await draftReviewed(markerYaml, 'Marked');
        const result = await admin().promoteUserWorkflow(ns(), 'Marked', hash);
        expect(result.promoted).toBe(false);
        const codes = result.problems.map((problem: any) => problem.code);
        expect(codes).toContain(SECRET_MARKER_IN_DEFINITION_CODE);
        expect(codes).not.toContain(STEP_NOT_ALLOWED_CODE);
        expect((await harness.all()).filter((doc) => doc.version)).toEqual([]);
      });

      it('keeps the owner\'s author limits', async () => {
        world.setLimits(world.clientA, { maxSteps: 1 });
        const hash = await draftReviewed(`${privilegedYaml}  - id: more
    type: log
    config:
      message: hi
`, 'Long');
        const result = await admin().promoteUserWorkflow(ns(), 'Long', hash);
        expect(result.promoted).toBe(false);
        expect(result.problems.map((problem: any) => problem.code)).toEqual([DRAFT_PROBLEM_CODES.TOO_MANY_STEPS]);
      });

      it('keeps the version limit: the oldest version is retired to make room', async () => {
        world.setLimits(world.clientA, { maxVersionsPerWorkflow: 1 });
        await alice().createUserWorkflow({ name: 'Shell', yaml: safeYaml('first') });
        await alice().publishUserWorkflow(ns(), 'Shell');
        await alice().saveUserWorkflowDraft(ns(), 'Shell', { yaml: privilegedYaml });
        const { contentHash } = await admin().getUserWorkflow(ns(), 'Shell');
        const result = await admin().promoteUserWorkflow(ns(), 'Shell', contentHash as string);
        expect(result).toMatchObject({ promoted: true, version: '1.0.1', removedVersions: ['1.0.0'] });
      });
    });

    describe('withdrawing a promotion (rule 8)', () => {
      it('disables the version for good: it cannot be started, and its owner cannot enable it again', async () => {
        const hash = await draftReviewed();
        await admin().promoteUserWorkflow(ns(), 'Shell', hash);
        const view = await admin().withdrawUserWorkflowPromotion(ns(), 'Shell', '1.0.0', 'Reaches an internal host');

        expect(view.versions[0]).toMatchObject({
          status: 'DISABLED', trustTier: 'RESTRICTED',
          promotion: { withdrawnById: world.users.wfAdmin._id, withdrawalReason: 'Reaches an internal host', holds: false },
        });
        expect(isRetiredWorkflowEntry(registered(`${ns()}.Shell@1.0.0`))).toBe(true);
        await expect(alice().startWorkflow(`${ns()}.Shell@1.0.0`, { input: {} } as any)).rejects.toThrow(/not registered/);
        expect(world.runner.startWorkflow).not.toHaveBeenCalled();

        const error = await errorOf(alice().enableUserWorkflow(ns(), 'Shell', '1.0.0'));
        expect(error).toBeInstanceOf(BadRequestError);
        expect(error.meta).toMatchObject({ code: 'PROMOTION_WITHDRAWN' });
        const all = await alice().enableUserWorkflow(ns(), 'Shell');
        expect(all.versions[0].status).toBe('DISABLED');
        expect(isRetiredWorkflowEntry(registered(`${ns()}.Shell@1.0.0`))).toBe(true);

        const [event] = world.auditEvents(DEFINITION_AUDIT_ACTIONS.withdrawPromotion);
        expect(event).toMatchObject({
          action: 'workflow_definition.promotion_withdraw',
          actorId: world.users.wfAdmin._id,
          user: world.users.alice._id,
          metadata: { version: '1.0.0', contentHash: hash, reason: 'Reaches an internal host', withdrawnBy: world.users.wfAdmin._id },
        });
      });

      it('needs a reason, and a version that was promoted', async () => {
        const hash = await draftReviewed();
        await admin().promoteUserWorkflow(ns(), 'Shell', hash);
        await expect(admin().withdrawUserWorkflowPromotion(ns(), 'Shell', '1.0.0', ' ')).rejects.toBeInstanceOf(BadRequestError);
        await alice().saveUserWorkflowDraft(ns(), 'Shell', { yaml: safeYaml() });
        await alice().publishUserWorkflow(ns(), 'Shell');
        const error = await errorOf(admin().withdrawUserWorkflowPromotion(ns(), 'Shell', '1.0.1', 'not promoted'));
        expect(error.meta).toMatchObject({ code: 'NOT_PROMOTED' });
      });
    });

    describe('another server', () => {
      it('picks up the promoted version, with its tier, through the sync', async () => {
        const hash = await draftReviewed();
        await admin().promoteUserWorkflow(ns(), 'Shell', hash);

        const otherRunner = new ServiceTestRunner();
        const other = new UserWorkflowDefinitions(otherRunner, { model: harness.model(), syncIntervalMs: 0, catalogRoot: null });
        await other.sync({ full: true });
        const entry: any = otherRunner.workflows.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === `${ns()}.Shell@1.0.0`);
        expect(entry).toBeDefined();
        expect(workflowBuildTier(entry)).toBe('trusted');
      });
    });
  });
}

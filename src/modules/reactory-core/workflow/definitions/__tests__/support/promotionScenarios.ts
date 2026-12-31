/**
 * WP-34: promotion in the definition store and the runner's loader, written
 * once and run twice: on the in-memory model (`UserWorkflowDefinitions.test.ts`)
 * and on a real MongoDB (`UserWorkflowDefinitions.mongo.test.ts`).
 *
 * The service rules (who may promote, which checks a promotion lifts) are in
 * `services/Workflow/__tests__/support/userPromotionScenarios.ts`; runs on a
 * real engine host in `WorkflowRunner.promotion.engine.test.ts`.
 */
import mongoose from 'mongoose';
import { STEP_NOT_ALLOWED_CODE } from '../../../YamlFlow/validators/StepTrustValidator';
import { SECRET_MARKER_IN_DEFINITION_CODE } from '../../../YamlFlow/validators/SharedRunSecretValidator';
import { UserWorkflowDefinitions } from '../../UserWorkflowDefinitions';
import { WorkflowDefinitionStoreError, type WorkflowDefinitionRecord } from '../../WorkflowDefinitionStore';
import { isRetiredWorkflowEntry, workflowBuildTier } from '../../userWorkflowEntry';
import { PROMOTION_RECORD_FIELDS, isVerifiedPromotion } from '../../promotion';
import { FakeDefinitionRunner, privilegedYaml, safeYaml } from './runnerScenarios';
import type { StoreHarness, StoreScope } from './storeScenarios';

const hex = () => new mongoose.Types.ObjectId().toHexString();

/** A definition with a literal secret marker: never registered, promoted or not. */
const markerYaml = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: shell
    type: cli_command
    config:
      command: echo
      args:
        token: { "$secret": "TOKEN" }
`;

const storeCode = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WorkflowDefinitionStoreError) return error.code;
    throw error;
  }
  throw new Error('Expected a store error');
};

export const describeWorkflowPromotion = (label: string, getHarness: () => StoreHarness) => {
  describe(label, () => {
    let harness: StoreHarness;
    let tick: number;
    const base = Date.UTC(2026, 11, 30, 9, 0, 0);
    const clock = () => new Date(base + 1000 * tick++);

    let ownerId: string;
    let adminId: string;
    let clientId: string;
    let scope: StoreScope;
    const clientKey = 'promotion-client';

    const loaderFor = (runner = new FakeDefinitionRunner()) =>
      new UserWorkflowDefinitions(runner, { model: harness.model, now: clock, syncIntervalMs: 0, catalogRoot: null });
    const ref = (name = 'Flow') => ({ ownerId, name });
    const idOf = (version: string, name = 'Flow') => `user-${ownerId}.${name}@${version}`;

    const draftWith = async (loader: UserWorkflowDefinitions, yaml: string, name = 'Flow') => {
      const store = loader.getStore();
      if (await store.getDraft(ref(name))) return store.saveDraft(ref(name), { yaml });
      return store.createDraft({ ownerId, clientId, clientKey, name, yaml });
    };

    const promoteDraft = async (loader: UserWorkflowDefinitions, yaml: string, name = 'Flow') => {
      const draft = await draftWith(loader, yaml, name);
      return loader.getStore().promote(ref(name), { contentHash: String(draft.contentHash), actorId: adminId, note: 'reviewed' });
    };

    beforeEach(async () => {
      harness = getHarness();
      tick = 0;
      ownerId = hex();
      adminId = hex();
      clientId = hex();
      scope = { clientIds: [clientId] };
      await harness.reset(scope);
    });

    describe('promote', () => {
      it('writes the reviewed draft as a new published version marked trusted, with who, when and the hash', async () => {
        const loader = loaderFor();
        const draft = await draftWith(loader, privilegedYaml);
        const { definition, sourceVersion } = await loader.getStore().promote(ref(), {
          contentHash: String(draft.contentHash), actorId: adminId, note: 'reviewed the shell step',
        });

        expect(sourceVersion).toBeNull();
        expect(definition).toMatchObject({
          version: '1.0.0', status: 'published', trustTier: 'trusted', contentHash: draft.contentHash,
        });
        const promotion: any = (definition as any).promotion;
        expect(promotion).toMatchObject({
          version: '1.0.0', contentHash: draft.contentHash, sourceVersion: null, note: 'reviewed the shell step',
          selfPromotion: false, withdrawnAt: null, withdrawnBy: null, withdrawalReason: null,
        });
        expect(String(promotion.promotedBy)).toBe(adminId);
        expect(new Date(promotion.promotedAt).getTime()).toBeGreaterThan(0);
        // The draft is untouched.
        expect((await loader.getStore().getDraft(ref()))?.trustTier).toBe('restricted');
      });

      it('records a promotion by the owner as a self-promotion', async () => {
        const loader = loaderFor();
        const draft = await draftWith(loader, privilegedYaml);
        const { definition } = await loader.getStore().promote(ref(), { contentHash: String(draft.contentHash), actorId: ownerId });
        expect((definition as any).promotion.selfPromotion).toBe(true);
      });

      it('refuses a hash the draft no longer has, writing nothing (an edit between review and promotion)', async () => {
        const loader = loaderFor();
        const reviewed = await draftWith(loader, privilegedYaml);
        await draftWith(loader, privilegedYaml.replace('command: echo', 'command: rm'));

        const code = await storeCode(loader.getStore().promote(ref(), { contentHash: String(reviewed.contentHash), actorId: adminId }));
        expect(code).toBe('PROMOTION_CONTENT_CHANGED');
        expect(await loader.getStore().listVersions(`user-${ownerId}`, 'Flow')).toEqual([]);
      });

      it('takes the content from a published version that holds the hash when the draft moved on', async () => {
        const loader = loaderFor();
        const store = loader.getStore();
        await draftWith(loader, safeYaml('one'));
        const published = (await store.publish(ref())).definition;
        await draftWith(loader, safeYaml('two'));

        const { definition, sourceVersion } = await store.promote(ref(), { contentHash: String(published.contentHash), actorId: adminId });
        expect(sourceVersion).toBe('1.0.0');
        expect(definition.version).toBe('1.0.1');
        expect(definition.contentHash).toBe(published.contentHash);
        expect(definition.yaml).toContain('one');
      });

      it('never changes a tier in place: earlier versions keep theirs, later publishes are restricted', async () => {
        const loader = loaderFor();
        const store = loader.getStore();
        await draftWith(loader, safeYaml('one'));
        const first = (await store.publish(ref())).definition;
        const promoted = (await store.promote(ref(), { contentHash: String(first.contentHash), actorId: adminId })).definition;
        await draftWith(loader, safeYaml('two'));
        const later = (await store.publish(ref())).definition;

        const versions = Object.fromEntries((await store.listVersions(`user-${ownerId}`, 'Flow'))
          .map((record) => [record.version, record.trustTier]));
        expect(versions).toEqual({ '1.0.0': 'restricted', [String(promoted.version)]: 'trusted', [String(later.version)]: 'restricted' });
        expect((later as any).promotion ?? null).toBeNull();
      });

      it('refuses a malformed hash and a missing administrator', async () => {
        const loader = loaderFor();
        await draftWith(loader, privilegedYaml);
        expect(await storeCode(loader.getStore().promote(ref(), { contentHash: 'abc', actorId: adminId }))).toBe('INVALID_INPUT');
        expect(await storeCode(loader.getStore().promote(ref(), { contentHash: 'a'.repeat(64), actorId: 'nobody' }))).toBe('INVALID_INPUT');
      });
    });

    describe('the loader', () => {
      it('registers a promoted version as trusted, with a verified promotion on its entry', async () => {
        const runner = new FakeDefinitionRunner();
        const loader = loaderFor(runner);
        const { definition } = await promoteDraft(loader, privilegedYaml);
        const result = await loader.registerPublished(definition);
        expect(result.change).toBe('registered');

        const entry = runner.entry(idOf('1.0.0')) as any;
        expect(entry.trustTier).toBe('trusted');
        expect(isVerifiedPromotion(entry.promotion)).toBe(true);
        expect(workflowBuildTier(entry)).toBe('trusted');
      });

      it('lets a second server pick up the promoted version with its tier through the sync', async () => {
        const first = loaderFor();
        await promoteDraft(first, privilegedYaml);

        const runnerB = new FakeDefinitionRunner();
        const second = loaderFor(runnerB);
        const result = await second.sync({ full: true });
        expect(result.registered).toContain(idOf('1.0.0'));
        expect(workflowBuildTier(runnerB.entry(idOf('1.0.0')) as any)).toBe('trusted');
      });

      it('still refuses what a promotion never lifts: a literal secret marker in a promoted version is not registered', async () => {
        const runner = new FakeDefinitionRunner();
        const loader = loaderFor(runner);
        const { definition } = await promoteDraft(loader, markerYaml);
        const result = await loader.registerPublished(definition);
        expect(result.change).toBe('rejected');
        expect((result.problems || []).map((problem) => problem.code)).toContain(SECRET_MARKER_IN_DEFINITION_CODE);
        expect((result.problems || []).map((problem) => problem.code)).not.toContain(STEP_NOT_ALLOWED_CODE);
        expect(runner.entry(idOf('1.0.0'))).toBeUndefined();
      });

      describe('fails closed', () => {
        /** A genuine promoted version, changed by `forge`, offered to a fresh server. */
        const offerForged = async (yaml: string, forge: (record: any) => void) => {
          const { definition } = await promoteDraft(loaderFor(), yaml);
          const forged: any = JSON.parse(JSON.stringify(definition));
          forged._id = definition._id;
          forge(forged);
          const runner = new FakeDefinitionRunner();
          const result = await loaderFor(runner).registerPublished(forged as WorkflowDefinitionRecord);
          return { result, entry: runner.entry(idOf(String(definition.version))) as any };
        };

        it('the tier field alone: a version that only says trusted is checked and built restricted', async () => {
          const privileged = await offerForged(privilegedYaml, (record) => { record.promotion = null; });
          expect(privileged.result.change).toBe('rejected');
          expect((privileged.result.problems || []).map((problem) => problem.code)).toContain(STEP_NOT_ALLOWED_CODE);

          const safe = await offerForged(safeYaml(), (record) => { record.promotion = null; });
          expect(safe.result.change).toBe('registered');
          expect(safe.entry.trustTier).toBe('restricted');
          expect(workflowBuildTier(safe.entry)).toBe('restricted');
        });

        it.each([...PROMOTION_RECORD_FIELDS])('an incomplete record: without %s, the version is restricted', async (field) => {
          const { result } = await offerForged(privilegedYaml, (record) => { delete record.promotion[field]; });
          expect(result.change).toBe('rejected');
          expect((result.problems || []).map((problem) => problem.code)).toContain(STEP_NOT_ALLOWED_CODE);
        });

        it('a complete record on a version whose tier field says restricted is restricted', async () => {
          const { result } = await offerForged(privilegedYaml, (record) => { record.trustTier = 'restricted'; });
          expect(result.change).toBe('rejected');
        });

        it('a hash mismatch: a promoted hash that is not the version\'s content is restricted', async () => {
          const { result } = await offerForged(privilegedYaml, (record) => { record.promotion.contentHash = 'f'.repeat(64); });
          expect(result.change).toBe('rejected');
          expect((result.problems || []).map((problem) => problem.code)).toContain(STEP_NOT_ALLOWED_CODE);
        });

        it('a hash mismatch: YAML that is not the promoted content is restricted, even with both hash fields intact', async () => {
          const { result } = await offerForged(privilegedYaml, (record) => {
            record.yaml = String(record.yaml).replace('command: echo', 'command: rm');
          });
          expect(result.change).toBe('rejected');
          expect((result.problems || []).map((problem) => problem.code)).toContain(STEP_NOT_ALLOWED_CODE);
        });

        it('a record for another version is restricted', async () => {
          const { result } = await offerForged(privilegedYaml, (record) => { record.promotion.version = '9.9.9'; });
          expect(result.change).toBe('rejected');
        });

        it('a withdrawn record is restricted, even if the version were published again', async () => {
          const { result } = await offerForged(privilegedYaml, (record) => {
            record.promotion.withdrawnAt = new Date().toISOString();
          });
          expect(result.change).toBe('rejected');
        });
      });
    });

    describe('withdrawPromotion', () => {
      it('disables the version, records who and why, and the loader retires it', async () => {
        const runner = new FakeDefinitionRunner();
        const loader = loaderFor(runner);
        const { definition } = await promoteDraft(loader, privilegedYaml);
        await loader.registerPublished(definition);

        const withdrawn = await loader.getStore().withdrawPromotion(ref(), '1.0.0', { actorId: adminId, reason: 'calls an internal host' });
        expect(withdrawn.status).toBe('disabled');
        expect((withdrawn as any).promotion).toMatchObject({ withdrawalReason: 'calls an internal host' });
        expect(String((withdrawn as any).promotion.withdrawnBy)).toBe(adminId);
        expect((withdrawn as any).promotion.withdrawnAt).toBeTruthy();

        await loader.refreshWorkflow(`user-${ownerId}`, 'Flow');
        expect(isRetiredWorkflowEntry(runner.entry(idOf('1.0.0')) as any)).toBe(true);
      });

      it('cannot be undone: enabling that version is refused, and enabling every version skips it', async () => {
        const loader = loaderFor();
        const store = loader.getStore();
        await promoteDraft(loader, privilegedYaml);
        await draftWith(loader, safeYaml('other'));
        await store.publish(ref());
        await store.withdrawPromotion(ref(), '1.0.0', { actorId: adminId, reason: 'no longer reviewed' });
        await store.disable(ref(), { version: '1.0.1' });

        expect(await storeCode(store.enable(ref(), { version: '1.0.0' }))).toBe('PROMOTION_WITHDRAWN');
        expect(await store.enable(ref())).toBe(1);
        const statuses = Object.fromEntries((await store.listVersions(`user-${ownerId}`, 'Flow')).map((r) => [r.version, r.status]));
        expect(statuses).toEqual({ '1.0.0': 'disabled', '1.0.1': 'published' });
      });

      it('keeps a version built trusted retired if its stored status is set back to published', async () => {
        const runner = new FakeDefinitionRunner();
        const loader = loaderFor(runner);
        const { definition } = await promoteDraft(loader, privilegedYaml);
        await loader.registerPublished(definition);
        const withdrawn: any = await loader.getStore().withdrawPromotion(ref(), '1.0.0', { actorId: adminId, reason: 'withdrawn' });
        await loader.refreshWorkflow(`user-${ownerId}`, 'Flow');

        const result = await loader.registerPublished({ ...withdrawn, status: 'published', updatedAt: new Date(base + 999_000) });
        expect(result.change).toBe('unchanged');
        expect(isRetiredWorkflowEntry(runner.entry(idOf('1.0.0')) as any)).toBe(true);
      });

      it('lets the owner disable and enable a promoted version that was not withdrawn; it stays trusted', async () => {
        const runner = new FakeDefinitionRunner();
        const loader = loaderFor(runner);
        const { definition } = await promoteDraft(loader, privilegedYaml);
        await loader.registerPublished(definition);
        await loader.getStore().disable(ref(), { version: '1.0.0' });
        await loader.refreshWorkflow(`user-${ownerId}`, 'Flow');
        await loader.getStore().enable(ref(), { version: '1.0.0' });
        await loader.refreshWorkflow(`user-${ownerId}`, 'Flow');

        const entry = runner.entry(idOf('1.0.0')) as any;
        expect(isRetiredWorkflowEntry(entry)).toBe(false);
        expect(workflowBuildTier(entry)).toBe('trusted');
      });

      it('refuses a version that was not promoted, a second withdrawal, and no reason', async () => {
        const loader = loaderFor();
        const store = loader.getStore();
        await draftWith(loader, safeYaml());
        await store.publish(ref());
        expect(await storeCode(store.withdrawPromotion(ref(), '1.0.0', { actorId: adminId, reason: 'x' }))).toBe('NOT_PROMOTED');

        await draftWith(loader, privilegedYaml);
        const { definition } = await store.promote(ref(), {
          contentHash: String((await store.getDraft(ref()))?.contentHash), actorId: adminId,
        });
        const version = String(definition.version);
        expect(await storeCode(store.withdrawPromotion(ref(), version, { actorId: adminId, reason: '  ' }))).toBe('INVALID_INPUT');
        await store.withdrawPromotion(ref(), version, { actorId: adminId, reason: 'first' });
        expect(await storeCode(store.withdrawPromotion(ref(), version, { actorId: adminId, reason: 'again' }))).toBe('NOT_PROMOTED');
      });
    });
  });
};

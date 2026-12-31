/**
 * WP-34: the build tier of a user-owned entry fails closed. Only a promotion
 * the loader verified (`verifiedPromotionOf`) on an entry the loader built
 * (`origin: 'user'`) for that very version makes it trusted.
 *
 * The same rule end to end, with stored documents, is in
 * `support/promotionScenarios.ts` ("fails closed").
 */
import { workflowContentHash } from '../WorkflowDefinitionStore';
import {
  PROMOTION_RECORD_FIELDS,
  isVerifiedPromotion,
  promotionRecordProblems,
  storedVersionTier,
  verifiedPromotionOf,
} from '../promotion';
import { isPromotedUserWorkflowEntry, workflowBuildTier } from '../userWorkflowEntry';

const OWNER = 'a34000000000000000000001';
const ADMIN = 'a34000000000000000000002';
const NAMESPACE = `user-${OWNER}`;
const YAML = `nameSpace: ${NAMESPACE}
name: Flow
version: 1.0.3
steps:
  - id: shell
    type: cli_command
    config:
      command: echo
`;
const HASH = workflowContentHash(YAML, NAMESPACE, 'Flow') as string;

const promotedRecord = (overrides: Record<string, any> = {}, promotion: Record<string, any> = {}) => ({
  nameSpace: NAMESPACE,
  name: 'Flow',
  version: '1.0.3',
  yaml: YAML,
  contentHash: HASH,
  trustTier: 'trusted' as const,
  status: 'published',
  promotion: {
    version: '1.0.3',
    contentHash: HASH,
    promotedBy: ADMIN,
    promotedAt: new Date('2026-12-30T10:00:00Z'),
    sourceVersion: null as string | null,
    note: null as string | null,
    selfPromotion: false,
    withdrawnAt: null as Date | null,
    ...promotion,
  },
  ...overrides,
});

const entryFor = (promotion: unknown, overrides: Record<string, any> = {}) => ({
  nameSpace: NAMESPACE,
  name: 'Flow',
  version: '1.0.3',
  origin: 'user',
  ownerId: OWNER,
  clientKey: 'client-a',
  trustTier: 'trusted',
  promotion,
  ...overrides,
});

describe('a stored version\'s promotion record', () => {
  it('makes a version trusted when it is complete, its own and matches the content', () => {
    expect(promotionRecordProblems(promotedRecord())).toEqual([]);
    expect(storedVersionTier(promotedRecord())).toBe('trusted');
  });

  it('the tier field alone does not', () => {
    const record = promotedRecord({ promotion: null });
    expect(storedVersionTier(record)).toBe('restricted');
    expect(promotionRecordProblems(record)).toEqual(['The version has no promotion record']);
  });

  it.each([...PROMOTION_RECORD_FIELDS])('an incomplete record (no %s) does not', (field) => {
    const record: any = promotedRecord();
    delete record.promotion[field];
    expect(storedVersionTier(record)).toBe('restricted');
    expect(promotionRecordProblems(record)).toContain(`The promotion record has no ${field}`);
  });

  it.each([
    ['a malformed hash', {}, { contentHash: 'not-a-hash' }],
    ['a promoter that is not a user id', {}, { promotedBy: 'someone' }],
    ['a promotion time that is not a date', {}, { promotedAt: 'yesterday' }],
    ['a self-promotion flag that is not a boolean', {}, { selfPromotion: 'no' }],
    ['a record for another version', {}, { version: '1.0.2' }],
    ['a withdrawn record', {}, { withdrawnAt: new Date() }],
    ['a tier field that says restricted', { trustTier: 'restricted' }, {}],
  ])('%s does not', (_label, overrides, promotion) => {
    expect(storedVersionTier(promotedRecord(overrides, promotion))).toBe('restricted');
  });

  it('a hash mismatch does not: the promoted hash differs from the version\'s', () => {
    expect(storedVersionTier(promotedRecord({}, { contentHash: 'e'.repeat(64) }))).toBe('restricted');
    expect(storedVersionTier(promotedRecord({ contentHash: 'e'.repeat(64) }, { contentHash: 'e'.repeat(64) }))).toBe('restricted');
  });

  it('a hash mismatch does not: the YAML is not the content both hash fields name', () => {
    const record = promotedRecord({ yaml: YAML.replace('command: echo', 'command: rm') });
    expect(storedVersionTier(record)).toBe('restricted');
    expect(promotionRecordProblems(record)).toEqual(['The version does not hold the promoted content']);
  });
});

describe('workflowBuildTier for a user-owned entry', () => {
  it('is trusted only with a verified promotion for the entry\'s own version', () => {
    const promotion = verifiedPromotionOf(promotedRecord());
    expect(isVerifiedPromotion(promotion)).toBe(true);
    expect(workflowBuildTier(entryFor(promotion))).toBe('trusted');
    expect(isPromotedUserWorkflowEntry(entryFor(promotion))).toBe(true);
  });

  it('the tier field alone: an entry that says trusted is restricted', () => {
    expect(workflowBuildTier(entryFor(null))).toBe('restricted');
    expect(workflowBuildTier(entryFor(undefined, { trustTier: 'trusted' }))).toBe('restricted');
  });

  it('a promotion that is a plain object, however complete, is restricted', () => {
    const copied = { ...verifiedPromotionOf(promotedRecord()) };
    expect(workflowBuildTier(entryFor(copied))).toBe('restricted');
    expect(workflowBuildTier(entryFor(promotedRecord().promotion))).toBe('restricted');
  });

  it('a verified promotion for another version, name or namespace is restricted', () => {
    const promotion = verifiedPromotionOf(promotedRecord());
    expect(workflowBuildTier(entryFor(promotion, { version: '1.0.4' }))).toBe('restricted');
    expect(workflowBuildTier(entryFor(promotion, { name: 'Other' }))).toBe('restricted');
    expect(workflowBuildTier(entryFor(promotion, { nameSpace: 'user-a34000000000000000000009' }))).toBe('restricted');
  });

  it('an entry that only looks user-owned is restricted, even with a verified promotion', () => {
    const promotion = verifiedPromotionOf(promotedRecord());
    expect(workflowBuildTier(entryFor(promotion, { origin: undefined }))).toBe('restricted');
    expect(workflowBuildTier(entryFor(promotion, { origin: 'catalog' }))).toBe('restricted');
  });

  it('no verified promotion is made from an incomplete or mismatched record', () => {
    expect(verifiedPromotionOf(promotedRecord({}, { promotedBy: undefined }))).toBeNull();
    expect(verifiedPromotionOf(promotedRecord({}, { contentHash: 'e'.repeat(64) }))).toBeNull();
    expect(verifiedPromotionOf(promotedRecord({ promotion: null }))).toBeNull();
  });

  it('leaves platform entries to the builder\'s default', () => {
    expect(workflowBuildTier({ nameSpace: 'core', name: 'Flow', version: '1.0.0' } as any)).toBeUndefined();
  });
});

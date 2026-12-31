/**
 * Promotion of a user-owned version to the trusted tier (WP-34, decision D2).
 *
 * A user-owned definition is built `restricted`. A workflow administrator may
 * promote content they reviewed; the store then writes a new published
 * version carrying a promotion record (`WorkflowDefinitionStore.promote`).
 * This file decides whether a stored version's record makes it trusted, and
 * it fails closed: the answer is trusted only when
 *
 * 1. the document says `trustTier: 'trusted'`;
 * 2. it carries a promotion record with every field the promotion path
 *    writes (`PROMOTION_RECORD_FIELDS`), each well formed;
 * 3. the record belongs to this version (its `version` is the document's);
 * 4. the record was not withdrawn;
 * 5. the promoted hash equals the document's `contentHash` **and** the hash
 *    of the document's own YAML, computed here (`workflowContentHash`).
 *
 * Anything else is restricted, and the reason is reported
 * (`promotionRecordProblems`), so a document that merely says `trusted`, a
 * record with a field missing, or a version whose YAML is not what was
 * promoted builds restricted.
 *
 * The loader (`UserWorkflowDefinitions`) turns a version that passes into a
 * frozen, verified promotion (`verifiedPromotionOf`) and puts it on the
 * registry entry. `workflowBuildTier` trusts only such an object: it is made
 * here and nowhere else, so nothing parsed from a definition, and no field
 * copied onto an entry by other code, can stand in for one.
 */
import type { WorkflowDefinitionRecord } from './WorkflowDefinitionStore';
import { workflowContentHash } from './WorkflowDefinitionStore';
import { isValidDefinitionVersion } from './versions';

/** The fields the promotion path always writes. A record missing any of them is incomplete. */
export const PROMOTION_RECORD_FIELDS = ['version', 'contentHash', 'promotedBy', 'promotedAt', 'selfPromotion'] as const;

/** The longest note or withdrawal reason kept. */
export const PROMOTION_TEXT_LIMIT = 2000;

const CONTENT_HASH = /^[0-9a-f]{64}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/;

/** A content hash as the store writes it: lower-case sha256 hex. */
export const isContentHash = (value: unknown): value is string => typeof value === 'string' && CONTENT_HASH.test(value);

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

const validDate = (value: unknown): boolean => {
  if (value === undefined || value === null || value === '') return false;
  const time = new Date(value as any).getTime();
  return Number.isFinite(time);
};

type PromotionSource = Pick<WorkflowDefinitionRecord, 'nameSpace' | 'name' | 'version' | 'yaml' | 'contentHash' | 'trustTier'>
  & { promotion?: unknown };

/**
 * Whether the promoted hash is the content this document holds: the
 * document's `contentHash` and the hash of its YAML, computed now.
 */
export function promotedHashMatches(record: PromotionSource, promotedHash: string): boolean {
  if (text(record.contentHash) !== promotedHash) return false;
  return workflowContentHash(text(record.yaml), text(record.nameSpace), text(record.name)) === promotedHash;
}

/**
 * Why a stored version is not trusted. Empty when it is. Never throws.
 */
export function promotionRecordProblems(record: PromotionSource | null | undefined): string[] {
  if (!record || typeof record !== 'object') return ['No stored version'];
  const promotion = (record as { promotion?: unknown }).promotion as Record<string, unknown> | null | undefined;
  const problems: string[] = [];
  if (record.trustTier !== 'trusted') problems.push(`The version's tier is '${text(record.trustTier) || 'unset'}'`);
  if (!promotion || typeof promotion !== 'object') {
    problems.push('The version has no promotion record');
    return problems;
  }
  for (const field of PROMOTION_RECORD_FIELDS) {
    if (promotion[field] === undefined || promotion[field] === null || promotion[field] === '') {
      problems.push(`The promotion record has no ${field}`);
    }
  }
  if (problems.length > 0) return problems;

  if (!isValidDefinitionVersion(promotion.version) || text(promotion.version) !== text(record.version)) {
    problems.push(`The promotion record is for version '${text(promotion.version)}', not '${text(record.version)}'`);
  }
  if (!isContentHash(promotion.contentHash)) problems.push('The promoted content hash is malformed');
  if (!OBJECT_ID.test(text(promotion.promotedBy).toLowerCase())) problems.push('The promoting administrator is not a user id');
  if (!validDate(promotion.promotedAt)) problems.push('The promotion time is not a date');
  if (typeof promotion.selfPromotion !== 'boolean') problems.push('The promotion record does not say whether the owner promoted it');
  if (promotion.withdrawnAt !== undefined && promotion.withdrawnAt !== null) problems.push('The promotion was withdrawn');
  if (problems.length > 0) return problems;

  if (!promotedHashMatches(record, promotion.contentHash as string)) {
    problems.push('The version does not hold the promoted content');
  }
  return problems;
}

/** A promotion the loader checked against the stored version. Frozen. */
export interface IVerifiedPromotion {
  readonly nameSpace: string;
  readonly name: string;
  readonly version: string;
  readonly contentHash: string;
  readonly promotedBy: string;
  readonly promotedAt: Date;
  readonly selfPromotion: boolean;
}

/** Every verified promotion this process made. Nothing else is one. */
const verified = new WeakSet<object>();

/**
 * The verified promotion of a stored version, or null when the version is not
 * trusted (`promotionRecordProblems` says why).
 */
export function verifiedPromotionOf(record: PromotionSource | null | undefined): IVerifiedPromotion | null {
  if (promotionRecordProblems(record).length > 0) return null;
  const promotion = (record as { promotion: Record<string, unknown> }).promotion;
  const value: IVerifiedPromotion = Object.freeze({
    nameSpace: text(record!.nameSpace),
    name: text(record!.name),
    version: text(record!.version),
    contentHash: text(promotion.contentHash),
    promotedBy: text(promotion.promotedBy).toLowerCase(),
    promotedAt: new Date(promotion.promotedAt as any),
    selfPromotion: promotion.selfPromotion === true,
  });
  verified.add(value);
  return value;
}

/** True only for an object `verifiedPromotionOf` returned. */
export function isVerifiedPromotion(value: unknown): value is IVerifiedPromotion {
  return !!value && typeof value === 'object' && verified.has(value as object);
}

/** The tier a stored version is built with. */
export function storedVersionTier(record: PromotionSource | null | undefined): 'trusted' | 'restricted' {
  return verifiedPromotionOf(record) ? 'trusted' : 'restricted';
}

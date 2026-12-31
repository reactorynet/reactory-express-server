/**
 * Registry entries for user-owned workflow definitions (WP-31).
 *
 * Module and catalog workflows are platform-owned. A definition loaded from
 * the definition store (`WorkflowDefinitionStore`) is user-owned, and its
 * registry entry says so with these fields:
 *
 * - `origin: 'user'`;
 * - `ownerId`, `clientId`, `clientKey`: the owner and the single client the
 *   definition belongs to;
 * - `access`: the sharing settings from the store;
 * - `trustTier`, informational: the build tier is decided by
 *   `workflowBuildTier`, never read from this field;
 * - `promotion`: set by the loader, and only when the stored version carries
 *   a complete promotion record for its own content (WP-34,
 *   `promotion.ts`). It is the only thing that makes a user-owned entry
 *   build trusted;
 * - `definitionId`, `definitionUpdatedAt`: the store document, for the sync;
 * - `retired`: set when the version was disabled or deleted after it was
 *   registered. The engine cannot remove a registered definition, so the
 *   entry stays, hidden from every caller and refused by every start path.
 *
 * This file has no runtime dependency on the runner or the access service, so
 * both can import it.
 */
import type { IWorkflowAccess, WorkflowOrigin } from '../access/types';
import type { WorkflowTrustTier } from '../YamlFlow/types/StepTrust';
import { isVerifiedPromotion, type IVerifiedPromotion } from './promotion';

/** Namespace prefix of user-owned workflows (`user-<ownerId>`). Equal to the store's. */
export const USER_WORKFLOW_NAMESPACE_PREFIX = 'user-';

/** Why a registered user-owned version can no longer be seen or started. */
export type UserWorkflowRetirementReason = 'disabled' | 'deleted';

export interface IUserWorkflowRetirement {
  reason: UserWorkflowRetirementReason;
  /** When this server marked the entry. */
  at: Date;
}

/** The fields a registry entry carries when it is user-owned. All absent on platform entries. */
export interface IUserOwnedWorkflowFields {
  /** `user` for a definition loaded from the definition store. */
  origin?: WorkflowOrigin;
  /** User id (hex) of the owner. */
  ownerId?: string;
  /** ReactoryClient id (hex) of the definition's client. */
  clientId?: string;
  /** ReactoryClient key of the definition's client: the hard boundary. */
  clientKey?: string;
  /** Sharing settings, as stored. */
  access?: IWorkflowAccess;
  /** Informational: what `workflowBuildTier` answered when the loader built the entry. */
  trustTier?: WorkflowTrustTier;
  /** The verified promotion of this version (WP-34); null or absent when it was not promoted. */
  promotion?: IVerifiedPromotion | null;
  /** The store document of this version. */
  definitionId?: string;
  /** The document's `updatedAt` when this server last applied it. */
  definitionUpdatedAt?: Date;
  /** Set once the version is disabled or deleted. */
  retired?: IUserWorkflowRetirement | null;
}

type EntryLike = {
  nameSpace?: unknown;
  origin?: unknown;
  ownerId?: unknown;
  access?: { ownerId?: unknown } | null;
  retired?: unknown;
} | null | undefined;

const present = (value: unknown): boolean =>
  value !== undefined && value !== null && String(value).trim().length > 0;

/** True for an entry the runner loaded from the definition store. */
export const isUserOwnedWorkflowEntry = (entry: EntryLike): boolean =>
  !!entry && (entry as any).origin === 'user';

/**
 * True for an entry that is, or claims to be, user-owned: its origin says so,
 * it names an owner, or it sits in a user namespace. Such an entry is never
 * built trusted, never started by a bare name, and never started from the bus.
 */
export const looksUserOwnedWorkflowEntry = (entry: EntryLike): boolean => {
  if (!entry) return false;
  const value = entry as any;
  if (value.origin === 'user') return true;
  if (present(value.ownerId) || present(value.access?.ownerId)) return true;
  return typeof value.nameSpace === 'string' && value.nameSpace.startsWith(USER_WORKFLOW_NAMESPACE_PREFIX);
};

/** True once a user-owned version was disabled or deleted. */
export const isRetiredWorkflowEntry = (entry: EntryLike): boolean => !!entry && !!(entry as any).retired;

/**
 * True for a user-owned entry the loader built from a promoted version: its
 * `promotion` is a verified promotion (`promotion.ts`) for this very
 * namespace, name and version. A `trustTier` field, a plain object in
 * `promotion`, or anything in the definition itself never counts.
 */
export const isPromotedUserWorkflowEntry = (entry: EntryLike): boolean => {
  if (!isUserOwnedWorkflowEntry(entry)) return false;
  const value = entry as any;
  const promotion = value.promotion;
  if (!isVerifiedPromotion(promotion)) return false;
  return promotion.nameSpace === String(value.nameSpace)
    && promotion.name === String(value.name)
    && promotion.version === String(value.version);
};

/**
 * The trust tier to build an entry with. For anything that looks user-owned:
 * `trusted` only for an entry the loader built from a promoted version
 * (`isPromotedUserWorkflowEntry`), `restricted` for everything else, whatever
 * the entry or the stored document says. For other entries undefined, which
 * is the builder's default (`trusted`), so platform definitions build exactly
 * as before.
 */
export const workflowBuildTier = (entry: EntryLike): WorkflowTrustTier | undefined => {
  if (!looksUserOwnedWorkflowEntry(entry)) return undefined;
  return isPromotedUserWorkflowEntry(entry) ? 'trusted' : 'restricted';
};

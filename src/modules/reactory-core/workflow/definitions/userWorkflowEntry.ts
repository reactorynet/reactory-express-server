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
 * - `trustTier: 'restricted'`, informational: the build tier is decided by
 *   `workflowBuildTier` from the origin, never read from the store;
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
  /** Always `restricted` on a user-owned entry. */
  trustTier?: WorkflowTrustTier;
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
 * The trust tier to build an entry with. `restricted` for anything that looks
 * user-owned, whatever the entry or the stored document says; otherwise
 * undefined, which is the builder's default (`trusted`), so platform
 * definitions build exactly as before.
 */
export const workflowBuildTier = (entry: EntryLike): WorkflowTrustTier | undefined =>
  (looksUserOwnedWorkflowEntry(entry) ? 'restricted' : undefined);

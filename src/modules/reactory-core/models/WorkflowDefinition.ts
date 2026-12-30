import mongoose from 'mongoose';
import { WORKFLOW_VERSION_PATTERN } from '../workflow/definitions/versions';

const { ObjectId } = mongoose.Schema.Types;

/**
 * A user-owned workflow definition (WP-30, design decision D3).
 *
 * Module and catalog workflows stay as files. Workflows that users author are
 * stored here, one document per version, in `reactory_workflow_definitions`.
 *
 * A workflow is identified by `nameSpace` and `name`. Its documents are:
 *
 * - one **draft**: the working copy the designer edits. Its `version` is null,
 *   so the unique index on `nameSpace`, `name` and `version` also guarantees
 *   that a workflow has at most one draft. A draft is never registered with
 *   the engine.
 * - any number of **published** versions. Each is immutable: its `yaml`,
 *   `designer`, `contentHash` and `version` never change after it is written.
 *   Its `status` may move to `disabled` and back, and its `access` block is
 *   kept in step with the draft's.
 *
 * Soft-deleted documents keep their place in the unique index, so a version
 * number is never reused, not even after the workflow is deleted.
 *
 * `WorkflowDefinitionStore` (`workflow/definitions/`) is the only writer and
 * enforces the namespace, name and version rules.
 */

export const WORKFLOW_DEFINITION_STATUSES = ['draft', 'published', 'disabled'] as const;
export type WorkflowDefinitionStatus = typeof WORKFLOW_DEFINITION_STATUSES[number];

export const WORKFLOW_DEFINITION_TRUST_TIERS = ['restricted', 'trusted'] as const;
export type WorkflowDefinitionTrustTier = typeof WORKFLOW_DEFINITION_TRUST_TIERS[number];

export const WORKFLOW_DEFINITION_VISIBILITIES = ['private', 'shared'] as const;
export type WorkflowDefinitionVisibility = typeof WORKFLOW_DEFINITION_VISIBILITIES[number];

/** The id-list fields of the access block, each indexed on its own. */
export const WORKFLOW_DEFINITION_ACCESS_LISTS = [
  'clients',
  'roles',
  'organizations',
  'businessUnits',
  'users',
  'teams',
] as const;
export type WorkflowDefinitionAccessList = typeof WORKFLOW_DEFINITION_ACCESS_LISTS[number];

/**
 * The persisted access block (plan section 3.2).
 *
 * This is the stored shape only. The access decision lives in the workflow
 * access service (`workflow/access/`, WP-01), whose `IWorkflowAccess` type this
 * mirrors; a later package aligns the two. Ids are stored as strings, which is
 * how the access service compares them. An empty list means "not set".
 *
 * `ownerId` and `clients` are written by the store from the document's owner
 * and client key. Callers cannot set them.
 */
export interface IWorkflowDefinitionAccess {
  ownerId: string | null;
  /** Reactory client keys. A user workflow carries exactly one. */
  clients: string[];
  visibility: WorkflowDefinitionVisibility;
  roles: string[];
  /** Organisation ids. */
  organizations: string[];
  /** Business unit ids. */
  businessUnits: string[];
  /** User ids. */
  users: string[];
  /** Team ids. */
  teams: string[];
}

/**
 * How a published version became trusted (WP-34, decision D2). Written only
 * by `WorkflowDefinitionStore.promote`, on the new version it creates; never
 * on a draft, never by a publish. A version is built trusted only when this
 * record is complete, belongs to the version, and its `contentHash` equals the
 * hash of the version's own YAML (`workflow/definitions/promotion.ts`).
 */
export interface IWorkflowDefinitionPromotion {
  /** The version this record belongs to: the document's own `version`. */
  version: string;
  /** The content the administrator promoted (see `contentHash`). */
  contentHash: string;
  /** The workflow administrator who promoted it. */
  promotedBy: mongoose.Types.ObjectId;
  promotedAt: Date;
  /** Where the content was read from: a version, or null for the draft. */
  sourceVersion?: string | null;
  note?: string | null;
  /** True when the administrator is also the owner. */
  selfPromotion: boolean;
  /** Set when an administrator withdrew the promotion; the version is then disabled for good. */
  withdrawnAt?: Date | null;
  withdrawnBy?: mongoose.Types.ObjectId | null;
  withdrawalReason?: string | null;
}

/** A secret the workflow needs, declared by name. Never a value. */
export interface IWorkflowSecretRequirement {
  name: string;
  description?: string | null;
  required: boolean;
}

export interface IWorkflowDefinition {
  nameSpace: string;
  name: string;
  /** Null on the draft; `MAJOR.MINOR.PATCH` on every other document. */
  version: string | null;
  title?: string | null;
  description?: string | null;
  tags: string[];
  /** The YAML source. On a published version it is the exact validated text. */
  yaml: string;
  /** The designer sidecar (`<name>.design.yaml`). */
  designer?: string | null;
  /**
   * Hash of the definition's content, ignoring formatting, comments and the
   * version number. Null on a draft whose YAML does not parse.
   */
  contentHash?: string | null;
  ownerId: mongoose.Types.ObjectId;
  clientId: mongoose.Types.ObjectId;
  clientKey: string;
  access: IWorkflowDefinitionAccess;
  trustTier: WorkflowDefinitionTrustTier;
  /** Present only on a version created by a promotion (WP-34). */
  promotion?: IWorkflowDefinitionPromotion | null;
  status: WorkflowDefinitionStatus;
  secrets: IWorkflowSecretRequirement[];
  createdAt: Date;
  updatedAt: Date;
  updatedBy?: mongoose.Types.ObjectId | null;
  deletedAt?: Date | null;
}

export type IWorkflowDefinitionDocument = mongoose.Document & IWorkflowDefinition;

const WorkflowDefinitionAccessSchema = new mongoose.Schema<IWorkflowDefinitionAccess>(
  {
    ownerId: { type: String, default: null },
    clients: { type: [String], default: [] },
    visibility: {
      type: String,
      enum: WORKFLOW_DEFINITION_VISIBILITIES,
      required: true,
      default: 'private',
    },
    roles: { type: [String], default: [] },
    organizations: { type: [String], default: [] },
    businessUnits: { type: [String], default: [] },
    users: { type: [String], default: [] },
    teams: { type: [String], default: [] },
  },
  { _id: false },
);

const WorkflowSecretRequirementSchema = new mongoose.Schema<IWorkflowSecretRequirement>(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, default: null },
    required: { type: Boolean, default: true },
  },
  { _id: false },
);

const WorkflowDefinitionPromotionSchema = new mongoose.Schema<IWorkflowDefinitionPromotion>(
  {
    version: { type: String, required: true },
    contentHash: { type: String, required: true },
    promotedBy: { type: ObjectId, ref: 'User', required: true },
    promotedAt: { type: Date, required: true },
    sourceVersion: { type: String, default: null },
    note: { type: String, default: null },
    selfPromotion: { type: Boolean, required: true, default: false },
    withdrawnAt: { type: Date, default: null },
    withdrawnBy: { type: ObjectId, ref: 'User', default: null },
    withdrawalReason: { type: String, default: null },
  },
  { _id: false },
);

const WorkflowDefinitionSchema = new mongoose.Schema<IWorkflowDefinitionDocument>({
  nameSpace: { type: String, required: true, trim: true },
  name: { type: String, required: true, trim: true },
  version: {
    type: String,
    default: null,
    validate: {
      validator(this: IWorkflowDefinition, value: string | null) {
        // `this` is the document on save and validateSync; on update
        // validators it is the query, where the status is not available.
        const status = this && typeof this === 'object' ? (this as IWorkflowDefinition).status : undefined;
        if (status === 'draft') return value === null || value === undefined;
        if (status === undefined) return value === null || value === undefined || WORKFLOW_VERSION_PATTERN.test(value);
        return typeof value === 'string' && WORKFLOW_VERSION_PATTERN.test(value);
      },
      message: 'A draft has no version; every other workflow definition needs a MAJOR.MINOR.PATCH version',
    },
  },
  title: { type: String, default: null },
  description: { type: String, default: null },
  tags: { type: [String], default: [] },
  yaml: { type: String, default: '' },
  designer: { type: String, default: null },
  contentHash: { type: String, default: null },
  ownerId: { type: ObjectId, ref: 'User', required: true },
  clientId: { type: ObjectId, ref: 'ReactoryClient', required: true },
  clientKey: { type: String, required: true },
  access: {
    type: WorkflowDefinitionAccessSchema,
    default: () => ({ visibility: 'private' }),
  },
  trustTier: {
    type: String,
    enum: WORKFLOW_DEFINITION_TRUST_TIERS,
    required: true,
    default: 'restricted',
  },
  promotion: { type: WorkflowDefinitionPromotionSchema, default: null },
  status: {
    type: String,
    enum: WORKFLOW_DEFINITION_STATUSES,
    required: true,
    default: 'draft',
  },
  secrets: { type: [WorkflowSecretRequirementSchema], default: [] },
  createdAt: { type: Date, default: () => new Date() },
  updatedAt: { type: Date, default: () => new Date() },
  updatedBy: { type: ObjectId, ref: 'User', default: null },
  deletedAt: { type: Date, default: null },
});

// The engine id is `nameSpace.name@version`, so the three are unique together.
// A draft's null version takes part: one draft per workflow.
WorkflowDefinitionSchema.index({ nameSpace: 1, name: 1, version: 1 }, { unique: true });

// "My workflows", by state.
WorkflowDefinitionSchema.index({ ownerId: 1, status: 1 });

// Client-wide listing and the "shared" scope.
WorkflowDefinitionSchema.index({ clientId: 1, 'access.visibility': 1 });

// The runner's sync pass (WP-31) reads what changed since its last pass.
WorkflowDefinitionSchema.index({ updatedAt: 1 });

// "Shared with me" lookups go through one access list at a time.
for (const list of WORKFLOW_DEFINITION_ACCESS_LISTS) {
  WorkflowDefinitionSchema.index({ [`access.${list}`]: 1 });
}

const WorkflowDefinitionModel = mongoose.model<IWorkflowDefinitionDocument>(
  'WorkflowDefinition',
  WorkflowDefinitionSchema,
  'reactory_workflow_definitions',
);

export default WorkflowDefinitionModel;

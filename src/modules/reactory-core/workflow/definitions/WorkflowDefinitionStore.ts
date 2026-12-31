/**
 * Storage for user-owned workflow definitions (WP-30).
 *
 * A repository over the `WorkflowDefinition` model. It owns the rules from
 * section 3.3 of the user-scoped workflows plan:
 *
 * - **Namespace.** A user workflow lives in `user-<ownerId>`. The store assigns
 *   it; a namespace passed by a caller, or written in the YAML, is ignored.
 *   Writes to a reserved namespace (one used by a module or present in the
 *   catalog) are refused. The reserved list is injected by whoever builds the
 *   store.
 * - **Name.** `[A-Za-z][A-Za-z0-9_-]*`, so the engine id `nameSpace.name@version`
 *   has exactly one dot before the `@`.
 * - **Versions.** Each workflow has one draft and any number of immutable
 *   published versions. Saving the draft never touches a published version.
 *   Publishing validates the draft and writes a new version: the patch number
 *   of the newest existing version plus one, unless the caller asks for a
 *   higher unused version. Publishing content equal to the newest published
 *   version writes nothing. A published version is always `restricted`.
 * - **Promotion (WP-34).** `promote` writes reviewed content as a new version
 *   marked `trusted`, with a promotion record; `withdrawPromotion` disables
 *   such a version for good. Nothing else writes a tier or a promotion.
 *
 * The store has no dependency on the workflow runner, does not register
 * anything with the engine and makes no access decisions: callers check
 * permissions first (WP-02, WP-32).
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import YAML from 'yaml';
import WorkflowDefinitionModel, {
  IWorkflowDefinition,
  IWorkflowDefinitionAccess,
  IWorkflowDefinitionDocument,
  IWorkflowSecretRequirement,
  WORKFLOW_DEFINITION_VISIBILITIES,
  WorkflowDefinitionStatus,
  WorkflowDefinitionVisibility,
} from '../../models/WorkflowDefinition';
import { YamlFlowParser } from '../YamlFlow/YamlFlowParser';
import type { ParseError } from '../YamlFlow/types/WorkflowDefinition';
import {
  INITIAL_WORKFLOW_VERSION,
  bumpPatchVersion,
  compareDefinitionVersions,
  isValidDefinitionVersion,
  newestDefinitionVersion,
} from './versions';

/* ------------------------------------------------------------------------- */
/* Types                                                                     */
/* ------------------------------------------------------------------------- */

type IdLike = string | mongoose.Types.ObjectId;

/** A stored definition as the store returns it: a plain object. */
export type WorkflowDefinitionRecord = IWorkflowDefinition & { _id: mongoose.Types.ObjectId };

/** Names a user workflow. The namespace follows from the owner. */
export interface WorkflowDefinitionRef {
  ownerId: IdLike;
  name: string;
}

export interface CreateWorkflowDraftInput {
  ownerId: IdLike;
  clientId: IdLike;
  clientKey: string;
  name: string;
  yaml?: string;
  designer?: string | null;
  title?: string | null;
  description?: string | null;
  tags?: string[];
  secrets?: IWorkflowSecretRequirement[];
  /** Who is acting. Defaults to the owner. */
  actorId?: IdLike;
}

export interface WorkflowDraftChanges {
  yaml?: string;
  designer?: string | null;
  title?: string | null;
  description?: string | null;
  tags?: string[];
  secrets?: IWorkflowSecretRequirement[];
}

export interface PublishWorkflowOptions {
  /**
   * A version to publish as. It must be higher than every version the
   * workflow has ever had, including disabled and deleted ones.
   */
  version?: string;
  actorId?: IdLike;
}

export interface PublishWorkflowResult {
  /** The new version, or the newest published version when nothing changed. */
  definition: WorkflowDefinitionRecord;
  /** False when the content equalled the newest published version. */
  created: boolean;
  /** Validator warnings for the published text. */
  warnings: ParseError[];
}

/** What a caller may set on the access block. `ownerId` and `clients` are the store's. */
export interface WorkflowDefinitionAccessInput {
  visibility: WorkflowDefinitionVisibility;
  roles?: string[] | null;
  organizations?: IdLike[] | null;
  businessUnits?: IdLike[] | null;
  users?: IdLike[] | null;
  teams?: IdLike[] | null;
}

export interface PromoteWorkflowOptions {
  /** The content the administrator reviewed: a `contentHash` of the draft or of a published version. */
  contentHash: string;
  /** The administrator. */
  actorId: IdLike;
  note?: string | null;
  /** A version to create, higher than every version so far. Defaults to the next patch number. */
  version?: string;
}

export interface PromoteWorkflowResult {
  /** The new, trusted version. */
  definition: WorkflowDefinitionRecord;
  /** Where the content came from: a version, or null for the draft. */
  sourceVersion: string | null;
  /** Validator warnings for the promoted text. */
  warnings: ParseError[];
}

export interface WithdrawPromotionOptions {
  actorId: IdLike;
  reason: string;
}

export interface ListByOwnerFilter {
  name?: string;
  status?: WorkflowDefinitionStatus | WorkflowDefinitionStatus[];
  includeDeleted?: boolean;
}

export interface ListByClientFilter {
  ownerId?: IdLike;
  status?: WorkflowDefinitionStatus | WorkflowDefinitionStatus[];
  visibility?: WorkflowDefinitionVisibility;
  nameSpace?: string;
  name?: string;
  tag?: string;
  skip?: number;
  /** Defaults to 100, at most 500. */
  limit?: number;
}

export interface VersionStatusOptions {
  /** One version. Without it, every version of the workflow. */
  version?: string;
  actorId?: IdLike;
}

/**
 * Namespaces the store must not write to. A function is called on every
 * write, so a list that grows at runtime (catalog discovery) stays current.
 */
export type ReservedNamespaceSource =
  | Iterable<string>
  | (() => Iterable<string> | Promise<Iterable<string>>);

export interface WorkflowDefinitionStoreOptions {
  /** Defaults to the `WorkflowDefinition` model. */
  model?: mongoose.Model<IWorkflowDefinitionDocument>;
  reservedNamespaces?: ReservedNamespaceSource;
  /** Clock, for tests. */
  now?: () => Date;
}

export type WorkflowDefinitionStoreErrorCode =
  | 'INVALID_OWNER'
  | 'INVALID_CLIENT'
  | 'INVALID_NAME'
  | 'RESERVED_NAMESPACE'
  | 'NAME_TAKEN'
  | 'NOT_FOUND'
  | 'INVALID_VERSION'
  | 'VERSION_NOT_HIGHER'
  | 'VERSION_CONFLICT'
  | 'INVALID_DEFINITION'
  | 'INVALID_ACCESS'
  | 'INVALID_INPUT'
  /** WP-34: neither the draft nor a published version holds the content named. */
  | 'PROMOTION_CONTENT_CHANGED'
  /** WP-34: the version carries no promotion, or it was already withdrawn. */
  | 'NOT_PROMOTED'
  /** WP-34: the version's promotion was withdrawn; it cannot be enabled again. */
  | 'PROMOTION_WITHDRAWN';

export class WorkflowDefinitionStoreError extends Error {
  readonly code: WorkflowDefinitionStoreErrorCode;
  /** Validation errors for `INVALID_DEFINITION`. */
  readonly errors: ParseError[];

  constructor(code: WorkflowDefinitionStoreErrorCode, message: string, errors: ParseError[] = []) {
    super(message);
    this.name = 'WorkflowDefinitionStoreError';
    this.code = code;
    this.errors = errors;
  }
}

/* ------------------------------------------------------------------------- */
/* Rules                                                                     */
/* ------------------------------------------------------------------------- */

export const USER_WORKFLOW_NAMESPACE_PREFIX = 'user-';

export const WORKFLOW_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

/** `mongoose.ConnectionStates.connected`. */
const CONNECTED_STATE = 1;

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;

function fail(code: WorkflowDefinitionStoreErrorCode, message: string, errors?: ParseError[]): never {
  throw new WorkflowDefinitionStoreError(code, message, errors);
}

/** An ObjectId as a lower-case hex string, or null when it is not one. */
const toHexId = (value: unknown): string | null => {
  if (value instanceof mongoose.Types.ObjectId) return value.toHexString();
  if (typeof value === 'string' && OBJECT_ID_PATTERN.test(value)) return value.toLowerCase();
  return null;
};

const requireHexId = (value: unknown, code: WorkflowDefinitionStoreErrorCode, label: string): string => {
  const id = toHexId(value);
  if (!id) fail(code, `${label} must be an ObjectId, got '${String(value)}'`);
  return id;
};

/** The namespace of a user's workflows: `user-<ownerId>`. */
export const userWorkflowNamespace = (ownerId: IdLike): string =>
  `${USER_WORKFLOW_NAMESPACE_PREFIX}${requireHexId(ownerId, 'INVALID_OWNER', 'The owner id')}`;

export const isValidWorkflowName = (name: unknown): name is string =>
  typeof name === 'string' && WORKFLOW_NAME_PATTERN.test(name);

const requireName = (name: unknown): string => {
  if (!isValidWorkflowName(name)) {
    fail(
      'INVALID_NAME',
      `Workflow name '${String(name)}' is not allowed: use a letter followed by letters, digits, '_' or '-'`,
    );
  }
  return name;
};

/** `01.2.03` becomes `1.2.3`. */
const canonicalVersion = (version: string): string =>
  version.split('.').map((segment) => String(parseInt(segment, 10))).join('.');

const cleanStrings = (values: unknown, code: WorkflowDefinitionStoreErrorCode, label: string): string[] => {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) fail(code, `${label} must be a list`);
  const cleaned: string[] = [];
  for (const value of values as unknown[]) {
    if (typeof value !== 'string' || value.trim() === '') fail(code, `${label} may only hold non-empty strings`);
    const trimmed = (value as string).trim();
    if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
  }
  return cleaned;
};

const cleanIds = (values: unknown, label: string): string[] => {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) fail('INVALID_ACCESS', `${label} must be a list`);
  const cleaned: string[] = [];
  for (const value of values as unknown[]) {
    const id = toHexId(value);
    if (!id) fail('INVALID_ACCESS', `${label} may only hold ObjectIds, got '${String(value)}'`);
    if (!cleaned.includes(id as string)) cleaned.push(id as string);
  }
  return cleaned;
};

const cleanSecrets = (values: unknown): IWorkflowSecretRequirement[] => {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) fail('INVALID_INPUT', 'secrets must be a list');
  return (values as unknown[]).map((value) => {
    const entry = value as Partial<IWorkflowSecretRequirement>;
    if (!entry || typeof entry.name !== 'string' || entry.name.trim() === '') {
      fail('INVALID_INPUT', 'Each secret requirement needs a name');
    }
    return {
      name: (entry.name as string).trim(),
      description: typeof entry.description === 'string' ? entry.description : null,
      required: entry.required !== false,
    };
  });
};

const defaultAccess = (ownerId: string, clientKey: string): IWorkflowDefinitionAccess => ({
  ownerId,
  clients: [clientKey],
  visibility: 'private',
  roles: [],
  organizations: [],
  businessUnits: [],
  users: [],
  teams: [],
});

const isDuplicateKeyError = (error: unknown): boolean =>
  Boolean(error) && (error as { code?: number }).code === 11000;

/* ------------------------------------------------------------------------- */
/* YAML                                                                      */
/* ------------------------------------------------------------------------- */

type ParsedYaml =
  | { ok: true; document: YAML.Document; data: Record<string, unknown> }
  | { ok: false; errors: ParseError[] };

const parseYaml = (text: string): ParsedYaml => {
  let document: YAML.Document;
  try {
    document = YAML.parseDocument(text);
  } catch (error) {
    return { ok: false, errors: [{ code: 'YAML_PARSE_ERROR', message: (error as Error).message, severity: 'error' }] };
  }
  if (document.errors.length > 0) {
    return {
      ok: false,
      errors: document.errors.map((error) => ({ code: 'YAML_PARSE_ERROR', message: error.message, severity: 'error' as const })),
    };
  }
  const data = document.toJSON();
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      errors: [{
        code: 'NOT_A_WORKFLOW',
        message: 'A workflow definition is a YAML mapping with nameSpace, name, version and steps',
        severity: 'error',
      }],
    };
  }
  return { ok: true, document, data: data as Record<string, unknown> };
};

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((sorted, key) => {
        sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
        return sorted;
      }, {});
  }
  return value;
};

const hashData = (data: Record<string, unknown>, nameSpace: string, name: string): string => {
  const { version: _ignored, ...rest } = data;
  const normalised = sortKeys({ ...rest, nameSpace, name });
  return crypto.createHash('sha256').update(JSON.stringify(normalised)).digest('hex');
};

/**
 * Hash of a definition's content: the parsed YAML with the store's namespace
 * and name, without the version. Formatting, comments and key order do not
 * count. Null when the YAML does not parse to a mapping.
 */
export const workflowContentHash = (yamlText: string, nameSpace: string, name: string): string | null => {
  const parsed = parseYaml(yamlText || '');
  return parsed.ok ? hashData(parsed.data, nameSpace, name) : null;
};

/* ------------------------------------------------------------------------- */
/* Store                                                                     */
/* ------------------------------------------------------------------------- */

export class WorkflowDefinitionStore {
  private readonly model: mongoose.Model<IWorkflowDefinitionDocument>;
  private readonly reservedNamespaces: ReservedNamespaceSource;
  private readonly now: () => Date;
  private parser: YamlFlowParser | null = null;

  constructor(options: WorkflowDefinitionStoreOptions = {}) {
    this.model = options.model || WorkflowDefinitionModel;
    this.reservedNamespaces = options.reservedNamespaces || [];
    this.now = options.now || (() => new Date());
  }

  static namespaceFor(ownerId: IdLike): string {
    return userWorkflowNamespace(ownerId);
  }

  /* ----------------------------- writes ---------------------------------- */

  /**
   * Create a workflow and its draft. The namespace is `user-<ownerId>`.
   *
   * If the owner deleted a workflow of the same name, its draft document is
   * reused and its old versions stay deleted; the next publish continues from
   * their version numbers.
   */
  async createDraft(input: CreateWorkflowDraftInput): Promise<WorkflowDefinitionRecord> {
    if (!input || typeof input !== 'object') fail('INVALID_INPUT', 'createDraft needs an input');
    const ownerId = requireHexId(input.ownerId, 'INVALID_OWNER', 'The owner id');
    const clientId = requireHexId(input.clientId, 'INVALID_CLIENT', 'The client id');
    if (typeof input.clientKey !== 'string' || input.clientKey.trim() === '') {
      fail('INVALID_CLIENT', 'The client key is required');
    }
    const clientKey = input.clientKey.trim();
    const name = requireName(input.name);
    const nameSpace = userWorkflowNamespace(ownerId);
    await this.assertWritable(nameSpace);

    const existing = await this.model
      .find({ nameSpace, name })
      .select({ _id: 1, status: 1, deletedAt: 1 })
      .lean<Pick<WorkflowDefinitionRecord, '_id' | 'status' | 'deletedAt'>[]>();
    if (existing.some((doc) => !doc.deletedAt)) {
      fail('NAME_TAKEN', `A workflow named '${name}' already exists in ${nameSpace}`);
    }

    const now = this.now();
    const yaml = typeof input.yaml === 'string' ? input.yaml : '';
    const fields = {
      nameSpace,
      name,
      version: null as string | null,
      status: 'draft' as const,
      title: input.title ?? name,
      description: input.description ?? null,
      tags: cleanStrings(input.tags, 'INVALID_INPUT', 'tags'),
      yaml,
      designer: input.designer ?? null,
      contentHash: workflowContentHash(yaml, nameSpace, name),
      ownerId: new mongoose.Types.ObjectId(ownerId),
      clientId: new mongoose.Types.ObjectId(clientId),
      clientKey,
      access: defaultAccess(ownerId, clientKey),
      trustTier: 'restricted' as const,
      secrets: cleanSecrets(input.secrets),
      createdAt: now,
      updatedAt: now,
      updatedBy: this.actor(input.actorId, ownerId),
      deletedAt: null as Date | null,
    };

    const deletedDraft = existing.find((doc) => doc.status === 'draft');
    if (deletedDraft) {
      const revived = await this.model
        .findOneAndUpdate(
          { _id: deletedDraft._id, deletedAt: { $ne: null } },
          { $set: fields },
          { new: true, runValidators: true },
        )
        .lean<WorkflowDefinitionRecord>();
      if (!revived) fail('NAME_TAKEN', `A workflow named '${name}' already exists in ${nameSpace}`);
      return revived;
    }

    try {
      const created = await this.model.create(fields);
      return created.toObject() as WorkflowDefinitionRecord;
    } catch (error) {
      if (isDuplicateKeyError(error)) fail('NAME_TAKEN', `A workflow named '${name}' already exists in ${nameSpace}`);
      throw error;
    }
  }

  /** Update the draft. Published versions are never touched. */
  async saveDraft(
    ref: WorkflowDefinitionRef,
    changes: WorkflowDraftChanges,
    actorId?: IdLike,
  ): Promise<WorkflowDefinitionRecord> {
    const { ownerId, nameSpace, name } = this.resolveRef(ref);
    await this.assertWritable(nameSpace);
    if (!changes || typeof changes !== 'object') fail('INVALID_INPUT', 'saveDraft needs changes');

    const set: Record<string, unknown> = {
      updatedAt: this.now(),
      updatedBy: this.actor(actorId, ownerId),
    };
    if (changes.yaml !== undefined) {
      if (typeof changes.yaml !== 'string') fail('INVALID_INPUT', 'yaml must be a string');
      set.yaml = changes.yaml;
      set.contentHash = workflowContentHash(changes.yaml, nameSpace, name);
    }
    if (changes.designer !== undefined) set.designer = changes.designer;
    if (changes.title !== undefined) set.title = changes.title;
    if (changes.description !== undefined) set.description = changes.description;
    if (changes.tags !== undefined) set.tags = cleanStrings(changes.tags, 'INVALID_INPUT', 'tags');
    if (changes.secrets !== undefined) set.secrets = cleanSecrets(changes.secrets);

    const draft = await this.model
      .findOneAndUpdate(
        { nameSpace, name, status: 'draft', deletedAt: null },
        { $set: set },
        { new: true, runValidators: true },
      )
      .lean<WorkflowDefinitionRecord>();
    if (!draft) fail('NOT_FOUND', `No workflow named '${name}' in ${nameSpace}`);
    return draft;
  }

  /**
   * Publish the draft as a new immutable version.
   *
   * The YAML must parse and validate as a workflow definition. Its
   * `nameSpace`, `name` and `version` are set from the document before it is
   * validated and stored. When the content equals the newest published
   * version, nothing is written and that version is returned.
   */
  async publish(ref: WorkflowDefinitionRef, options: PublishWorkflowOptions = {}): Promise<PublishWorkflowResult> {
    const { ownerId, nameSpace, name } = this.resolveRef(ref);
    await this.assertWritable(nameSpace);

    if (options.version !== undefined && options.version !== null && !isValidDefinitionVersion(options.version)) {
      fail('INVALID_VERSION', `Version '${String(options.version)}' is not MAJOR.MINOR.PATCH`);
    }

    const source = await this.findDraft(nameSpace, name);
    if (!source) fail('NOT_FOUND', `No workflow named '${name}' in ${nameSpace}`);

    const parsed = parseYaml(source.yaml || '');
    if (parsed.ok === false) {
      fail('INVALID_DEFINITION', `The draft of '${name}' is not a valid workflow definition`, parsed.errors);
    }
    const { document, data } = parsed;
    const contentHash = hashData(data, nameSpace, name);

    // Every version the workflow has had, deleted and disabled ones included,
    // so that a version number is never handed out twice.
    const versions = await this.model
      .find({ nameSpace, name, status: { $ne: 'draft' } })
      .select({ _id: 1, version: 1, status: 1, deletedAt: 1, contentHash: 1 })
      .lean<Pick<WorkflowDefinitionRecord, '_id' | 'version' | 'status' | 'deletedAt' | 'contentHash'>[]>();

    const newestPublished = this.newest(
      versions.filter((doc) => doc.status === 'published' && !doc.deletedAt),
    );
    if (newestPublished && newestPublished.contentHash === contentHash) {
      const unchanged = await this.model
        .findOne({ _id: newestPublished._id, status: 'published', deletedAt: null })
        .lean<WorkflowDefinitionRecord>();
      if (unchanged) return { definition: unchanged, created: false, warnings: [] };
    }

    const newestVersion = newestDefinitionVersion(
      versions.map((doc) => doc.version).filter(isValidDefinitionVersion),
    );
    const version = this.chooseVersion(newestVersion, options.version);

    document.set('nameSpace', nameSpace);
    document.set('name', name);
    document.set('version', version);
    const yaml = String(document);

    const validation = this.getParser().parseFromString(yaml);
    if (!validation.success) {
      fail(
        'INVALID_DEFINITION',
        `The draft of '${name}' is not a valid workflow definition`,
        validation.errors,
      );
    }

    const now = this.now();
    try {
      const created = await this.model.create({
        nameSpace,
        name,
        version,
        status: 'published',
        title: source.title,
        description: source.description,
        tags: source.tags || [],
        yaml,
        designer: source.designer ?? null,
        contentHash,
        ownerId: source.ownerId,
        clientId: source.clientId,
        clientKey: source.clientKey,
        access: source.access,
        trustTier: 'restricted',
        secrets: source.secrets || [],
        createdAt: now,
        updatedAt: now,
        updatedBy: this.actor(options.actorId, ownerId),
        deletedAt: null,
      });
      return {
        definition: created.toObject() as WorkflowDefinitionRecord,
        created: true,
        warnings: validation.warnings || [],
      };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        fail('VERSION_CONFLICT', `Version ${version} of '${name}' was published by another request`);
      }
      throw error;
    }
  }

  /**
   * Replace the access block on the draft and on every version. `ownerId` and
   * `clients` always come from the workflow, never from the caller.
   */
  async setAccess(
    ref: WorkflowDefinitionRef,
    access: WorkflowDefinitionAccessInput,
    actorId?: IdLike,
  ): Promise<WorkflowDefinitionRecord> {
    const { ownerId, nameSpace, name } = this.resolveRef(ref);
    await this.assertWritable(nameSpace);
    const source = await this.findDraft(nameSpace, name);
    if (!source) fail('NOT_FOUND', `No workflow named '${name}' in ${nameSpace}`);

    const block = this.normaliseAccess(access, ownerId, source.clientKey);
    await this.model.updateMany(
      { nameSpace, name, deletedAt: null },
      { $set: { access: block, updatedAt: this.now(), updatedBy: this.actor(actorId, ownerId) } },
      { runValidators: true },
    );
    const updated = await this.findDraft(nameSpace, name);
    if (!updated) fail('NOT_FOUND', `No workflow named '${name}' in ${nameSpace}`);
    return updated;
  }

  /**
   * Disable one published version, or all of them. A disabled version is
   * never returned by `getByName`. Returns how many versions changed.
   */
  async disable(ref: WorkflowDefinitionRef, options: VersionStatusOptions = {}): Promise<number> {
    return this.setVersionStatus(ref, 'published', 'disabled', options);
  }

  /**
   * Undo `disable`. Returns how many versions changed. A version whose
   * promotion was withdrawn is never enabled: named, it is refused
   * (`PROMOTION_WITHDRAWN`); in an enable of every version, it is skipped.
   */
  async enable(ref: WorkflowDefinitionRef, options: VersionStatusOptions = {}): Promise<number> {
    return this.setVersionStatus(ref, 'disabled', 'published', options);
  }

  /**
   * Promote reviewed content to the trusted tier (WP-34, decision D2). Callers
   * decide who may; the store only writes.
   *
   * The content is named by its `contentHash`. It is read from the draft when
   * the draft holds it, else from the newest published version that does,
   * and the hash is computed again from that text; when neither holds it,
   * nothing is written (`PROMOTION_CONTENT_CHANGED`). The content is written
   * as a new published version with its own number, `trustTier: 'trusted'`
   * and a promotion record. A tier never changes in place: earlier versions
   * keep theirs, and anything published afterwards is restricted.
   */
  async promote(ref: WorkflowDefinitionRef, options: PromoteWorkflowOptions): Promise<PromoteWorkflowResult> {
    const { ownerId, nameSpace, name } = this.resolveRef(ref);
    await this.assertWritable(nameSpace);
    if (!options || typeof options !== 'object') fail('INVALID_INPUT', 'promote needs options');
    const contentHash = typeof options.contentHash === 'string' ? options.contentHash.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(contentHash)) fail('INVALID_INPUT', 'contentHash must be the sha256 hex hash of the reviewed content');
    const actor = requireHexId(options.actorId, 'INVALID_INPUT', 'The actor id');
    if (options.version !== undefined && options.version !== null && !isValidDefinitionVersion(options.version)) {
      fail('INVALID_VERSION', `Version '${String(options.version)}' is not MAJOR.MINOR.PATCH`);
    }

    const draft = await this.findDraft(nameSpace, name);
    if (!draft) fail('NOT_FOUND', `No workflow named '${name}' in ${nameSpace}`);

    const holds = (record: WorkflowDefinitionRecord): boolean =>
      record.contentHash === contentHash && workflowContentHash(record.yaml || '', nameSpace, name) === contentHash;

    let source: WorkflowDefinitionRecord | null = holds(draft) ? draft : null;
    let sourceVersion: string | null = null;
    if (!source) {
      const published = (await this.model
        .find({ nameSpace, name, status: 'published', deletedAt: null, contentHash })
        .lean<WorkflowDefinitionRecord[]>())
        .filter(holds);
      const newest = this.newest(published);
      if (newest) {
        source = newest;
        sourceVersion = String(newest.version);
      }
    }
    if (!source) {
      fail('PROMOTION_CONTENT_CHANGED', `Neither the draft nor a published version of '${name}' holds the content ${contentHash}`);
    }

    const parsed = parseYaml(source.yaml || '');
    if (parsed.ok === false) fail('INVALID_DEFINITION', `The content of '${name}' is not a valid workflow definition`, parsed.errors);
    const { document } = parsed;

    const versions = await this.model
      .find({ nameSpace, name, status: { $ne: 'draft' } })
      .select({ version: 1 })
      .lean<Pick<WorkflowDefinitionRecord, 'version'>[]>();
    const newestVersion = newestDefinitionVersion(versions.map((doc) => doc.version).filter(isValidDefinitionVersion));
    const version = this.chooseVersion(newestVersion, options.version);

    document.set('nameSpace', nameSpace);
    document.set('name', name);
    document.set('version', version);
    const yaml = String(document);
    if (workflowContentHash(yaml, nameSpace, name) !== contentHash) {
      fail('PROMOTION_CONTENT_CHANGED', `The content of '${name}' changed while it was being promoted`);
    }
    const validation = this.getParser().parseFromString(yaml);
    if (!validation.success) {
      fail('INVALID_DEFINITION', `The content of '${name}' is not a valid workflow definition`, validation.errors);
    }

    const now = this.now();
    const note = typeof options.note === 'string' && options.note.trim() !== '' ? options.note.trim().slice(0, 2000) : null;
    try {
      const created = await this.model.create({
        nameSpace,
        name,
        version,
        status: 'published',
        title: draft.title,
        description: draft.description,
        tags: draft.tags || [],
        yaml,
        designer: source.designer ?? null,
        contentHash,
        ownerId: draft.ownerId,
        clientId: draft.clientId,
        clientKey: draft.clientKey,
        access: draft.access,
        trustTier: 'trusted',
        promotion: {
          version,
          contentHash,
          promotedBy: new mongoose.Types.ObjectId(actor),
          promotedAt: now,
          sourceVersion,
          note,
          selfPromotion: actor === ownerId,
          withdrawnAt: null,
          withdrawnBy: null,
          withdrawalReason: null,
        },
        secrets: source.secrets || [],
        createdAt: now,
        updatedAt: now,
        updatedBy: new mongoose.Types.ObjectId(actor),
        deletedAt: null,
      });
      return { definition: created.toObject() as WorkflowDefinitionRecord, sourceVersion, warnings: validation.warnings || [] };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        fail('VERSION_CONFLICT', `Version ${version} of '${name}' was published by another request`);
      }
      throw error;
    }
  }

  /**
   * Withdraw the promotion of one version (WP-34). The version is disabled,
   * as `disable` does, and its promotion record is marked withdrawn in the
   * same write, so it can never be enabled again (`enable` refuses it). Runs
   * in flight finish. Returns the updated version.
   */
  async withdrawPromotion(
    ref: WorkflowDefinitionRef,
    versionValue: string,
    options: WithdrawPromotionOptions,
  ): Promise<WorkflowDefinitionRecord> {
    const { nameSpace, name } = this.resolveRef(ref);
    await this.assertWritable(nameSpace);
    if (!isValidDefinitionVersion(versionValue)) fail('INVALID_VERSION', `Version '${String(versionValue)}' is not MAJOR.MINOR.PATCH`);
    const actor = requireHexId(options?.actorId, 'INVALID_INPUT', 'The actor id');
    const reason = typeof options?.reason === 'string' ? options.reason.trim().slice(0, 2000) : '';
    if (!reason) fail('INVALID_INPUT', 'A withdrawal needs a reason');
    const version = canonicalVersion(versionValue);

    const current = await this.model
      .findOne({ nameSpace, name, version, deletedAt: null })
      .lean<WorkflowDefinitionRecord>();
    if (!current || current.status === 'draft') fail('NOT_FOUND', `'${name}' has no version ${version}`);
    const promotion = (current as any).promotion;
    if (!promotion || typeof promotion !== 'object') fail('NOT_PROMOTED', `Version ${version} of '${name}' was not promoted`);
    if (promotion.withdrawnAt) fail('NOT_PROMOTED', `The promotion of version ${version} of '${name}' was already withdrawn`);

    const now = this.now();
    const updated = await this.model
      .findOneAndUpdate(
        { _id: current._id, deletedAt: null, 'promotion.withdrawnAt': null },
        {
          $set: {
            status: 'disabled',
            promotion: {
              ...promotion,
              withdrawnAt: now,
              withdrawnBy: new mongoose.Types.ObjectId(actor),
              withdrawalReason: reason,
            },
            updatedAt: now,
            updatedBy: new mongoose.Types.ObjectId(actor),
          },
        },
        { new: true, runValidators: true },
      )
      .lean<WorkflowDefinitionRecord>();
    if (!updated) fail('NOT_PROMOTED', `The promotion of version ${version} of '${name}' was already withdrawn`);
    return updated;
  }

  /**
   * Soft delete a workflow: its draft and every version get `deletedAt`.
   * Nothing is removed, and the version numbers stay taken. Returns how many
   * documents changed.
   */
  async softDelete(ref: WorkflowDefinitionRef, actorId?: IdLike): Promise<number> {
    const { ownerId, nameSpace, name } = this.resolveRef(ref);
    await this.assertWritable(nameSpace);
    const now = this.now();
    const result = await this.model.updateMany(
      { nameSpace, name, deletedAt: null },
      { $set: { deletedAt: now, updatedAt: now, updatedBy: this.actor(actorId, ownerId) } },
    );
    if (!result.modifiedCount) fail('NOT_FOUND', `No workflow named '${name}' in ${nameSpace}`);
    return result.modifiedCount;
  }

  /**
   * Soft delete one published or disabled version: it gets `deletedAt`, is
   * never returned by `getByName` again, and its version number stays taken.
   * The draft and the other versions are untouched. Returns how many
   * documents changed (0 or 1).
   */
  async softDeleteVersion(ref: WorkflowDefinitionRef, version: string, actorId?: IdLike): Promise<number> {
    const { ownerId, nameSpace, name } = this.resolveRef(ref);
    await this.assertWritable(nameSpace);
    if (!isValidDefinitionVersion(version)) fail('INVALID_VERSION', `Version '${String(version)}' is not MAJOR.MINOR.PATCH`);
    const now = this.now();
    const result = await this.model.updateMany(
      { nameSpace, name, version: canonicalVersion(version), status: { $ne: 'draft' }, deletedAt: null },
      { $set: { deletedAt: now, updatedAt: now, updatedBy: this.actor(actorId, ownerId) } },
    );
    return result.modifiedCount || 0;
  }

  /* ----------------------------- reads ----------------------------------- */

  async getById(id: IdLike, options: { includeDeleted?: boolean } = {}): Promise<WorkflowDefinitionRecord | null> {
    const hex = toHexId(id);
    if (!hex) return null;
    const filter: Record<string, unknown> = { _id: new mongoose.Types.ObjectId(hex) };
    if (!options.includeDeleted) filter.deletedAt = null;
    return this.model.findOne(filter).lean<WorkflowDefinitionRecord>();
  }

  /** The working copy of a workflow. */
  async getDraft(ref: WorkflowDefinitionRef): Promise<WorkflowDefinitionRecord | null> {
    const { nameSpace, name } = this.resolveRef(ref);
    return this.findDraft(nameSpace, name);
  }

  /**
   * A published version by `nameSpace` and `name`: the pinned `version`, or
   * else the newest. Disabled, deleted and draft documents are never returned.
   */
  async getByName(nameSpace: string, name: string, version?: string): Promise<WorkflowDefinitionRecord | null> {
    if (typeof nameSpace !== 'string' || typeof name !== 'string') return null;
    const filter: Record<string, unknown> = { nameSpace, name, status: 'published', deletedAt: null };
    if (version !== undefined && version !== null) {
      if (!isValidDefinitionVersion(version)) return null;
      return this.model.findOne({ ...filter, version: canonicalVersion(version) }).lean<WorkflowDefinitionRecord>();
    }
    const candidates = await this.model
      .find(filter)
      .select({ _id: 1, version: 1 })
      .lean<Pick<WorkflowDefinitionRecord, '_id' | 'version'>[]>();
    const newest = this.newest(candidates);
    if (!newest) return null;
    return this.model.findOne({ _id: newest._id, ...filter }).lean<WorkflowDefinitionRecord>();
  }

  /** An owner's documents: drafts and versions, sorted by name then age. */
  async listByOwner(ownerIdValue: IdLike, filter: ListByOwnerFilter = {}): Promise<WorkflowDefinitionRecord[]> {
    const ownerId = requireHexId(ownerIdValue, 'INVALID_OWNER', 'The owner id');
    const query: Record<string, unknown> = { ownerId: new mongoose.Types.ObjectId(ownerId) };
    if (!filter.includeDeleted) query.deletedAt = null;
    if (filter.name !== undefined) query.name = filter.name;
    if (filter.status !== undefined) query.status = this.statusFilter(filter.status);
    return this.model.find(query).sort({ name: 1, createdAt: 1 }).lean<WorkflowDefinitionRecord[]>();
  }

  /** A client's documents, never deleted ones, with simple filters and paging. */
  async listByClient(clientIdValue: IdLike, filter: ListByClientFilter = {}): Promise<WorkflowDefinitionRecord[]> {
    const clientId = requireHexId(clientIdValue, 'INVALID_CLIENT', 'The client id');
    const query: Record<string, unknown> = {
      clientId: new mongoose.Types.ObjectId(clientId),
      deletedAt: null,
    };
    if (filter.ownerId !== undefined) {
      query.ownerId = new mongoose.Types.ObjectId(requireHexId(filter.ownerId, 'INVALID_OWNER', 'The owner id'));
    }
    if (filter.status !== undefined) query.status = this.statusFilter(filter.status);
    if (filter.visibility !== undefined) {
      if (!(WORKFLOW_DEFINITION_VISIBILITIES as readonly string[]).includes(filter.visibility)) {
        fail('INVALID_INPUT', `Unknown visibility '${String(filter.visibility)}'`);
      }
      query['access.visibility'] = filter.visibility;
    }
    if (filter.nameSpace !== undefined) query.nameSpace = filter.nameSpace;
    if (filter.name !== undefined) query.name = filter.name;
    if (filter.tag !== undefined) query.tags = filter.tag;

    const skip = Math.max(0, Math.floor(Number(filter.skip) || 0));
    const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(Number(filter.limit) || DEFAULT_LIST_LIMIT)));
    return this.model
      .find(query)
      .sort({ nameSpace: 1, name: 1, createdAt: 1 })
      .skip(skip)
      .limit(limit)
      .lean<WorkflowDefinitionRecord[]>();
  }

  /* ----------------------------- runner reads (WP-31) -------------------- */

  /**
   * Whether the model's database connection is open. A model with no
   * connection state (the in-memory stand-in) counts as available. The
   * runner asks before reading, so a server with no database does not wait
   * for Mongoose to give up on a buffered query.
   */
  isAvailable(): boolean {
    const readyState = (this.model as unknown as { db?: { readyState?: unknown } })?.db?.readyState;
    return typeof readyState !== 'number' || readyState === CONNECTED_STATE;
  }

  /**
   * Every version the runner should hold: published, not deleted. Oldest
   * change first.
   */
  async listRunnable(): Promise<WorkflowDefinitionRecord[]> {
    return this.model
      .find({ status: 'published', deletedAt: null })
      .sort({ updatedAt: 1 })
      .lean<WorkflowDefinitionRecord[]>();
  }

  /**
   * Every version (never a draft) whose `updatedAt` is later than `since`,
   * disabled and deleted ones included, oldest change first; all of them when
   * `since` is null. `watermark` is the newest `updatedAt` returned, or null.
   *
   * Publishing, disabling, enabling, deleting and changing the access block
   * all set `updatedAt`, so this is how a server learns what another changed.
   */
  async changedSince(since: Date | null): Promise<{ definitions: WorkflowDefinitionRecord[]; watermark: Date | null }> {
    const filter: Record<string, unknown> = { status: { $ne: 'draft' } };
    if (since) filter.updatedAt = { $gt: since };
    const definitions = await this.model.find(filter).sort({ updatedAt: 1 }).lean<WorkflowDefinitionRecord[]>();
    let watermark: Date | null = null;
    for (const definition of definitions) {
      const at = definition.updatedAt ? new Date(definition.updatedAt) : null;
      if (at && (!watermark || at.getTime() > watermark.getTime())) watermark = at;
    }
    return { definitions, watermark };
  }

  /** Every version of one workflow (never the draft), disabled and deleted ones included. */
  async listVersions(nameSpace: string, name: string): Promise<WorkflowDefinitionRecord[]> {
    if (typeof nameSpace !== 'string' || typeof name !== 'string') return [];
    return this.model
      .find({ nameSpace, name, status: { $ne: 'draft' } })
      .sort({ updatedAt: 1 })
      .lean<WorkflowDefinitionRecord[]>();
  }

  /* ----------------------------- internals ------------------------------- */

  private resolveRef(ref: WorkflowDefinitionRef): { ownerId: string; nameSpace: string; name: string } {
    if (!ref || typeof ref !== 'object') fail('INVALID_INPUT', 'A workflow reference needs an owner and a name');
    const ownerId = requireHexId(ref.ownerId, 'INVALID_OWNER', 'The owner id');
    const name = requireName(ref.name);
    return { ownerId, nameSpace: userWorkflowNamespace(ownerId), name };
  }

  private async assertWritable(nameSpace: string): Promise<void> {
    const source = this.reservedNamespaces;
    const reserved = typeof source === 'function' ? await source() : source;
    const wanted = nameSpace.toLowerCase();
    for (const entry of reserved || []) {
      if (typeof entry === 'string' && entry.toLowerCase() === wanted) {
        fail('RESERVED_NAMESPACE', `The namespace '${nameSpace}' is reserved and cannot hold user workflows`);
      }
    }
  }

  private async findDraft(nameSpace: string, name: string): Promise<WorkflowDefinitionRecord | null> {
    return this.model
      .findOne({ nameSpace, name, status: 'draft', deletedAt: null })
      .lean<WorkflowDefinitionRecord>();
  }

  private newest<T extends { version?: string | null }>(docs: T[]): T | null {
    return docs.reduce<T | null>((newest, doc) => {
      if (!isValidDefinitionVersion(doc.version)) return newest;
      if (newest === null) return doc;
      return compareDefinitionVersions(doc.version as string, newest.version as string) > 0 ? doc : newest;
    }, null);
  }

  private chooseVersion(newestVersion: string | null, requested?: string): string {
    if (requested === undefined || requested === null) {
      return newestVersion ? bumpPatchVersion(newestVersion) : INITIAL_WORKFLOW_VERSION;
    }
    const version = canonicalVersion(requested);
    if (newestVersion && compareDefinitionVersions(version, newestVersion) <= 0) {
      fail('VERSION_NOT_HIGHER', `Version ${version} is not higher than the newest version, ${newestVersion}`);
    }
    return version;
  }

  private normaliseAccess(
    access: WorkflowDefinitionAccessInput,
    ownerId: string,
    clientKey: string,
  ): IWorkflowDefinitionAccess {
    if (!access || typeof access !== 'object') fail('INVALID_ACCESS', 'The access block is required');
    if (!(WORKFLOW_DEFINITION_VISIBILITIES as readonly string[]).includes(access.visibility)) {
      fail('INVALID_ACCESS', `visibility must be one of ${WORKFLOW_DEFINITION_VISIBILITIES.join(', ')}`);
    }
    return {
      ownerId,
      clients: [clientKey],
      visibility: access.visibility,
      roles: cleanStrings(access.roles, 'INVALID_ACCESS', 'roles'),
      organizations: cleanIds(access.organizations, 'organizations'),
      businessUnits: cleanIds(access.businessUnits, 'businessUnits'),
      users: cleanIds(access.users, 'users'),
      teams: cleanIds(access.teams, 'teams'),
    };
  }

  private async setVersionStatus(
    ref: WorkflowDefinitionRef,
    from: WorkflowDefinitionStatus,
    to: WorkflowDefinitionStatus,
    options: VersionStatusOptions,
  ): Promise<number> {
    const { ownerId, nameSpace, name } = this.resolveRef(ref);
    await this.assertWritable(nameSpace);
    if (!(await this.findDraft(nameSpace, name))) fail('NOT_FOUND', `No workflow named '${name}' in ${nameSpace}`);

    const filter: Record<string, unknown> = { nameSpace, name, status: from, deletedAt: null };
    if (options.version !== undefined && options.version !== null) {
      if (!isValidDefinitionVersion(options.version)) {
        fail('INVALID_VERSION', `Version '${String(options.version)}' is not MAJOR.MINOR.PATCH`);
      }
      const version = canonicalVersion(options.version);
      const exists = await this.model
        .findOne({ nameSpace, name, version, deletedAt: null })
        .lean<WorkflowDefinitionRecord>();
      if (!exists) fail('NOT_FOUND', `'${name}' has no version ${version}`);
      if (to === 'published' && (exists as any).promotion?.withdrawnAt) {
        fail('PROMOTION_WITHDRAWN', `The promotion of version ${version} of '${name}' was withdrawn; it cannot be enabled again`);
      }
      filter.version = version;
    }
    // A version whose promotion was withdrawn stays disabled (WP-34).
    if (to === 'published') filter['promotion.withdrawnAt'] = null;
    const result = await this.model.updateMany(filter, {
      $set: { status: to, updatedAt: this.now(), updatedBy: this.actor(options.actorId, ownerId) },
    });
    return result.modifiedCount || 0;
  }

  private statusFilter(status: WorkflowDefinitionStatus | WorkflowDefinitionStatus[]): unknown {
    return Array.isArray(status) ? { $in: status } : status;
  }

  private actor(actorId: IdLike | undefined, ownerId: string): mongoose.Types.ObjectId {
    const hex = actorId === undefined ? ownerId : requireHexId(actorId, 'INVALID_INPUT', 'The actor id');
    return new mongoose.Types.ObjectId(hex);
  }

  private getParser(): YamlFlowParser {
    if (!this.parser) this.parser = new YamlFlowParser();
    return this.parser;
  }
}

export default WorkflowDefinitionStore;

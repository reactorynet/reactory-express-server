/**
 * The authority a workflow run acts with, when it is a shared run.
 *
 * A **shared run** is a run of a user-owned definition whose run identity is
 * not the definition's owner: someone the workflow is shared with, or a
 * workflow administrator, started it or scheduled it. A run that a shared run
 * starts through `invoke_workflow` is a shared run too, whatever it runs, and
 * so on down the chain. Every other run (the owner's own runs, and runs of
 * module and catalog definitions that no shared run started) is not shared and
 * keeps the rules it had.
 *
 * A shared run acts with no more authority than the owner (or owners) whose
 * workflow it runs, and with no secret its starter did not hand over:
 *
 * - `${secrets.NAME}` written in a definition does not resolve.
 * - A `{ "$secret": "NAME" }` marker resolves only where the starter put it:
 *   in the inputs passed when starting, or in their own schedule's properties.
 *   A run started by another run gets its inputs from a definition, so no
 *   marker resolves in it.
 * - `invoke_workflow` may start only what every constraining owner may start,
 *   as well as the run's own user.
 * - `service_invoke` may call only methods allowed for shared runs.
 *
 * The run records this at start, beside `__identity` and `__origin`, as
 * `__authority` in the engine instance data. The server writes it and nothing
 * else does: a YAML run's start data goes under `inputs`, and the runner sets
 * the top-level keys after; a code run's start data is overwritten by the
 * stamp; steps and expressions are handed `inputs`, `variables`, `env` and
 * `stepResults`, never the instance data itself. As a second line, the engine
 * binds a user-owned definition's owner into its steps when it builds the
 * definition, so a run of it by anyone else is shared even if its record were
 * missing.
 */
import { forEachSecretMarkerAt, secretMarkerName } from '../secrets/SecretReferences';

/** Key of the run's authority in the engine instance data. */
export const RUN_AUTHORITY_KEY = '__authority';

/** An owner whose authority bounds a shared run, in the client of their workflow. */
export interface IRunAuthorityOwner {
  /** User id (hex) of the owner. */
  userId: string;
  /** Key of the client the owner's workflow belongs to; the owner is checked there. */
  clientKey: string;
}

/** A secret marker the starter put in the run's inputs, and where. */
export interface IStarterSecret {
  /** Keys from the run's inputs down to the marker; array indices as text. */
  path: string[];
  /** The keychain name the marker refers to. */
  name: string;
}

/** What a run records about its authority (`__authority`). */
export interface IWorkflowRunAuthority {
  /** Whether the run is a shared run. */
  shared: boolean;
  /** Owners whose authority bounds the run. Empty when not shared. */
  owners: IRunAuthorityOwner[];
  /** Markers the starter passed. Empty when not shared, and always empty for a run started by another run. */
  starterSecrets: IStarterSecret[];
  /** Whether another run started this one: its inputs come from a definition, not a person. */
  startedByRun: boolean;
}

/** The authority as a step sees it. Read-only; built by the engine adapter. */
export type StepRunAuthority = Readonly<{
  shared: boolean;
  owners: ReadonlyArray<Readonly<IRunAuthorityOwner>>;
  starterSecrets: ReadonlyArray<Readonly<IStarterSecret>>;
  startedByRun: boolean;
}>;

/**
 * A promoted version, as the builder binds it into the steps of its build
 * (WP-37): what a step approval request names and its fingerprint covers.
 * Never read from instance data.
 */
export interface IBoundDefinition {
  readonly nameSpace: string;
  readonly name: string;
  readonly version: string;
  /** The promoted content hash of this version. */
  readonly contentHash: string;
  /** The definition's top-level steps, for listing its privileged steps. */
  readonly steps: ReadonlyArray<unknown>;
}

/** The owner of a user-owned definition, bound into its steps at build time. */
export interface IDefinitionOwner {
  ownerId: string;
  clientKey: string;
  /** Set for a promoted version only (WP-37). */
  definition?: IBoundDefinition;
  /** Given to the builder for a promoted version; the builder binds `definition` from it. */
  contentHash?: string;
}

const NOT_SHARED: IWorkflowRunAuthority = Object.freeze({
  shared: false,
  owners: [],
  starterSecrets: [],
  startedByRun: false,
}) as IWorkflowRunAuthority;

const idText = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  return String(value).trim().toLowerCase();
};

const plainText = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  return String(value).trim();
};

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

function normaliseOwner(value: unknown): IRunAuthorityOwner | null {
  if (!isPlainObject(value)) return null;
  const userId = idText(value.userId);
  const clientKey = plainText(value.clientKey);
  return userId && clientKey ? { userId, clientKey } : null;
}

function addOwner(owners: IRunAuthorityOwner[], owner: IRunAuthorityOwner | null): void {
  if (!owner) return;
  if (owners.some((known) => known.userId === owner.userId && known.clientKey === owner.clientKey)) return;
  owners.push({ ...owner });
}

function normaliseStarterSecret(value: unknown): IStarterSecret | null {
  if (!isPlainObject(value)) return null;
  const name = plainText(value.name);
  if (!name || !Array.isArray(value.path)) return null;
  return { path: value.path.map((key: unknown) => String(key)), name };
}

/**
 * A well-formed authority from whatever is stored, or null when nothing is.
 * Anything that is not understood counts against the run: a record that says
 * `shared` keeps it, and no unreadable entry can widen it.
 */
export function normaliseRunAuthority(value: unknown): IWorkflowRunAuthority | null {
  if (!isPlainObject(value)) return null;
  const owners: IRunAuthorityOwner[] = [];
  (Array.isArray(value.owners) ? value.owners : []).forEach((owner: unknown) => addOwner(owners, normaliseOwner(owner)));
  const starterSecrets = (Array.isArray(value.starterSecrets) ? value.starterSecrets : [])
    .map(normaliseStarterSecret)
    .filter((secret: IStarterSecret | null): secret is IStarterSecret => !!secret);
  const shared = value.shared !== false || owners.length > 0;
  return {
    shared,
    owners,
    starterSecrets: shared ? starterSecrets : [],
    startedByRun: value.startedByRun === true,
  };
}

/**
 * The markers in what a starter passed, with where each sits. A marker
 * without a valid name is left out: the engine refuses it wherever it is read.
 */
export function starterSecretMarkers(payload: unknown): IStarterSecret[] {
  const found: IStarterSecret[] = [];
  forEachSecretMarkerAt(payload, [], (marker, path) => {
    const name = secretMarkerName(marker);
    if (name) found.push({ path, name });
  });
  return found;
}

/** Whether the starter put a marker of this name at exactly this path. */
export function isStarterSecret(
  authority: { starterSecrets: ReadonlyArray<Readonly<IStarterSecret>> },
  path: readonly string[],
  name: string,
): boolean {
  return authority.starterSecrets.some((secret) =>
    secret.name === name
    && secret.path.length === path.length
    && secret.path.every((key, index) => key === path[index]));
}

/** The owner of a registry entry when it is a user-owned definition from the store; null otherwise. */
export function definitionOwnerOf(entry: { origin?: unknown; ownerId?: unknown; clientKey?: unknown } | null | undefined): IDefinitionOwner | null {
  if (!entry || entry.origin !== 'user') return null;
  const ownerId = idText(entry.ownerId);
  const clientKey = plainText(entry.clientKey);
  return ownerId && clientKey ? { ownerId, clientKey } : null;
}

export interface IRunAuthorityStart {
  /** The registry entry being started. */
  workflow: { origin?: unknown; ownerId?: unknown; clientKey?: unknown } | null | undefined;
  /** The user the run acts as (`__identity.userId`). */
  identityUserId?: unknown;
  /** How the run was started. */
  originKind: string;
  /** The authority of the run that started this one, for a start by another run. */
  parent?: unknown;
  /** What the starter passed: the inputs, or a schedule's properties. */
  payload?: unknown;
}

/**
 * The authority a run is stamped with at start.
 *
 * Shared when the run that started it was shared, or when it runs a
 * user-owned definition as someone other than its owner. The owners are the
 * parent's, plus this definition's owner when that is not the run's user.
 * The starter's markers are recorded only for a shared run a person or a
 * schedule started; a run started by another run records none.
 */
export function buildRunAuthority(start: IRunAuthorityStart): IWorkflowRunAuthority {
  const parent = start.parent === undefined || start.parent === null ? null : normaliseRunAuthority(start.parent);
  const startedByRun = start.originKind === 'workflow';
  const definitionOwner = definitionOwnerOf(start.workflow);
  const userId = idText(start.identityUserId);
  const sharedByDefinition = !!definitionOwner && definitionOwner.ownerId !== userId;
  const parentShared = parent?.shared === true;
  if (!parentShared && !sharedByDefinition) {
    return { ...NOT_SHARED, owners: [], starterSecrets: [], startedByRun };
  }
  const owners: IRunAuthorityOwner[] = [];
  if (parentShared) parent!.owners.forEach((owner) => addOwner(owners, owner));
  if (sharedByDefinition) addOwner(owners, { userId: definitionOwner!.ownerId, clientKey: definitionOwner!.clientKey });
  return {
    shared: true,
    owners,
    starterSecrets: startedByRun ? [] : starterSecretMarkers(start.payload),
    startedByRun,
  };
}

/**
 * The authority a step of a run acts with: the run's record, and, for a
 * user-owned definition, the owner the engine bound into the step at build
 * time. A run of a user-owned definition by anyone but its owner is shared
 * even without a record; a record never makes a run less shared.
 */
export function effectiveRunAuthority(
  data: unknown,
  definitionOwner: IDefinitionOwner | null | undefined,
  identityUserId: unknown,
): StepRunAuthority {
  const holder = isPlainObject(data) ? data : {};
  const recorded = Object.prototype.hasOwnProperty.call(holder, RUN_AUTHORITY_KEY)
    ? normaliseRunAuthority(holder[RUN_AUTHORITY_KEY])
    : null;
  const owner = definitionOwner && idText(definitionOwner.ownerId) && plainText(definitionOwner.clientKey)
    ? { userId: idText(definitionOwner.ownerId), clientKey: plainText(definitionOwner.clientKey) }
    : null;
  const sharedByDefinition = !!owner && owner.userId !== idText(identityUserId);

  const base = recorded ?? NOT_SHARED;
  const shared = base.shared || sharedByDefinition;
  const owners: IRunAuthorityOwner[] = [];
  if (base.shared) base.owners.forEach((known) => addOwner(owners, known));
  if (sharedByDefinition) addOwner(owners, owner);
  const authority = {
    shared,
    owners: Object.freeze(owners.map((known) => Object.freeze({ ...known }))),
    starterSecrets: Object.freeze(
      (shared ? base.starterSecrets : []).map((secret) => Object.freeze({ path: Object.freeze([...secret.path]) as any, name: secret.name })),
    ),
    startedByRun: base.startedByRun,
  };
  return Object.freeze(authority);
}

/** Whether a value is the authority a step was given, and it is shared. */
export const isSharedRunAuthority = (authority: unknown): boolean =>
  isPlainObject(authority) && (authority as any).shared === true;

/**
 * The authority a run passes to the runs it starts: its own, as recorded.
 * What the child is stamped with is decided by `buildRunAuthority`.
 */
export function parentAuthorityFor(authority: StepRunAuthority | null | undefined): IWorkflowRunAuthority | null {
  if (!authority || !authority.shared) return null;
  return {
    shared: true,
    owners: authority.owners.map((owner) => ({ ...owner })),
    starterSecrets: [],
    startedByRun: authority.startedByRun,
  };
}

/**
 * Whether a run of this registry entry by `userId` is a shared run on its own
 * account: the entry is a user-owned definition from the store and `userId`
 * is not its owner. Used where a run is planned rather than started, such as a
 * schedule.
 */
export function isSharedFor(
  entry: { origin?: unknown; ownerId?: unknown; clientKey?: unknown } | null | undefined,
  userId: unknown,
): boolean {
  const owner = definitionOwnerOf(entry);
  return !!owner && owner.ownerId !== idText(userId);
}

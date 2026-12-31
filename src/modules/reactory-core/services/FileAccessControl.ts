/**
 * File access control — the single place the per-file ACL is evaluated.
 *
 * WHY
 * ---
 * Until now the only access model a `ReactoryFile` had was global: `public` /
 * `published` booleans, i.e. "readable by every signed-in user" or "by nobody
 * but the owner". Sharing with ONE person was not expressible, which is why the
 * CDN exposure (REACTORY-302016408/20261231/4075309483) also had to introduce a
 * share model — an explicit, revocable grant is what makes "profile folders are
 * owner-only" liveable.
 *
 * The ACL record itself already existed as a GraphQL DTO
 * (`ReactoryFilePermissions`: roles, partnersIncluded/Excluded, usersIncluded/
 * Excluded) but was never stored or consulted. It is now persisted on the file
 * and evaluated HERE, so the GraphQL read path (`ReactoryFileService.canReadFile`)
 * and the served-asset path (`cdnAssetAccess.ts` -> `isFileSharedWith`) cannot
 * disagree.
 *
 * Posture: OWNER-ONLY by default. A file is readable beyond the owner only when
 * an ACL entry says so. A share is scoped to a single file, never a folder.
 */

import ReactoryFileModel from '@reactory/server-modules/reactory-core/models/CoreFile';

export interface IFileAclSubject {
  /** The caller's user id (hex string). */
  userId?: string;
  /** Roles the caller holds, for role-based grants. */
  roles?: string[];
}

/** Ids on a document can be ObjectIds, populated documents or plain strings. */
/**
 * String form of a user / organisation reference.
 *
 * A reference reaches this module in four shapes: an ObjectId, a hex string, a
 * populated mongoose document (id on `_id`, virtual `id`), or a plain stub that
 * carries `id`. The old body did `candidate.toString()` on whatever it found,
 * so a plain `{ id: 'abc' }` object stringified to "[object Object]" and matched
 * nobody — an owner could be refused their own file just because the caller
 * object was not a document.
 */
function idOf(value: any): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (value._id !== undefined && value._id !== null) return idOf(value._id);
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number') return value === -1 ? undefined : String(value);
  if (typeof value.toHexString === 'function') return value.toHexString();
  if (typeof value.id === 'string' && value.id.length > 0) return value.id;
  return undefined;
}

function toArray(value: any): any[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * The ACL entries on a file, in whichever shape the record happens to carry.
 *
 * `permissions` is stored as an array, but a legacy or hand-edited record may
 * hold a single object — both are honoured.
 */
function aclEntries(file: any): any[] {
  if (!file) return [];
  return toArray(file.permissions).filter((entry: any) => entry && typeof entry === 'object');
}

/**
 * True when an ACL entry on `file` explicitly grants this subject read access.
 *
 * `usersIndcluded` is the spelling the GraphQL DTO shipped with, so both it and
 * the corrected `usersIncluded` are honoured. An excluded user always wins over
 * an included one.
 */
export function fileAclGrantsUser(file: any, subject: IFileAclSubject): boolean {
  const entries = aclEntries(file);
  if (entries.length === 0) return false;

  const userId = subject.userId ? String(subject.userId) : undefined;
  const callerRoles = toArray(subject.roles).map((role: any) => String(role).toLowerCase());

  return entries.some((entry: any) => {
    const included = [...toArray(entry.usersIncluded), ...toArray(entry.usersIndcluded)]
      .map(idOf)
      .filter((id: string | undefined) => id !== undefined);
    const excluded = toArray(entry.usersExcluded)
      .map(idOf)
      .filter((id: string | undefined) => id !== undefined);

    if (userId && excluded.includes(userId)) return false;
    if (userId && included.includes(userId)) return true;

    const entryRoles = toArray(entry.roles).map((role: any) => String(role).toLowerCase());
    if (entryRoles.length === 0 || callerRoles.length === 0) return false;

    // A role grant of USER is the same thing `public: true` already says: every
    // signed-in user. Any other role must actually be held by the caller.
    return entryRoles.some((role: string) => role === 'user' || callerRoles.includes(role));
  });
}

/** Folder spellings a catalogued file may carry for a data-root-relative path. */
function folderCandidates(relativePath: string): string[] {
  const segments = relativePath.split('/').filter((segment) => segment.length > 0);
  const folder = segments.slice(0, -1).join('/');
  if (!folder) return ['', '/'];
  return Array.from(new Set([folder, `/${folder}`, `${folder}/`, `/${folder}/`]));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find the file record behind a data-root-relative path.
 *
 * `uploadFile` catalogues a file with `path` = the folder it was written to and
 * `alias` / `filename` = its name, so the record for
 * `profiles/{u}/files/{p}/home/docs/x.pdf` is
 * `{ path: 'profiles/{u}/files/{p}/home/docs', alias: 'x.pdf' }`.
 *
 * The CDN `link` is matched on the WHOLE relative path (anchored at the end), so
 * a file that merely shares a name with a shared one cannot borrow its grant.
 */
export async function findCataloguedFile(relativePath: string): Promise<any> {
  const segments = String(relativePath ?? '').split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;

  // A mongoose query with no live connection BUFFERS for 10 seconds before it
  // gives up — which would turn every private-asset 404 into a 10-second hang.
  // Decide on the connection state first: no connection, no share.
  const readyState = (ReactoryFileModel as any)?.db?.readyState;
  if (typeof readyState === 'number' && readyState !== 1) return null;

  const base = segments[segments.length - 1];
  const relative = segments.join('/');

  const query = {
    $or: [
      {
        $and: [
          { path: { $in: folderCandidates(relative) } },
          { $or: [{ alias: base }, { filename: base }] },
        ],
      },
      { path: { $in: [relative, `/${relative}`] } },
      { link: { $regex: `/${escapeRegExp(relative)}$` } },
    ],
  };

  const result = await ReactoryFileModel.findOne(query, {
    permissions: 1,
    owner: 1,
    uploadedBy: 1,
    public: 1,
    published: 1,
    path: 1,
    alias: 1,
    filename: 1,
    link: 1,
  }).lean();

  return result ?? null;
}

/**
 * Is this data-root-relative path explicitly shared with this caller?
 *
 * FAILS CLOSED: any error (database down, malformed record) answers `false`, so a
 * broken lookup never widens access. The CDN route relies on that.
 */
export async function isFileSharedWith(args: {
  relativePath: string;
  userId: string;
  roles?: string[];
}): Promise<boolean> {
  if (!args?.relativePath || !args?.userId) return false;
  try {
    const file = await findCataloguedFile(args.relativePath);
    if (!file) return false;
    return fileAclGrantsUser(file, { userId: args.userId, roles: args.roles });
  } catch {
    return false;
  }
}

export default isFileSharedWith;

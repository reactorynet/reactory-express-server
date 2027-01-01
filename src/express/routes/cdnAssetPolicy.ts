/**
 * CDN asset policy — a DENY-BY-DEFAULT allow-list for `/cdn`.
 *
 * WHY THIS EXISTS (security ticket REACTORY-302016408/20261231/4075309483)
 * -----------------------------------------------------------------------
 * The router used to end with `express.static(process.env.APP_DATA_ROOT)` behind
 * `passport.authenticate(['jwt', 'anonymous'])`. The anonymous strategy ALWAYS
 * succeeds, so every file under the data root — users' uploaded files, their AI
 * chat session logs, organization branding, `logging/*.gz`, `tmp/`, `imports/` —
 * was fetchable with no credentials at all.
 *
 * Two independent problems made that possible:
 *   1. the static root equalled the data root, so "in the data root" meant
 *      "publishable";
 *   2. `anonymous` is indistinguishable from a signed-in caller downstream.
 *
 * This module replaces (1) with an explicit allow-list and gives (2) a place to
 * be asked. Nothing in the data root is public unless a rule below says so; a new
 * directory dropped under APP_DATA_ROOT is therefore NOT served until someone
 * adds it to the allow-list.
 *
 * DECIDE ON THE FILE, NOT THE URL
 * -------------------------------
 * Same lesson as the archive guard (`serveArchivedWorkflowLog.ts`): serve-static
 * percent-decodes, joins and normalises before it opens anything, so a check on
 * the raw `req.path` misses `/profiles/%61bc/files/...`, `//`, `./`, `..` and
 * (on a case-insensitive volume) case variants. The decision is therefore made on
 * the resolved filesystem path:
 *   1. decode exactly once (a malformed escape is a bad path → 400),
 *   2. `path.resolve` against the static root (collapses `//`, `.` and `..`),
 *   3. `realpath` the longest existing prefix (resolves symlinks and canonicalises
 *      case on a case-insensitive filesystem),
 *   4. compute the path RELATIVE TO THE DATA ROOT and classify that.
 *
 * CLASSIFICATION
 * --------------
 *   public   — served to anyone: the public asset prefixes (themes, fonts, i18n,
 *              plugins, ui, wordnet, content, forms/images, forms/icons), plus the
 *              explicitly public profile/organisation sub-trees (default image,
 *              user/persona avatars, `organization/{orgId}/public/**`).
 *   private  — the user and organisation profile folders: only the owner, an
 *              ADMIN, a caller the file is explicitly shared with, or a holder of
 *              a valid signed asset token may read them (`cdnAssetAccess.ts`).
 *   denied   — everything else in the data root. 404.
 */

import * as path from 'path';

import { realpathLongestExisting, resolveStaticRoot } from './serveArchivedWorkflowLog';

/**
 * Prefixes that are public BY DESIGN. A request is only public when the resolved
 * relative path is INSIDE one of these prefixes (a directory itself is not).
 *
 * Keep this list short and deliberate: it is the whole of the public surface.
 */
export const CDN_PUBLIC_PREFIXES: ReadonlyArray<ReadonlyArray<string>> = [
  ['themes'],
  ['fonts'],
  ['i18n'],
  ['plugins'],
  ['ui'],
  ['wordnet'],
  ['content'],
  ['forms', 'images'],
  ['forms', 'icons'],
];

/**
 * Images that may be served from the public profile sub-tree: user and persona
 * avatars live directly in `profiles/{id}/` (`avatar.png`, `avatar_default.png`,
 * `reactor_bot.png`, …), so the public rule is "an image at the profile root or in
 * the persona-art folder", never anything deeper.
 */
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg|ico|avif)$/i;

/**
 * Subtrees of a user profile that hold private material. Everything else under
 * `profiles/` that is not an explicitly public asset is DENIED (not merely
 * private), so a new folder in a profile is not published by accident.
 */
const PRIVATE_PROFILE_SUBTREES: ReadonlyArray<string> = ['files', 'home', 'chats', 'personas'];

export type CdnAssetKind = 'public' | 'private' | 'denied';

export interface ICdnAssetOwner {
  kind: 'user' | 'organization';
  id: string;
}

export interface ICdnAssetClassification {
  kind: CdnAssetKind;
  owner?: ICdnAssetOwner;
  /** Which rule produced the classification (diagnostics / logs). */
  rule: string;
}

export interface ICdnAssetDecision {
  /**
   * 'bad-path' → the URL could not be decoded (400);
   * 'outside'  → the resolved file is not inside the data root (404);
   * otherwise the classification above.
   */
  kind: 'bad-path' | 'outside' | CdnAssetKind;
  /** Which rule produced the classification (diagnostics / logs). */
  rule: string;
  /** Owner of the folder the file lives in, for a private asset. */
  owner?: ICdnAssetOwner;
  /** POSIX path relative to the data root — what the request actually names. */
  relativePath?: string;
  /** Absolute path of the file the request would open. */
  file?: string;
}

interface ICdnPathResolution {
  kind: 'bad-path' | 'outside' | 'inside';
  relativePath?: string;
  file?: string;
}

/** Canonical data root per configured root (it does not move while running). */
const rootCache = new Map<string, string>();

/** Test hook: forget the cached canonical data roots. */
export function clearCdnAssetPathCache(): void {
  rootCache.clear();
}

function dataRootReal(staticRoot: string): string {
  const cached = rootCache.get(staticRoot);
  if (cached) return cached;
  const real = realpathLongestExisting(staticRoot);
  rootCache.set(staticRoot, real);
  return real;
}

/**
 * Resolve a request path to the file it would open, and express that as a POSIX
 * path relative to the data root.
 */
export function resolveCdnPath(
  rawPath: string,
  options: { staticRoot?: string } = {},
): ICdnPathResolution {
  const staticRoot = options.staticRoot || resolveStaticRoot();
  if (!staticRoot) return { kind: 'bad-path' };

  // 1. Decode once. A malformed escape is a bad request, not something to pass on.
  let decoded: string;
  try {
    decoded = decodeURIComponent(String(rawPath ?? ''));
  } catch {
    return { kind: 'bad-path' };
  }
  if (decoded.includes('\0')) return { kind: 'bad-path' };

  // 2. Resolve against the static root — collapses `//`, `.` and `..`.
  const rootResolved = path.resolve(staticRoot);
  const candidate = path.resolve(staticRoot, `.${decoded.startsWith('/') ? '' : '/'}${decoded}`);
  if (candidate !== rootResolved && !candidate.startsWith(`${rootResolved}${path.sep}`)) {
    // Outside the data root entirely: nothing here may be served.
    return { kind: 'outside' };
  }

  // 3 & 4. Canonicalise (symlinks + case folding) and compare with the root.
  const targetReal = realpathLongestExisting(candidate);
  const rootReal = dataRootReal(staticRoot);

  const exactInside = targetReal === rootReal || targetReal.startsWith(`${rootReal}${path.sep}`);
  const targetFold = targetReal.toLowerCase();
  const rootFold = rootReal.toLowerCase();
  const foldedInside = targetFold === rootFold || targetFold.startsWith(`${rootFold}${path.sep}`);
  if (!exactInside && !foldedInside) return { kind: 'outside' };

  const relative = exactInside
    ? path.relative(rootReal, targetReal)
    : path.relative(rootFold, targetFold);

  const posix = relative.split(path.sep).filter((segment) => segment.length > 0).join('/');
  if (!posix) {
    // The data root itself is not an asset.
    return { kind: 'outside' };
  }

  return { kind: 'inside', relativePath: posix, file: targetReal };
}

function startsWithPrefix(segments: string[], prefix: ReadonlyArray<string>): boolean {
  if (segments.length <= prefix.length) return false;
  return prefix.every((segment, index) => segments[index] === segment);
}

function isPublicProfileAsset(segments: string[], lower: string[]): boolean {
  // profiles/default/default.png
  if (lower[0] === 'profiles' && lower[1] === 'default' && lower.length === 3) {
    return IMAGE_FILE.test(segments[2]);
  }

  // profiles/{userId}/avatar.png — the only public file at the root of a profile.
  if (lower[0] === 'profiles' && lower.length === 3) {
    return IMAGE_FILE.test(segments[2]);
  }

  // profiles/{namespace}/personas/{persona}/avatar.png
  if (
    lower[0] === 'profiles'
    && lower[2] === 'personas'
    && lower.length === 5
  ) {
    return IMAGE_FILE.test(segments[4]);
  }

  return false;
}

/**
 * Classify a path that is already relative to the data root.
 *
 * Pure and total: every path gets an answer, and only an explicit rule yields
 * 'public'. Everything unrecognised is 'denied'.
 */
export function classifyCdnRelativePath(relativePath: string): ICdnAssetClassification {
  const segments = String(relativePath ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0);
  const lower = segments.map((segment) => segment.toLowerCase());

  if (segments.length === 0) return { kind: 'denied', rule: 'empty' };

  // 1. The public asset prefixes (themes, fonts, i18n, plugins, ui, wordnet,
  //    content, forms/images, forms/icons).
  for (const prefix of CDN_PUBLIC_PREFIXES) {
    if (startsWithPrefix(lower, prefix)) {
      return { kind: 'public', rule: `prefix:${prefix.join('/')}` };
    }
  }

  // 2. Public-by-design profile assets: the default image, user avatars and
  //    persona art. Nothing else in a profile is public.
  if (lower[0] === 'profiles' && isPublicProfileAsset(segments, lower)) {
    return { kind: 'public', rule: 'profile-public-asset' };
  }

  // 3. Organisation assets: only the explicit `public` sub-tree is public.
  if (lower[0] === 'organization') {
    if (lower.length >= 4 && lower[2] === 'public') {
      return { kind: 'public', rule: 'organization-public-subtree' };
    }
    if (lower.length >= 3) {
      return {
        kind: 'private',
        owner: { kind: 'organization', id: segments[1] },
        rule: 'organization-private',
      };
    }
    return { kind: 'denied', rule: 'organization-root' };
  }

  // 4. User profile folders: the private subtrees belong to the profile's user.
  if (lower[0] === 'profiles' && lower.length >= 4 && PRIVATE_PROFILE_SUBTREES.includes(lower[2])) {
    return {
      kind: 'private',
      owner: { kind: 'user', id: segments[1] },
      rule: `profile-private:${lower[2]}`,
    };
  }

  // 5. Everything else — logging, tmp, imports, www, templates, workflows,
  //    anything new — is refused. Deny by default.
  return { kind: 'denied', rule: 'not-allow-listed' };
}

/**
 * The single place a `/cdn` request is classified.
 *
 * Consumers (the private asset route and the static allow-list guard) both call
 * this, so the mounted routes cannot disagree about what is public.
 */
export function resolveCdnAssetDecision(
  rawPath: string,
  options: { staticRoot?: string } = {},
): ICdnAssetDecision {
  const resolved = resolveCdnPath(rawPath, options);

  if (resolved.kind === 'bad-path') return { kind: 'bad-path', rule: 'malformed-path' };
  if (resolved.kind === 'outside') return { kind: 'outside', rule: 'outside-data-root' };

  const classification = classifyCdnRelativePath(resolved.relativePath);

  return {
    ...classification,
    relativePath: resolved.relativePath,
    file: resolved.file,
  };
}

/** True when `rawPath` classifies as a public asset (used by tests/diagnostics). */
export function isPublicCdnAsset(rawPath: string, options: { staticRoot?: string } = {}): boolean {
  return resolveCdnAssetDecision(rawPath, options).kind === 'public';
}

export default resolveCdnAssetDecision;

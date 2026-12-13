/**
 * Code Cosmos (reactorynet/reactor-system-navigator) as an iframe app in the PWA.
 *
 * Opt-in: nothing is added unless REACTORY_NAVIGATOR_URL is set.
 *
 * - A path such as `/navigator/` means the navigator is served from the PWA's
 *   own origin. It then reads the PWA's stored session (`auth_token:<clientKey>`)
 *   itself, so no token is passed.
 * - A full URL such as `http://localhost:5173/` means another origin (local
 *   development). The session token is appended as `?auth_token=`, which the
 *   navigator removes from its address as soon as it has read it. That origin
 *   is also added to the client's CORS / public-key whitelist (see
 *   `codeCosmosWhitelistOrigin`), and the PWA's origin must be listed in the
 *   navigator's `embedding.allowedParentOrigins`.
 *
 * The frame URL is templated by `core.FramedWindow` with `{ data, reactory }`,
 * so it is passed through route `args` (used as-is) rather than
 * `componentProps` (templated earlier, without `reactory`).
 */
import Reactory from '@reactorynet/reactory-core';

export const CODE_COSMOS_ROUTE_KEY = 'code-cosmos';
export const CODE_COSMOS_ROUTE_PATH = '/cosmos';
export const CODE_COSMOS_COMPONENT_FQN = 'core.FramedWindow@1.0.0';
export const CODE_COSMOS_TITLE = 'Code Cosmos';

export type CodeCosmosLocation =
  | { kind: 'same-origin'; path: string }
  | { kind: 'cross-origin'; url: string; origin: string };

/**
 * Parse REACTORY_NAVIGATOR_URL. Returns null when it is unset or unusable:
 * not a root-relative path and not an absolute http(s) URL, or carrying a
 * fragment (which would swallow the appended token parameter).
 */
export const parseNavigatorUrl = (value: string | undefined): CodeCosmosLocation | null => {
  const raw = value?.trim();
  if (!raw) return null;

  if (raw.startsWith('/') && !raw.startsWith('//')) {
    return raw.includes('#') ? null : { kind: 'same-origin', path: raw };
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hash) return null;
  return { kind: 'cross-origin', url: url.href, origin: url.origin };
};

/** The iframe URL; for another origin it carries the session token placeholder. */
export const codeCosmosFrameUrl = (location: CodeCosmosLocation): string => {
  if (location.kind === 'same-origin') return location.path;
  const separator = location.url.includes('?') ? '&' : '?';
  // Literal `${...}`: resolved in the browser by core.FramedWindow's template.
  return `${location.url}${separator}auth_token=\${reactory.getAuthToken()}`;
};

export const codeCosmosRoute = (location: CodeCosmosLocation): Reactory.Routing.IReactoryRoute => ({
  key: CODE_COSMOS_ROUTE_KEY,
  title: CODE_COSMOS_TITLE,
  path: CODE_COSMOS_ROUTE_PATH,
  exact: true,
  public: false,
  roles: ['USER'],
  componentFqn: CODE_COSMOS_COMPONENT_FQN,
  args: [
    {
      key: 'frameProps',
      value: {
        type: 'object',
        frameProps: {
          url: codeCosmosFrameUrl(location),
          title: CODE_COSMOS_TITLE,
        },
      },
    },
  ],
});

export const codeCosmosMenuEntry = (ordinal: number): Reactory.UX.IMenuItem => ({
  ordinal,
  title: CODE_COSMOS_TITLE,
  link: CODE_COSMOS_ROUTE_PATH,
  icon: 'public',
  roles: ['USER', 'DEVELOPER', 'ADMIN'],
});

/** The origin to whitelist for a cross-origin navigator, or null when none is needed. */
export const codeCosmosWhitelistOrigin = (location: CodeCosmosLocation | null): string | null =>
  location?.kind === 'cross-origin' ? location.origin : null;

/** REACTORY_NAVIGATOR_URL as read at startup. */
export const codeCosmosLocation = (): CodeCosmosLocation | null =>
  parseNavigatorUrl(process.env.REACTORY_NAVIGATOR_URL);

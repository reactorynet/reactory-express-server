/**
 * The `core.WorkspaceGit@1.0.0` tenant flag for the reactory client.
 *
 * The flag itself is declared by the reactory-core module (`index.ts`,
 * `featureFlags`), which makes it discoverable. A module declaration is only the
 * definition — whether the feature is ON for a tenant is the per-tenant value in
 * the client configuration (`ReactoryClient.featureFlags`), reconciled on every
 * server start.
 *
 * `core.WorkspaceGit@1.0.0` defaults OFF: while it is off the server refuses every
 * workspace write and every git call with `FEATURE_DISABLED`, and `readWithGit`
 * returns `git: null` so no badge is drawn. This tenant turns it on.
 *
 * What is pinned here (all of it is load-bearing — a wrong shape silently
 * resolves to OFF):
 *
 *   - the FQN is spelled exactly as the module declares it (`core.WorkspaceGit@1.0.0`);
 *   - `enabled` is explicitly `true` AND `value` is `true`. The embedded
 *     ReactoryFeatureFlagValue schema defaults `enabled` to false, and both the
 *     server's `isWorkspaceGitEnabled` and the client's `useReactoryFeatureFlag`
 *     resolve `enabled !== false && value truthy` — so a missing `enabled` makes
 *     the entry silently OFF;
 *   - `roles` includes the roles the flag's declared viewer permission names
 *     (`USER`, `ADMIN`) — the client only receives an entry whose roles overlap
 *     the signed-in user's membership roles;
 *   - the entry is the only one for this FQN (a second, disabled entry would be
 *     indistinguishable from the first).
 */

import config from '../index';

interface IFeatureFlagEntryConfig {
  feature?: string;
  enabled?: boolean;
  value?: unknown;
  roles?: string[];
}

const FLAG_FQN = 'core.WorkspaceGit@1.0.0';
const DECLARED_VIEWER_ROLES = ['USER', 'ADMIN'];

const FLAGS = ((config as unknown as { featureFlags?: IFeatureFlagEntryConfig[] }).featureFlags ||
  []) as IFeatureFlagEntryConfig[];

const flagEntries = (): IFeatureFlagEntryConfig[] =>
  FLAGS.filter((entry) => entry && entry.feature === FLAG_FQN);

/** The tenant's single entry for the flag — the thing that turns the feature on. */
const workspaceGitFlag = (): IFeatureFlagEntryConfig => {
  const matches = flagEntries();
  if (matches.length !== 1) {
    throw new Error(
      `expected exactly one ${FLAG_FQN} entry in the reactory client featureFlags, found ` +
        `${matches.length}. The workspace/git feature stays OFF without it.`,
    );
  }
  return matches[0];
};

describe('reactory client — the core.WorkspaceGit@1.0.0 tenant flag', () => {
  it('declares exactly one entry for the flag', () => {
    expect(flagEntries()).toHaveLength(1);
  });

  it('turns the flag on: enabled true and value true (both are required)', () => {
    const entry = workspaceGitFlag();

    // `enabled` must be explicitly true — the schema defaults it to false and
    // the resolver requires `enabled !== false && value`.
    expect(entry.enabled).toBe(true);
    expect(entry.value).toBe(true);
  });

  it('grants the entry to the roles the flag declares as its viewer', () => {
    const entry = workspaceGitFlag();
    const roles = entry.roles || [];

    for (const role of DECLARED_VIEWER_ROLES) {
      expect(roles).toContain(role);
    }
  });

  it('does not grant the entry to ANON', () => {
    // The flag gates a server-side write surface; an anonymous caller must not
    // receive it.
    expect(workspaceGitFlag().roles || []).not.toContain('ANON');
  });
});

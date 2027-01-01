/**
 * The feature flag the workspace-and-git feature sits behind (WP-11).
 *
 * Declared in `reactory-core/index.ts` as `workspace-git` and configured per
 * tenant, like every other flag: the partner (`ReactoryClient`) carries a
 * `featureFlags` array whose entries name the flag by FQN —
 * `core.WorkspaceGit@1.0.0` — and carry `enabled` and `value`.
 *
 * **Off unless it is turned on.** Absent, `enabled: false` or a value that is
 * not truthy are all "off": the feature is beta, and a tenant that has not
 * configured it must not get it by default. That is the opposite default to
 * `core.AuthDirectiveStrict@1.0.0`, which is how the flag is *read* — the same
 * rule the PWA's `useReactoryFeatureFlag` applies, so the server and the
 * client cannot disagree about whether the feature is on for a request:
 *
 *   const { value } = useReactoryFeatureFlag('core.WorkspaceGit@1.0.0', false);
 *
 * The server is the authority. Every workspace write and every git call goes
 * through `assertWorkspaceGitEnabled`, so hiding the UI is a convenience and
 * not the control: a caller who invokes the mutation directly — a script, a
 * curl, a prompt-injected agent — gets `FEATURE_DISABLED`.
 */
import { WorkspaceError } from './workspaceFile';

/**
 * The flag as the platform spells it: `<nameSpace>.<name>@<version>`, the id
 * `workspace-git` with `nameSpace: 'core'`, `name: 'WorkspaceGit'`,
 * `version: '1.0.0'` (see `reactory-core/index.ts`).
 */
export const WORKSPACE_GIT_FLAG = 'core.WorkspaceGit@1.0.0';

/** The short id the flag is registered under, for messages and tests. */
export const WORKSPACE_GIT_FLAG_ID = 'workspace-git';

/** One tenant's value for a flag, as a `ReactoryClient.featureFlags` entry. */
interface IFlagValue {
  feature?: unknown;
  enabled?: unknown;
  value?: unknown;
}

/**
 * The client's own truthiness rule (`useReactoryFeatureFlag`): a flag is on
 * when `enabled` is not explicitly `false` and `value` is truthy. Restated
 * here so a tenant configuring `value: 'true'` gets the same answer on both
 * sides.
 */
const isTruthyValue = (value: unknown): boolean => value === true || value === 'true' || value === 1;

/**
 * The `featureFlags` array of the tenant on this request, or an empty list.
 * The partner is a plain document on the context (a Mongoose lean object in
 * production, a hand-written object in tests), so this is read defensively.
 */
const tenantFlags = (context: Reactory.Server.IReactoryContext): IFlagValue[] => {
  const partner = context?.partner as { featureFlags?: unknown } | undefined;
  const flags = partner?.featureFlags;
  return Array.isArray(flags) ? (flags as IFlagValue[]) : [];
};

/**
 * True when the workspace-and-git feature is enabled for this request's tenant.
 *
 * Fails closed: no context, no partner, no `featureFlags`, no entry for this
 * flag, `enabled: false` or an untruthy `value` all answer false.
 */
export function isWorkspaceGitEnabled(context: Reactory.Server.IReactoryContext): boolean {
  const flag = tenantFlags(context).find((entry) => entry && entry.feature === WORKSPACE_GIT_FLAG);
  if (!flag) return false;
  if (flag.enabled === false) return false;
  return isTruthyValue(flag.value);
}

/**
 * Refuse the call unless the feature is enabled — `FEATURE_DISABLED`.
 *
 * The refusal carries the code the client acts on and, in `details`, what an
 * administrator has to change: this is a configuration answer, not a bug, and
 * the person reading it is usually the one who can fix it.
 */
export function assertWorkspaceGitEnabled(context: Reactory.Server.IReactoryContext): void {
  if (isWorkspaceGitEnabled(context)) return;
  throw new WorkspaceError(
    'FEATURE_DISABLED',
    'The workspace and git feature is not enabled for this tenant',
    `Set the feature flag ${WORKSPACE_GIT_FLAG} (id "${WORKSPACE_GIT_FLAG_ID}") to enabled: true, value: true on the tenant to turn it on.`,
  );
}

export default assertWorkspaceGitEnabled;

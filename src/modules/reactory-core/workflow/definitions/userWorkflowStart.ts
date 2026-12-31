/**
 * What the runner checks before it starts a run of a user-owned definition
 * (WP-31).
 *
 * A restricted run can call services and start other workflows. Each step
 * rebuilds its Reactory context from the run's identity, and a run with no
 * user falls back to the system context, which is more than any user-owned
 * definition may have. So a run of a user-owned definition must carry a user,
 * and must run in the definition's own client: the client is the hard
 * boundary of a user-owned definition, and the run's tenant is taken from
 * the identity's client. A start that fails either check is refused before
 * an instance exists.
 *
 * The workflow service checks who may start a definition before it reaches
 * the runner. These checks hold for every other path too: schedules, the
 * REST routes, `invoke_workflow`, server code.
 */
import { isUserOwnedWorkflowEntry, looksUserOwnedWorkflowEntry } from './userWorkflowEntry';
import { isUserWorkflowsEnabled } from './userWorkflowsSwitch';

export type UserWorkflowStartErrorCode =
  | 'USER_WORKFLOW_NEEDS_USER'
  | 'USER_WORKFLOW_OTHER_CLIENT'
  | 'USER_WORKFLOW_MALFORMED'
  | 'USER_WORKFLOWS_NOT_ENABLED';

export class UserWorkflowStartError extends Error {
  readonly code: UserWorkflowStartErrorCode;

  constructor(code: UserWorkflowStartErrorCode, message: string) {
    super(message);
    this.name = 'UserWorkflowStartError';
    this.code = code;
  }
}

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value).trim());

/**
 * Throws `UserWorkflowStartError` unless a run of `entry` with `identity` may
 * start. Does nothing for a platform-owned entry.
 *
 * `identity` is the run's stamped identity (`__identity`): `userId` is the
 * user the run acts as, `partnerKey` the client it runs in.
 */
export function assertUserWorkflowRunIdentity(
  entry: { nameSpace: string; name: string; version: string; origin?: unknown; clientKey?: unknown } & Record<string, any>,
  identity: { userId?: unknown; partnerKey?: unknown } | null | undefined,
): void {
  if (!looksUserOwnedWorkflowEntry(entry)) return;
  const id = `${entry.nameSpace}.${entry.name}@${entry.version}`;
  if (!isUserOwnedWorkflowEntry(entry)) {
    throw new UserWorkflowStartError(
      'USER_WORKFLOW_MALFORMED',
      `Workflow ${id} looks user-owned but was not loaded from the definition store; it cannot be started`,
    );
  }
  if (!text(identity?.userId)) {
    throw new UserWorkflowStartError(
      'USER_WORKFLOW_NEEDS_USER',
      `Workflow ${id} is user-owned and must run as a user; the start names none`,
    );
  }
  const clientKey = text(entry.clientKey);
  if (!clientKey || text(identity?.partnerKey) !== clientKey) {
    throw new UserWorkflowStartError(
      'USER_WORKFLOW_OTHER_CLIENT',
      `Workflow ${id} belongs to another client and cannot run in '${text(identity?.partnerKey) || 'no client'}'`,
    );
  }
}

/**
 * Throws unless the client of a user-owned entry has turned user-owned
 * workflows on (`userWorkflowsSwitch.ts`). Platform entries pass. The runner
 * calls it on every start, so a start that did not come through the workflow
 * service (the scheduler, or code that calls the runner directly) is refused
 * as well. Runs already in flight are not affected.
 */
export async function assertUserWorkflowClientEnabled(
  entry: { nameSpace: string; name: string; version: string; origin?: unknown; clientKey?: unknown } & Record<string, any>,
  isEnabled: (client: string) => Promise<boolean> = isUserWorkflowsEnabled,
): Promise<void> {
  if (!looksUserOwnedWorkflowEntry(entry)) return;
  const clientKey = text(entry.clientKey);
  let enabled = false;
  try {
    enabled = !!clientKey && (await isEnabled(clientKey)) === true;
  } catch {
    enabled = false;
  }
  if (!enabled) {
    throw new UserWorkflowStartError(
      'USER_WORKFLOWS_NOT_ENABLED',
      `Workflow ${entry.nameSpace}.${entry.name}@${entry.version} cannot start: user-owned workflows are not enabled for this client`,
    );
  }
}

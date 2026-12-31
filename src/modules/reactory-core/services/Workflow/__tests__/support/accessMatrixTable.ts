/**
 * Who may do what to user-owned and platform workflows: the table the access
 * matrix runs (WP-62).
 *
 * Every cell comes from the plan's rules, not from what the code does:
 *
 * - workflows (section 3.2, decisions D5 to D8): platform roles, the client
 *   boundary, the owner, workflow administrators of the client (ADMIN,
 *   WORKFLOW_ADMIN; D7), private, sharing never grants edit or manage (D6),
 *   people and teams, locks (all must match, D5), the legacy default for
 *   platform workflows with no roles (view and start for signed-in users,
 *   never schedule; D8);
 * - runs (section 3.8): their starter, workflow administrators and operators
 *   of their client, platform roles. The owner of a shared workflow does not
 *   see other people's runs of it;
 * - schedules (section 3.4): personal schedules are their owner's, and a
 *   workflow administrator's of their client (D7);
 * - the keychain (section 3.6): a user's secrets are their own; nobody else,
 *   administrators included, reads or changes them (D7: "everything except
 *   secret values");
 * - D10: a run started by someone other than the owner of a user-owned
 *   workflow carries no more authority than the owner (not a cell here: the
 *   engine suites cover it).
 *
 * The resolvers' `@roles` and the REST routes' role checks are the coarse
 * first gate (section 3.1): a cell is allow only when the gate and the rule
 * both allow. A platform role held on the user document passes a gate only
 * when the gate names that role, as `User.hasRole` decides.
 *
 * The per-client switch for user-owned workflows (WP-62) is a dimension: with
 * it off, every cell on a user-owned resource (`USER_OWNED_RESOURCES`), and
 * creating a user-owned workflow, is deny. Runs are not user-owned resources:
 * they belong to whoever started them, stay visible to the run rule and can
 * be cancelled while the switch is off.
 *
 * A cell is written A (allow) or D (deny), one per principal in the order of
 * `PRINCIPALS`, or U where the rule is still under decision: such a cell is
 * not checked, and its row also shows as a skipped test with the question.
 */
import { PRINCIPALS, type PrincipalName } from './accessMatrixWorld';

export type MatrixResource =
  | 'openWorkflow'
  | 'lockedWorkflow'
  | 'privateWorkflow'
  | 'sharedWorkflow'
  | 'unitWorkflow'
  | 'openRun'
  | 'lockedRun'
  | 'privateRun'
  | 'sharedRun'
  | 'personalSchedule'
  | 'secret'
  | 'approvalRequest'
  | 'none';

export const WORKFLOWS: MatrixResource[] = ['openWorkflow', 'lockedWorkflow', 'privateWorkflow', 'sharedWorkflow', 'unitWorkflow'];
export const USER_WORKFLOWS: MatrixResource[] = ['privateWorkflow', 'sharedWorkflow', 'unitWorkflow'];
export const RUNS: MatrixResource[] = ['openRun', 'lockedRun', 'privateRun', 'sharedRun'];

/** Resources the switch covers. */
export const USER_OWNED_RESOURCES: ReadonlySet<MatrixResource> = new Set(['privateWorkflow', 'sharedWorkflow', 'unitWorkflow', 'personalSchedule']);

//                                     anon user author owner sUser sTeam sOrg sUnit op admin adminB platform
/** Not signed in; anyone signed in. */
export const ALL /*                 */ = 'A A A A A A A A A A A A';
export const NEVER /*               */ = 'D D D D D D D D D D D D';

// ── gates ─────────────────────────────────────────────────────────────────
/** `@roles(['USER'])`, the REST `user` routes, and SCHEDULE_CHANGE_ROLES / USER_WORKFLOW_ROLES (USER, ADMIN, WORKFLOW_ADMIN). */
export const SIGNED_IN /*           */ = 'D A A A A A A A A A A A';
/** ADMIN or WORKFLOW_ADMIN in the current client. */
export const WORKFLOW_ADMINS /*     */ = 'D D D D D D D D D A A D';
/** ADMIN, WORKFLOW_ADMIN or WORKFLOW_OPERATOR; also WORKFLOW_ADMIN or WORKFLOW_OPERATOR. */
export const WORKFLOW_STAFF /*      */ = 'D D D D D D D D A A A D';

// ── rules under decision ──────────────────────────────────────────────────
/**
 * Who may write or delete platform workflow definitions, and run a sweep that
 * reaches every client, on a server with more than one client: undecided.
 * Today a workflow administrator of any client may; the cells of
 * administrators and platform roles are left open until the rule is chosen.
 */
export const PLATFORM_WIDE_UNDECIDED = 'D D D D D D D D D U U U';
export const PLATFORM_WIDE_QUESTION = 'who may change platform definitions, or act on every client, on a server with several clients';

// ── rules: workflows ──────────────────────────────────────────────────────
/** `view` and `execute` (sharing grants both; the legacy default grants both). */
export const VIEW: Record<string, string> = {
  openWorkflow /*     */: 'D A A A A A A A A A A A', // D8: any signed-in user, in any client (no `clients`)
  lockedWorkflow /*   */: 'D D D D D D D D D A A A', // role lock at client level; adminB is a WORKFLOW_ADMIN where it acts
  privateWorkflow /*  */: 'D D D A D D D D D A D A', // owner, workflow admin of its client (D7), platform role
  sharedWorkflow /*   */: 'D D D A A A A D D A D A', // + users, teams, organisation lock
  unitWorkflow /*     */: 'D D D A D D D A D A D A', // + business unit lock
};
/** `schedule`: own schedules. The legacy default never grants it (D8). */
export const SCHEDULE: Record<string, string> = {
  openWorkflow /*     */: 'D D D D D D D D D A A A',
  lockedWorkflow /*   */: 'D D D D D D D D D A A A',
  privateWorkflow /*  */: VIEW.privateWorkflow,
  sharedWorkflow /*   */: VIEW.sharedWorkflow,
  unitWorkflow /*     */: VIEW.unitWorkflow,
};
/** `edit` and `manage`: never granted by sharing (D6). */
export const EDIT: Record<string, string> = {
  openWorkflow /*     */: PLATFORM_WIDE_UNDECIDED, // under decision on a server with several clients
  lockedWorkflow /*   */: PLATFORM_WIDE_UNDECIDED,
  privateWorkflow /*  */: 'D D D A D D D D D A D A', // owner, workflow admin of its client, platform role
  sharedWorkflow /*   */: 'D D D A D D D D D A D A',
  unitWorkflow /*     */: 'D D D A D D D D D A D A',
};
/** Authoring needs WORKFLOW_AUTHOR, a workflow admin role, or a platform role, in the current client (D1). */
export const AUTHORS /*             */ = 'D D A A D D D D D A A A';

// ── rules: runs ───────────────────────────────────────────────────────────
/** Starter, workflow admins and operators of the run's client, platform roles (section 3.8). */
export const RUN: Record<string, string> = {
  openRun /*          */: 'D A D D D D D D A A D A', // started by `user`
  lockedRun /*        */: 'D D D D D D D D A A D A', // started by `admin`
  privateRun /*       */: 'D D D A D D D D A A D A', // started by `owner`
  sharedRun /*        */: 'D D D D A D D D A A D A', // started by `sharedUser`; its owner does not see it
};

// ── rules: schedules and the keychain ─────────────────────────────────────
/** The owner's personal schedule: owner, workflow admin of its client, platform role. */
export const SCHEDULE_MANAGE /*     */ = 'D D D A D D D D D A D A';
/** Only the owner. */
export const OWNER_ONLY /*          */ = 'D D D A D D D D D D D D';

// ── rules: step approval (WP-37, decision D12) ────────────────────────────
/**
 * Who may see and answer a step approval request: the workflow's owner, and
 * ADMIN or WORKFLOW_ADMIN of the run's client acting from it. Not the
 * starter (sharedUser, who is no administrator), not others it is shared
 * with, not an operator, not another client's administrator, not a platform
 * role without one of those roles in the client (the same open question as
 * promotion).
 */
export const STEP_APPROVERS /*      */ = 'D D D A D D D D D A D D';

/** Cell-wise AND of vectors. */
export function and(...vectors: string[]): string {
  const split = vectors.map((vector) => vector.trim().split(/\s+/));
  split.forEach((cells) => {
    if (cells.length !== PRINCIPALS.length) throw new Error(`A row has ${cells.length} cells, not ${PRINCIPALS.length}`);
  });
  return PRINCIPALS.map((_p, index) => (split.every((cells) => cells[index] === 'A') ? 'A' : 'D')).join(' ');
}

export interface IMatrixRow {
  /** A GraphQL operation, `REST <method> <path>`, or `invoke_workflow`. */
  door: string;
  resource: MatrixResource;
  /** The expected cells with the switch on. */
  cells: string;
  /** The door creates or acts on user-owned workflows, so the switch covers it whatever the resource. */
  userWorkflowDoor?: boolean;
  /**
   * Some cells do not match the rule yet; the change is tracked by the
   * workflow program. The row keeps the rule's cells and is expected to fail
   * until the change lands; then remove this.
   */
  knownFinding?: string;
  /** The question still open for the U cells of this row. */
  undecided?: string;
}

const rows = (door: string, resources: MatrixResource[], cellsOf: (resource: MatrixResource) => string, extra: Partial<IMatrixRow> = {}): IMatrixRow[] =>
  resources.map((resource) => ({ door, resource, cells: cellsOf(resource), ...extra }));


/** The GraphQL operations of the workflow, schedule and keychain APIs. */
export const GRAPHQL_ROWS: IMatrixRow[] = [
  // Workflows: reads
  ...rows('workflows', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  ...rows('workflowRegistry', WORKFLOWS, (r) => and(WORKFLOW_STAFF, VIEW[r])),
  ...rows('workflow', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  ...rows('workflowWithId', WORKFLOWS, (r) => and(WORKFLOW_STAFF, VIEW[r])),
  ...rows('workflowYamlDefinition', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  ...rows('workflowStatus', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  // Workflows: start
  ...rows('startWorkflow', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  // Given a full id, as here; a bare name never reaches a user-owned workflow (WP-31).
  ...rows('startWorkflowLegacy', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  // Workflows: the platform catalog. A user namespace belongs to the
  // definition store (section 3.3): nobody writes it through the catalog.
  ...rows('saveWorkflowDefinition', ['openWorkflow', 'lockedWorkflow'], () => PLATFORM_WIDE_UNDECIDED, { undecided: PLATFORM_WIDE_QUESTION }),
  ...rows('saveWorkflowDefinition', USER_WORKFLOWS, () => NEVER),
  ...rows('saveWorkflowYaml', ['openWorkflow', 'lockedWorkflow'], () => PLATFORM_WIDE_UNDECIDED, { undecided: PLATFORM_WIDE_QUESTION }),
  ...rows('saveWorkflowYaml', USER_WORKFLOWS, () => NEVER),
  ...rows('deleteWorkflowDefinition', ['openWorkflow', 'lockedWorkflow'], () => PLATFORM_WIDE_UNDECIDED, { undecided: PLATFORM_WIDE_QUESTION }),
  ...rows('deleteWorkflowDefinition', USER_WORKFLOWS, () => NEVER),
  { door: 'validateWorkflowDefinition', resource: 'none', cells: SIGNED_IN },
  // User-owned definitions
  { door: 'createUserWorkflow', resource: 'none', cells: and(SIGNED_IN, AUTHORS), userWorkflowDoor: true },
  ...rows('userWorkflows', USER_WORKFLOWS, () => OWNER_ONLY),
  ...rows('userWorkflows(allOwners)', USER_WORKFLOWS, () => 'D D D D D D D D D A D A'),
  ...rows('userWorkflow', USER_WORKFLOWS, (r) => and(SIGNED_IN, EDIT[r])),
  ...rows('saveUserWorkflowDraft', USER_WORKFLOWS, (r) => and(SIGNED_IN, AUTHORS, EDIT[r])),
  ...rows('publishUserWorkflow', USER_WORKFLOWS, (r) => and(SIGNED_IN, AUTHORS, EDIT[r])),
  ...rows('disableUserWorkflow', USER_WORKFLOWS, (r) => and(SIGNED_IN, EDIT[r])),
  ...rows('enableUserWorkflow', USER_WORKFLOWS, (r) => and(SIGNED_IN, EDIT[r])),
  ...rows('setUserWorkflowAccess', USER_WORKFLOWS, (r) => and(SIGNED_IN, EDIT[r])),
  ...rows('deleteUserWorkflow', USER_WORKFLOWS, (r) => and(SIGNED_IN, EDIT[r])),
  // Promotion to the trusted tier and its withdrawal (WP-34, decision D2): a
  // workflow administrator of the workflow's client, never another client's,
  // and never the owner as such. A platform role passes only if it also holds
  // ADMIN or WORKFLOW_ADMIN there, as the gate names only those.
  ...rows('promoteUserWorkflow', USER_WORKFLOWS, (r) => and(WORKFLOW_ADMINS, EDIT[r])),
  ...rows('withdrawUserWorkflowPromotion', USER_WORKFLOWS, (r) => and(WORKFLOW_ADMINS, EDIT[r])),
  // Step approval requests (WP-37): read and answered by approvers only. The
  // switch covers them: off, nobody can list, read or answer one.
  { door: 'workflowStepApprovals', resource: 'approvalRequest', cells: and(SIGNED_IN, STEP_APPROVERS), userWorkflowDoor: true },
  { door: 'workflowStepApproval', resource: 'approvalRequest', cells: and(SIGNED_IN, STEP_APPROVERS), userWorkflowDoor: true },
  { door: 'answerWorkflowStepApproval', resource: 'approvalRequest', cells: and(SIGNED_IN, STEP_APPROVERS), userWorkflowDoor: true },
  // Runs
  ...rows('workflowInstances', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('workflowInstance', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('workflowExecutionHistory', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('workflowExecutionHistoryById', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('workflowExecutionHistoryByDefinitionId', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('searchWorkflowExecutionHistory', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('recentWorkflowExecutions', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('workflowInstanceLogFileUrl', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('pauseWorkflowInstance', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('resumeWorkflowInstance', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('cancelWorkflowInstance', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('signalWorkflowInstance', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('publishWorkflowEvent', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('recordWorkflowInstanceSalvage', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('acknowledgeWorkflowInstanceSalvage', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('deleteWorkflowExecutionHistory', RUNS, (r) => and(WORKFLOW_ADMINS, RUN[r])),
  ...rows('deleteWorkflowExecutionHistoryBatch', RUNS, (r) => and(WORKFLOW_ADMINS, RUN[r])),
  ...rows('clearWorkflowExecutionHistory', RUNS, (r) => and(WORKFLOW_ADMINS, RUN[r])),
  { door: 'workflowExecutionStats', resource: 'none', cells: SIGNED_IN },
  { door: 'sweepWorkflowInstances', resource: 'none', cells: PLATFORM_WIDE_UNDECIDED, undecided: PLATFORM_WIDE_QUESTION },
  // Schedules
  ...rows('createWorkflowSchedule', WORKFLOWS, (r) => and(SIGNED_IN, SCHEDULE[r])),
  { door: 'workflowSchedules', resource: 'personalSchedule', cells: and(WORKFLOW_STAFF, SCHEDULE_MANAGE) },
  { door: 'workflowSchedule', resource: 'personalSchedule', cells: and(WORKFLOW_STAFF, SCHEDULE_MANAGE) },
  // "My" schedules are the caller's own; administrators read others' through workflowSchedules.
  { door: 'myWorkflowSchedules', resource: 'personalSchedule', cells: OWNER_ONLY },
  { door: 'myWorkflowSchedule', resource: 'personalSchedule', cells: OWNER_ONLY },
  { door: 'updateWorkflowSchedule', resource: 'personalSchedule', cells: and(SIGNED_IN, SCHEDULE_MANAGE) },
  { door: 'startSchedule', resource: 'personalSchedule', cells: and(SIGNED_IN, SCHEDULE_MANAGE) },
  { door: 'stopSchedule', resource: 'personalSchedule', cells: and(SIGNED_IN, SCHEDULE_MANAGE) },
  { door: 'deleteWorkflowSchedule', resource: 'personalSchedule', cells: and(SIGNED_IN, SCHEDULE_MANAGE) },
  { door: 'reloadSchedules', resource: 'none', cells: WORKFLOW_ADMINS },
  // Monitoring and audit
  { door: 'workflowSystemStatus', resource: 'none', cells: WORKFLOW_STAFF },
  { door: 'workflowMetrics', resource: 'none', cells: WORKFLOW_STAFF },
  { door: 'workflowConfigurations', resource: 'none', cells: WORKFLOW_ADMINS },
  { door: 'workflowAuditLog', resource: 'none', cells: WORKFLOW_ADMINS },
  // The keychain: the owner's secret
  { door: 'userSecrets', resource: 'secret', cells: OWNER_ONLY },
  { door: 'setUserSecret', resource: 'secret', cells: OWNER_ONLY },
  { door: 'deleteUserSecret', resource: 'secret', cells: OWNER_ONLY },
];

/**
 * The resolver-only door: `workflowStepCatalog` has no gate and no service
 * method (it reads the runner's step registry), so only the resolver variant
 * drives it.
 */
export const RESOLVER_ONLY_ROWS: IMatrixRow[] = [
  { door: 'workflowStepCatalog', resource: 'none', cells: ALL },
];

/** Every route in `routes/workflow/Workflow.ts`. */
export const REST_ROWS: IMatrixRow[] = [
  { door: 'REST GET /status', resource: 'none', cells: WORKFLOW_STAFF },
  ...rows('REST GET /workflows', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  ...rows('REST GET /workflows/:nameSpace/:name', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  ...rows('REST POST /start/:workflowId', WORKFLOWS, (r) => and(SIGNED_IN, VIEW[r])),
  ...rows('REST GET /instance/:instanceId', RUNS, (r) => and(SIGNED_IN, RUN[r])),
  ...rows('REST POST /instance/:instanceId/pause', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('REST POST /instance/:instanceId/resume', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  ...rows('REST DELETE /instance/:instanceId', RUNS, (r) => and(WORKFLOW_STAFF, RUN[r])),
  { door: 'REST GET /schedules', resource: 'personalSchedule', cells: and(WORKFLOW_STAFF, SCHEDULE_MANAGE) },
  // Creating and changing schedules over REST answers 501 for everyone.
  { door: 'REST POST /schedules', resource: 'none', cells: NEVER },
  { door: 'REST POST /schedules/reload', resource: 'none', cells: WORKFLOW_ADMINS },
  { door: 'REST GET /schedules/:scheduleId', resource: 'personalSchedule', cells: and(WORKFLOW_STAFF, SCHEDULE_MANAGE) },
  { door: 'REST PUT /schedules/:scheduleId', resource: 'personalSchedule', cells: NEVER },
  { door: 'REST DELETE /schedules/:scheduleId', resource: 'personalSchedule', cells: and(WORKFLOW_ADMINS, SCHEDULE_MANAGE) },
  { door: 'REST POST /schedules/:scheduleId/start', resource: 'personalSchedule', cells: and(WORKFLOW_ADMINS, SCHEDULE_MANAGE) },
  { door: 'REST POST /schedules/:scheduleId/stop', resource: 'personalSchedule', cells: and(WORKFLOW_ADMINS, SCHEDULE_MANAGE) },
  { door: 'REST GET /audit', resource: 'none', cells: WORKFLOW_ADMINS },
  { door: 'REST GET /metrics', resource: 'none', cells: WORKFLOW_STAFF },
  { door: 'REST GET /configs', resource: 'none', cells: WORKFLOW_ADMINS },
];

/**
 * The live activity stream (`routes/activity/Activity.ts`): a run event
 * reaches a signed-in viewer only when the viewer could read the run, under
 * the run rule (`RUN` above, decision D11).
 */
export const STREAM_ROWS: IMatrixRow[] = rows('GET /activity/stream', RUNS, (r) => and(SIGNED_IN, RUN[r]));

/** Starting a workflow from a run of the principal's own, through the `invoke_workflow` step. */
export const INVOKE_ROWS: IMatrixRow[] = rows('invoke_workflow', WORKFLOWS, (r) => VIEW[r]);

/**
 * Doors other packages are changing, by door and package, while their pull
 * requests are open. Add their rows to the tables above when they are merged
 * into the feature branch, and take them out of this list. None at present.
 */
export const PENDING_DOORS: Array<{ door: string; package: string }> = [];

/** The cells of a row with the switch on or off. */
export function expectedCells(row: IMatrixRow, userWorkflowsOn: boolean): string {
  if (userWorkflowsOn) return row.cells;
  return USER_OWNED_RESOURCES.has(row.resource) || row.userWorkflowDoor ? NEVER : row.cells;
}

/** `{ principal: 'A' | 'D' }` for a cell string. */
export function cellsByPrincipal(cells: string): Record<PrincipalName, 'A' | 'D' | 'U'> {
  const split = cells.trim().split(/\s+/);
  return Object.fromEntries(PRINCIPALS.map((principal, index) => [principal, split[index] as 'A' | 'D' | 'U'])) as Record<PrincipalName, 'A' | 'D' | 'U'>;
}

/** How many cells of a row are under decision. */
export const undecidedCount = (cells: string): number => cells.trim().split(/\s+/).filter((cell) => cell === 'U').length;

/** The cells that differ, as "principal: expected A, got D"; cells under decision are not compared. */
export function cellDifferences(expected: string, actual: string): string[] {
  const want = cellsByPrincipal(expected);
  const got = cellsByPrincipal(actual);
  return PRINCIPALS.filter((p) => want[p] !== 'U' && want[p] !== got[p]).map((p) => `${p}: expected ${want[p]}, got ${got[p]}`);
}

/**
 * Step approval in shared runs of promoted workflows (WP-37, decision D12).
 *
 * When a run of a promoted user-owned version, started by someone other than
 * its owner, reaches a privileged step, the run waits and a person who may
 * approve gets a request. The request is a record the server makes and keeps
 * (`reactory_workflow_step_approvals`); nothing in it comes from a caller's
 * input. The event that wakes the waiting step carries nothing the step
 * believes: the step reads the outcome from this record.
 *
 * See `workflow/README.md`, "Runs by anyone but the owner".
 */

/** The event a waiting step subscribes to, keyed by the request id. It only wakes the step. */
export const STEP_APPROVAL_EVENT = 'workflow.step_approval.answered';

/**
 * The event an execution waits on, keyed by the run's instance id, when its
 * run already has as many open requests as its client allows. Published
 * whenever one of the run's requests changes state; it only wakes, and the
 * execution then looks again.
 */
export const STEP_APPROVAL_QUEUE_EVENT = 'workflow.step_approval.queue';

/**
 * - `pending`: waiting for an answer;
 * - `approved`: approved, once or for the rest of the run (`answer.scope`);
 * - `rejected`: rejected with a reason; the run ends;
 * - `expired`: not answered in time; the run ends;
 * - `superseded`: no longer used, because what the step would run changed,
 *   or the approver lost the right to approve; a new request was asked;
 * - `closed`: can no longer be answered (the run stopped waiting, or the
 *   version's promotion was withdrawn); the run, if it still waits, ends.
 */
export type StepApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'superseded' | 'closed';

export const STEP_APPROVAL_STATUSES: readonly StepApprovalStatus[] = Object.freeze([
  'pending', 'approved', 'rejected', 'expired', 'superseded', 'closed',
]);

/** One execution of the step, or every listed privileged step for the rest of the run. */
export type StepApprovalScope = 'once' | 'run';

/** What an approver answers. */
export type StepApprovalDecision = 'approve_once' | 'approve_for_run' | 'reject';

/** Why an approver may answer: they own the workflow, or administer the run's client. */
export type StepApprovalGrant = 'owner' | 'client_admin';

/** A step, by id and type. */
export interface IStepRef {
  id: string;
  type: string;
}

/** The version the run runs. From the build, never from instance data. */
export interface IStepApprovalWorkflow {
  nameSpace: string;
  name: string;
  version: string;
  /** The promoted content hash of the version. */
  contentHash: string;
}

/** The starter, as the approver is shown them. */
export interface IStepApprovalPerson {
  id: string;
  email: string | null;
  name: string | null;
}

/** What the approver is shown of the step: its resolved configuration, every secret by name only. */
export interface IStepApprovalView {
  configuration: unknown;
  /** True when the configuration was too large to show whole; the fingerprint still covers all of it. */
  truncated: boolean;
}

export interface IStepApprovalAnswer {
  /** The approver's user id. The only source of the identity an approved step runs as. */
  by: string;
  byEmail: string | null;
  at: Date;
  decision: 'approve' | 'reject';
  /** Null for a rejection. */
  scope: StepApprovalScope | null;
  /** The approver's reason; required for a rejection. */
  reason: string | null;
  /** The approver is also the run's starter (allowed only for a workflow administrator). */
  samePerson: boolean;
  grant: StepApprovalGrant;
}

export interface IStepApprovalRequest {
  id: string;
  /** The run's client: the only client from which the request may be answered. */
  clientKey: string;
  clientId: string | null;
  /** The engine tenant of the run, for publishing the wake event. */
  tenantId: string | null;
  instanceId: string;
  /** The engine execution pointer: one execution of the step. */
  executionId: string;
  workflow: IStepApprovalWorkflow;
  ownerId: string;
  starter: IStepApprovalPerson;
  step: IStepRef;
  requestedAt: Date;
  expiresAt: Date;
  /** Hash of the content hash, the step id and type, and the resolved configuration (`StepApprovalPreview.ts`). */
  fingerprint: string;
  view: IStepApprovalView;
  /** Every privileged step of the version: what "for the rest of this run" covers. */
  privilegedSteps: IStepRef[];
  status: StepApprovalStatus;
  answer: IStepApprovalAnswer | null;
  /** Why the request ended without an answer that is still in force, and when. */
  closed: { reason: string; at: Date } | null;
  /** The owner's task that lists the request in the task queue. */
  taskId: string | null;
  /** The run must be woken for the current state; cleared once the wake event is published. */
  wake: { pending: boolean; requestedAt: Date | null };
  /** Executions that ran under this approval. */
  uses: number;
  lastUsedAt: Date | null;
  updatedAt: Date;
}

/** A new request, as the server makes it. */
export type NewStepApprovalRequest = Omit<
  IStepApprovalRequest,
  'id' | 'status' | 'answer' | 'closed' | 'taskId' | 'wake' | 'uses' | 'lastUsedAt' | 'updatedAt'
>;

/** One atomic change of state. */
export interface IStepApprovalTransition {
  status: StepApprovalStatus;
  answer?: IStepApprovalAnswer;
  closed?: { reason: string; at: Date };
  /** Ask for the run to be woken (set for every state a waiting run must act on). */
  wake?: boolean;
  at: Date;
}

/**
 * Where requests are kept. `transition` is the one way state changes: it
 * applies only when the request is still in one of the `from` states, in one
 * atomic write, and answers null otherwise. So when an answer and an expiry
 * race, exactly one wins.
 */
export interface IStepApprovalStore {
  create(request: NewStepApprovalRequest): Promise<IStepApprovalRequest>;
  getById(id: string): Promise<IStepApprovalRequest | null>;
  /** The newest request for one execution of a step. */
  latestForExecution(instanceId: string, executionId: string): Promise<IStepApprovalRequest | null>;
  /** The newest approval for the rest of the run that is still in force. */
  runScopeApproval(instanceId: string): Promise<IStepApprovalRequest | null>;
  findByTaskId(taskId: string): Promise<IStepApprovalRequest | null>;
  /** The pending requests of one run, oldest first. */
  listPendingForInstance(instanceId: string, limit: number): Promise<IStepApprovalRequest[]>;
  /** Pending requests of a client, newest first. */
  listPending(clientKey: string, limit: number): Promise<IStepApprovalRequest[]>;
  transition(id: string, from: StepApprovalStatus[], change: IStepApprovalTransition): Promise<IStepApprovalRequest | null>;
  setTaskId(id: string, taskId: string): Promise<void>;
  /** The wake event for the current state was published. */
  markWoken(id: string, at: Date): Promise<void>;
  recordUse(id: string, at: Date): Promise<void>;
  /** Pending requests whose time ran out. */
  findDue(now: Date, limit: number): Promise<IStepApprovalRequest[]>;
  /** Requests whose wake event was asked for at or before `before` and not yet published. */
  findUnwoken(before: Date, limit: number): Promise<IStepApprovalRequest[]>;
}

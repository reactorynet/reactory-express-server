/**
 * The server side of step approval (WP-37, decision D12): making a request,
 * answering it, expiring it, and checking an approver's standing before an
 * approved step runs.
 *
 * Every state change goes through the store's `transition`, a single atomic
 * conditional write. Only the caller whose transition succeeded audits it and
 * wakes the run. A wake is recorded on the request before it is published
 * (`wake.pending`), and the sweep publishes again any wake a crash left
 * unpublished, so a run is never left waiting on a request that has ended.
 *
 * The event only wakes the run. The step reads the outcome from the request.
 *
 * Who may answer: `mayAnswerStepApproval`, the one decision, here and when
 * the approved step is about to run.
 */
import { BadRequestError, InsufficientPermissions } from '@reactory/server-core/exceptions';
import type { IWorkflowPrincipal } from '../access/types';
import { mayAnswerStepApproval } from './mayAnswerStepApproval';
import { stepApprovalExpiryMs, stepApprovalOpenRequestLimit } from './approvalSettings';
import {
  STEP_APPROVAL_EVENT,
  STEP_APPROVAL_QUEUE_EVENT,
  type IStepApprovalAnswer,
  type IStepApprovalRequest,
  type IStepApprovalStore,
  type IStepApprovalWorkflow,
  type IStepRef,
  type NewStepApprovalRequest,
  type StepApprovalDecision,
  type StepApprovalStatus,
} from './types';

/** Audit vocabulary. Resource type `workflow_step_approval`; the resource id is the workflow (`nameSpace.name`). */
export const STEP_APPROVAL_AUDIT_RESOURCE = 'workflow_step_approval';
export const STEP_APPROVAL_AUDIT_SOURCE = 'core.WorkflowStepApprovals';
export const STEP_APPROVAL_AUDIT_ACTIONS = Object.freeze({
  request: 'workflow_step_approval.request',
  approve: 'workflow_step_approval.approve',
  reject: 'workflow_step_approval.reject',
  expire: 'workflow_step_approval.expire',
  supersede: 'workflow_step_approval.supersede',
  close: 'workflow_step_approval.close',
  execute: 'workflow_step_approval.execute',
});

/** Task category of the owner's task for a request. Nothing but this service writes one. */
export const STEP_APPROVAL_TASK_CATEGORY = 'workflow_step_approval';

/** Where notifications and tasks point: the task queue, where the client lists requests. */
export const STEP_APPROVAL_LINK = '/workflows/approvals';

/** The longest reason kept, in characters. */
export const STEP_APPROVAL_REASON_LIMIT = 1000;

/** How many requests a list returns at most. */
export const STEP_APPROVAL_LIST_LIMIT = 100;

/** How many administrators of a client are notified of a request at most. */
export const STEP_APPROVAL_NOTIFY_LIMIT = 100;

/** The message for a request that does not exist or that the caller may not answer: the same for both. */
export const STEP_APPROVAL_NOT_FOUND_MESSAGE = 'Workflow step approval request not found';

const ENGINE_RUNNABLE = 0;
const ENGINE_SUSPENDED = 1;
const POINTER_DONE = new Set([3, 6, 7, 8]); // Complete, Failed, Compensated, DeadLettered

export class StepApprovalNotFoundError extends InsufficientPermissions {
  constructor() {
    super(STEP_APPROVAL_NOT_FOUND_MESSAGE, { code: 'STEP_APPROVAL_NOT_FOUND' });
  }
}

export interface IStepApprovalNotice {
  title: string;
  text: string;
  link: string;
  details: Record<string, unknown>;
}

export interface IStepApprovalTask {
  title: string;
  description: string;
  userId: string;
  workflowId: string;
  instanceId: string;
  requestId: string;
  dueDate: Date;
}

export interface IStepApprovalServiceDependencies {
  store: IStepApprovalStore;
  now?: () => Date;
  /** The waiting period for a new request in a client, in ms. */
  expiryMs?: (clientKey: string) => Promise<number>;
  /** How many requests one run of a client may have open. */
  openRequestLimit?: (clientKey: string) => Promise<number>;
  /** Publishes the wake event. */
  publish: (eventName: string, eventKey: string, eventData: unknown, tenantId: string | null) => Promise<void>;
  /** The engine instance of a run, or null. */
  loadInstance: (instanceId: string) => Promise<any | null>;
  /** Whether the version's promotion still holds for the content hash. */
  promotionHolds: (workflow: IStepApprovalWorkflow) => Promise<boolean>;
  /**
   * The workflow principal of a user in a client, built as for a signed-in
   * caller acting there; null when the user is missing, deleted, or has no
   * enabled membership there.
   */
  loadPrincipal: (userId: string, clientKey: string) => Promise<IWorkflowPrincipal | null>;
  /** A user's email and display name, or null. */
  describeUser?: (userId: string) => Promise<{ email: string | null; name: string | null } | null>;
  /** The id of a client, by key. */
  resolveClientId?: (clientKey: string) => Promise<string | null>;
  /** The client's workflow administrators (ADMIN, WORKFLOW_ADMIN at client level, enabled). */
  listClientAdministrators?: (clientKey: string, clientId: string | null) => Promise<string[]>;
  createTask?: (task: IStepApprovalTask) => Promise<string | null>;
  closeTask?: (taskId: string, outcome: StepApprovalStatus, at: Date) => Promise<void>;
  notify?: (userId: string, notice: IStepApprovalNotice, at: Date) => Promise<void>;
  audit?: { logAuditEvent?: (params: Record<string, any>) => Promise<unknown> } | null;
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void };
}

/** What the step body asks for: one execution of a step. */
export interface IStepApprovalExecution {
  instanceId: string;
  executionId: string;
  tenantId: string | null;
  clientKey: string;
  workflow: IStepApprovalWorkflow;
  ownerId: string;
  starterId: string;
  step: IStepRef;
  fingerprint: string;
  view: { configuration: unknown; truncated: boolean };
  privilegedSteps: IStepRef[];
}

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

const clip = (value: string, limit: number): string => (value.length > limit ? `${value.slice(0, limit)}…` : value);

const workflowLabel = (workflow: IStepApprovalWorkflow): string => `${workflow.nameSpace}.${workflow.name}@${workflow.version}`;

/** Whether the run still waits on this request: alive, and its execution pointer subscribed to it. */
export function runWaitsOn(instance: any, request: Pick<IStepApprovalRequest, 'id' | 'executionId'>): boolean {
  if (!instance || (instance.status !== ENGINE_RUNNABLE && instance.status !== ENGINE_SUSPENDED)) return false;
  const pointers = Array.isArray(instance.executionPointers) ? instance.executionPointers : [];
  return pointers.some((pointer: any) =>
    pointer
    && String(pointer.id) === request.executionId
    && pointer.eventName === STEP_APPROVAL_EVENT
    && String(pointer.eventKey) === request.id
    && !POINTER_DONE.has(pointer.status));
}

export class StepApprovalService {
  private readonly deps: IStepApprovalServiceDependencies;

  constructor(dependencies: IStepApprovalServiceDependencies) {
    this.deps = dependencies;
  }

  get store(): IStepApprovalStore {
    return this.deps.store;
  }

  now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  // ── requests ──────────────────────────────────────────────────────────────

  /** How many requests one run of this client may have open (`workflow.approvals.limits`). */
  async openRequestLimit(clientKey: string): Promise<number> {
    return (this.deps.openRequestLimit || stepApprovalOpenRequestLimit)(clientKey);
  }

  /**
   * Make a pending request for one execution, give the owner a task, audit
   * it, and notify who may answer when the run had no other open request:
   * they hear about a run once while it has open requests. The caller keeps
   * the run within its open-request limit.
   */
  async request(execution: IStepApprovalExecution): Promise<IStepApprovalRequest> {
    const now = this.now();
    const alreadyOpen = (await this.deps.store.listPendingForInstance(execution.instanceId, 1)).length > 0;
    const expiry = await (this.deps.expiryMs || stepApprovalExpiryMs)(execution.clientKey);
    const starter = await this.describe(execution.starterId);
    const clientId = await this.clientIdOf(execution.clientKey);
    const fresh: NewStepApprovalRequest = {
      clientKey: execution.clientKey,
      clientId,
      tenantId: execution.tenantId,
      instanceId: execution.instanceId,
      executionId: execution.executionId,
      workflow: { ...execution.workflow },
      ownerId: execution.ownerId,
      starter: { id: execution.starterId, email: starter?.email ?? null, name: starter?.name ?? null },
      step: { ...execution.step },
      requestedAt: now,
      expiresAt: new Date(now.getTime() + expiry),
      fingerprint: execution.fingerprint,
      view: { configuration: execution.view.configuration, truncated: execution.view.truncated },
      privilegedSteps: execution.privilegedSteps.map((step) => ({ ...step })),
    };
    const request = await this.deps.store.create(fresh);

    const label = workflowLabel(request.workflow);
    const who = request.starter.email || request.starter.id;
    if (this.deps.createTask) {
      try {
        const taskId = await this.deps.createTask({
          title: `Approve step "${request.step.id}" (${request.step.type}) of ${label}`,
          description:
            `A run of ${label} started by ${who} waits for approval of step "${request.step.id}" (${request.step.type}). `
            + 'Answer it as a workflow step approval request; it expires at '
            + `${request.expiresAt.toISOString()}.`,
          userId: request.ownerId,
          workflowId: label,
          instanceId: request.instanceId,
          requestId: request.id,
          dueDate: request.expiresAt,
        });
        if (taskId) {
          await this.deps.store.setTaskId(request.id, taskId);
          request.taskId = taskId;
        }
      } catch (error) {
        this.log('warn', `Step approval ${request.id}: the owner's task could not be created`, error);
      }
    }

    const recipients = new Set<string>(alreadyOpen ? [] : [request.ownerId]);
    if (!alreadyOpen && this.deps.listClientAdministrators) {
      try {
        (await this.deps.listClientAdministrators(request.clientKey, request.clientId))
          .slice(0, STEP_APPROVAL_NOTIFY_LIMIT)
          .forEach((id) => recipients.add(String(id)));
      } catch (error) {
        this.log('warn', `Step approval ${request.id}: the client's workflow administrators could not be listed`, error);
      }
    }
    for (const userId of recipients) {
      await this.notifyQuietly(userId, {
        title: `Approval requested: step "${request.step.id}" of ${label}`,
        text: `${who} started ${label}; the run waits for approval of step "${request.step.id}" (${request.step.type}). `
          + `It expires at ${request.expiresAt.toISOString()}.`,
        link: STEP_APPROVAL_LINK,
        details: { kind: 'workflow_step_approval.requested', requestId: request.id, workflowId: label, stepId: request.step.id },
      }, now);
    }

    await this.auditQuietly(request, STEP_APPROVAL_AUDIT_ACTIONS.request, {
      actorType: 'system',
      user: request.starter.id,
      eventType: 'create',
    });
    return request;
  }

  // ── answers ───────────────────────────────────────────────────────────────

  /**
   * The one way a request is answered. Throws `StepApprovalNotFoundError` for
   * a request that does not exist or that the principal may not answer (the
   * same error for both), and `BadRequestError` when the request can no
   * longer be answered.
   */
  async answer(args: {
    requestId: string;
    principal: IWorkflowPrincipal | null;
    callerEmail?: string | null;
    decision: StepApprovalDecision;
    reason?: string | null;
  }): Promise<IStepApprovalRequest> {
    const id = text(args.requestId);
    const request = id ? await this.deps.store.getById(id) : null;
    const right = request ? mayAnswerStepApproval(request, args.principal) : { allowed: false as const };
    if (!request || !right.allowed) throw new StepApprovalNotFoundError();

    const decision = args.decision;
    if (decision !== 'approve_once' && decision !== 'approve_for_run' && decision !== 'reject') {
      throw new BadRequestError(`Unknown answer "${String(decision)}"`);
    }
    const reason = text(args.reason);
    if (decision === 'reject' && !reason) throw new BadRequestError('A rejection needs a reason');

    if (request.status !== 'pending') {
      throw new BadRequestError(`This approval request is ${request.status} and can no longer be answered`);
    }
    const now = this.now();
    if (request.expiresAt.getTime() <= now.getTime()) {
      await this.expire(request);
      throw new BadRequestError('This approval request has expired and can no longer be answered');
    }

    let instance: any = null;
    try {
      instance = await this.deps.loadInstance(request.instanceId);
    } catch (error) {
      this.log('warn', `Step approval ${request.id}: the run could not be loaded`, error);
      throw new BadRequestError('The run of this approval request could not be read; try again');
    }
    if (!runWaitsOn(instance, request)) {
      await this.close(request, 'The run no longer waits for this approval (it was cancelled, finished or deleted).');
      throw new BadRequestError('The run no longer waits for this approval request');
    }
    if (decision !== 'reject' && !(await this.promotionHoldsQuietly(request.workflow))) {
      await this.close(request, `The promotion of ${workflowLabel(request.workflow)} was withdrawn, so the step cannot be approved.`);
      throw new BadRequestError('The promotion of this workflow version was withdrawn; the step cannot be approved');
    }

    const answer: IStepApprovalAnswer = {
      by: String(args.principal!.userId),
      byEmail: text(args.callerEmail),
      at: now,
      decision: decision === 'reject' ? 'reject' : 'approve',
      scope: decision === 'reject' ? null : decision === 'approve_for_run' ? 'run' : 'once',
      reason: reason ? clip(reason, STEP_APPROVAL_REASON_LIMIT) : null,
      samePerson: right.samePerson,
      grant: right.grant,
    };
    const answered = await this.deps.store.transition(request.id, ['pending'], {
      status: decision === 'reject' ? 'rejected' : 'approved',
      answer,
      wake: true,
      at: now,
    });
    if (!answered) {
      const current = await this.deps.store.getById(request.id);
      throw new BadRequestError(`This approval request is ${current?.status ?? 'gone'} and can no longer be answered`);
    }

    await this.auditQuietly(answered, decision === 'reject' ? STEP_APPROVAL_AUDIT_ACTIONS.reject : STEP_APPROVAL_AUDIT_ACTIONS.approve, {
      actorType: 'user',
      actorId: answer.by,
      user: answer.by,
      eventType: 'update',
    });
    await this.closeTaskQuietly(answered, now);
    const label = workflowLabel(answered.workflow);
    await this.notifyQuietly(answered.starter.id, {
      title: decision === 'reject'
        ? `Step "${answered.step.id}" of ${label} was rejected`
        : `Step "${answered.step.id}" of ${label} was approved`,
      text: decision === 'reject'
        ? `Your run of ${label} ends: step "${answered.step.id}" was rejected. Reason: ${answer.reason}`
        : `Your run of ${label} continues: step "${answered.step.id}" was approved${answer.scope === 'run' ? ' for the rest of the run' : ''}.`,
      link: STEP_APPROVAL_LINK,
      details: { kind: `workflow_step_approval.${answered.status}`, requestId: answered.id, workflowId: label, stepId: answered.step.id },
    }, now);
    await this.wake(answered);
    if (answer.scope === 'run') {
      try {
        await this.coverOpenRequests(answered);
      } catch (error) {
        this.log('warn', `Step approval ${answered.id}: the run's other open requests could not be covered`, error);
      }
    }
    return answered;
  }

  // ── endings ───────────────────────────────────────────────────────────────

  /** Expire a pending request whose time ran out. Only the winner of the transition audits and wakes. */
  async expire(request: IStepApprovalRequest): Promise<IStepApprovalRequest | null> {
    const now = this.now();
    if (request.expiresAt.getTime() > now.getTime()) return null;
    const expired = await this.deps.store.transition(request.id, ['pending'], {
      status: 'expired',
      closed: { reason: `The request was not answered by ${request.expiresAt.toISOString()}.`, at: now },
      wake: true,
      at: now,
    });
    if (!expired) return null;
    await this.auditQuietly(expired, STEP_APPROVAL_AUDIT_ACTIONS.expire, { actorType: 'system', user: expired.starter.id, eventType: 'update' });
    await this.closeTaskQuietly(expired, now);
    const label = workflowLabel(expired.workflow);
    await this.notifyQuietly(expired.starter.id, {
      title: `Approval of step "${expired.step.id}" of ${label} expired`,
      text: `Your run of ${label} ends: nobody approved step "${expired.step.id}" by ${expired.expiresAt.toISOString()}.`,
      link: STEP_APPROVAL_LINK,
      details: { kind: 'workflow_step_approval.expired', requestId: expired.id, workflowId: label, stepId: expired.step.id },
    }, now);
    await this.wake(expired);
    return expired;
  }

  /**
   * Stop using a request (pending or approved) because what the step would
   * run changed, the approver may no longer approve, or an approval for the
   * rest of the run now covers it. The caller asks a new one, or uses the
   * run's approval; the run is woken only when `wake` says so.
   */
  async supersede(request: IStepApprovalRequest, reason: string, options: { wake?: boolean } = {}): Promise<IStepApprovalRequest | null> {
    const now = this.now();
    const superseded = await this.deps.store.transition(request.id, ['pending', 'approved'], {
      status: 'superseded',
      closed: { reason, at: now },
      wake: options.wake === true,
      at: now,
    });
    if (!superseded) return null;
    await this.auditQuietly(superseded, STEP_APPROVAL_AUDIT_ACTIONS.supersede, {
      actorType: 'system',
      user: superseded.starter.id,
      eventType: 'update',
      extra: { reason },
    });
    await this.closeTaskQuietly(superseded, now);
    if (options.wake) await this.wake(superseded);
    return superseded;
  }

  /**
   * An approval for the rest of a run covers the run's requests that are
   * still open for a step it lists: each is superseded, naming the approval,
   * and its execution is woken to run under it (the step checks the
   * approver's standing and the promotion there, as for any covered step).
   */
  async coverOpenRequests(approval: IStepApprovalRequest): Promise<number> {
    if (approval.status !== 'approved' || approval.answer?.scope !== 'run') return 0;
    let covered = 0;
    for (const open of await this.deps.store.listPendingForInstance(approval.instanceId, STEP_APPROVAL_LIST_LIMIT * 10)) {
      if (open.id === approval.id || open.clientKey !== approval.clientKey) continue;
      if (!approval.privilegedSteps.some((step) => step.id === open.step.id && step.type === open.step.type)) continue;
      const done = await this.supersede(open, `Covered by approval ${approval.id} for the rest of the run.`, { wake: true });
      if (done) covered += 1;
    }
    return covered;
  }

  /** Close a request that can no longer be answered, and wake the run so that it ends. */
  async close(request: IStepApprovalRequest, reason: string): Promise<IStepApprovalRequest | null> {
    const now = this.now();
    const closed = await this.deps.store.transition(request.id, ['pending', 'approved'], {
      status: 'closed',
      closed: { reason, at: now },
      wake: true,
      at: now,
    });
    if (!closed) return null;
    await this.auditQuietly(closed, STEP_APPROVAL_AUDIT_ACTIONS.close, { actorType: 'system', user: closed.starter.id, eventType: 'update', extra: { reason } });
    await this.closeTaskQuietly(closed, now);
    await this.wake(closed);
    return closed;
  }

  // ── execution ─────────────────────────────────────────────────────────────

  /**
   * Whether the approver of an approved request may still approve it, checked
   * as when they answered: they exist, are not deleted, have an enabled
   * membership in the run's client, and `mayAnswerStepApproval` allows them.
   */
  async approverStanding(request: IStepApprovalRequest): Promise<{ ok: true; approverId: string } | { ok: false; reason: string }> {
    const approverId = text(request.answer?.by);
    if (!approverId || request.status !== 'approved' || request.answer?.decision !== 'approve') {
      return { ok: false, reason: 'The request is not approved' };
    }
    let principal: IWorkflowPrincipal | null = null;
    try {
      principal = await this.deps.loadPrincipal(approverId, request.clientKey);
    } catch (error) {
      this.log('warn', `Step approval ${request.id}: the approver could not be loaded`, error);
      principal = null;
    }
    if (!principal) return { ok: false, reason: 'The approver no longer exists, is deleted, or has no enabled membership in the client' };
    if (!mayAnswerStepApproval(request, principal).allowed) {
      return { ok: false, reason: 'The approver may no longer approve steps of this run' };
    }
    return { ok: true, approverId };
  }

  /** Whether the version's promotion still holds. Fails closed. */
  async promotionHoldsQuietly(workflow: IStepApprovalWorkflow): Promise<boolean> {
    try {
      return (await this.deps.promotionHolds(workflow)) === true;
    } catch (error) {
      this.log('warn', `The promotion of ${workflowLabel(workflow)} could not be checked`, error);
      return false;
    }
  }

  /** Record and audit one execution of a step under an approval. */
  async recordExecution(request: IStepApprovalRequest, step: IStepRef, executionId: string): Promise<void> {
    const now = this.now();
    try {
      await this.deps.store.recordUse(request.id, now);
    } catch (error) {
      this.log('warn', `Step approval ${request.id}: the use could not be counted`, error);
    }
    await this.auditQuietly(request, STEP_APPROVAL_AUDIT_ACTIONS.execute, {
      actorType: 'system',
      actorId: request.answer?.by,
      user: request.answer?.by ?? request.starter.id,
      eventType: 'access',
      extra: {
        executedStepId: step.id,
        executedStepType: step.type,
        executionId,
        scope: request.answer?.scope ?? null,
      },
    });
  }

  // ── sweep ─────────────────────────────────────────────────────────────────

  /** Expire every pending request whose time ran out, and publish wakes a crash left unpublished. */
  async sweep(limit = 100): Promise<{ expired: number; woken: number }> {
    const now = this.now();
    let expired = 0;
    let woken = 0;
    for (const request of await this.deps.store.findDue(now, limit)) {
      try {
        if (await this.expire(request)) expired += 1;
      } catch (error) {
        this.log('warn', `Step approval ${request.id}: could not be expired`, error);
      }
    }
    // A wake asked for more than 30 seconds ago and still not published.
    for (const request of await this.deps.store.findUnwoken(new Date(now.getTime() - 30_000), limit)) {
      if (await this.wake(request)) woken += 1;
    }
    return { expired, woken };
  }

  /**
   * Publish the wake event for a request's current state, and wake the run's
   * executions that wait for room under its open-request limit. Never throws.
   */
  async wake(request: IStepApprovalRequest): Promise<boolean> {
    const at = this.now();
    try {
      await this.deps.publish(STEP_APPROVAL_EVENT, request.id, { requestId: request.id }, request.tenantId);
      await this.deps.publish(STEP_APPROVAL_QUEUE_EVENT, request.instanceId, { instanceId: request.instanceId }, request.tenantId);
      await this.deps.store.markWoken(request.id, at);
      return true;
    } catch (error) {
      this.log('warn', `Step approval ${request.id}: the run could not be woken; the sweep tries again`, error);
      return false;
    }
  }

  // ── reads ─────────────────────────────────────────────────────────────────

  /** The pending requests the principal may answer, in its current client. */
  async listFor(principal: IWorkflowPrincipal | null): Promise<IStepApprovalRequest[]> {
    const clientKey = text(principal?.clientKey);
    if (!principal || !clientKey) return [];
    const pending = await this.deps.store.listPending(clientKey, STEP_APPROVAL_LIST_LIMIT * 5);
    return pending.filter((request) => mayAnswerStepApproval(request, principal).allowed).slice(0, STEP_APPROVAL_LIST_LIMIT);
  }

  /** One request the principal may answer; null otherwise (the same for a missing one). */
  async getFor(requestId: string, principal: IWorkflowPrincipal | null): Promise<IStepApprovalRequest | null> {
    const id = text(requestId);
    const request = id ? await this.deps.store.getById(id) : null;
    if (!request || !mayAnswerStepApproval(request, principal).allowed) return null;
    return request;
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private async describe(userId: string): Promise<{ email: string | null; name: string | null } | null> {
    if (!this.deps.describeUser) return null;
    try {
      return await this.deps.describeUser(userId);
    } catch {
      return null;
    }
  }

  private async clientIdOf(clientKey: string): Promise<string | null> {
    if (!this.deps.resolveClientId) return null;
    try {
      return await this.deps.resolveClientId(clientKey);
    } catch {
      return null;
    }
  }

  private async notifyQuietly(userId: string, notice: IStepApprovalNotice, at: Date): Promise<void> {
    if (!this.deps.notify || !userId) return;
    try {
      await this.deps.notify(userId, notice, at);
    } catch (error) {
      this.log('warn', `A step approval notification to ${userId} could not be written`, error);
    }
  }

  private async closeTaskQuietly(request: IStepApprovalRequest, at: Date): Promise<void> {
    if (!this.deps.closeTask || !request.taskId) return;
    try {
      await this.deps.closeTask(request.taskId, request.status, at);
    } catch (error) {
      this.log('warn', `Step approval ${request.id}: the owner's task could not be closed`, error);
    }
  }

  /**
   * One audit event. Carries the approver, starter, owner, run, step and
   * fingerprint; never a secret value and never the resolved configuration.
   */
  private async auditQuietly(
    request: IStepApprovalRequest,
    action: string,
    options: { actorType: 'user' | 'system'; actorId?: string | null; user?: string | null; eventType: string; extra?: Record<string, unknown> },
  ): Promise<void> {
    const audit = this.deps.audit;
    if (!audit || typeof audit.logAuditEvent !== 'function') return;
    try {
      await audit.logAuditEvent({
        action,
        source: STEP_APPROVAL_AUDIT_SOURCE,
        actorType: options.actorType,
        ...(options.actorId ? { actorId: options.actorId } : {}),
        eventType: options.eventType,
        resourceType: STEP_APPROVAL_AUDIT_RESOURCE,
        resourceId: `${request.workflow.nameSpace}.${request.workflow.name}`,
        ...(options.user ? { user: options.user } : {}),
        ...(request.clientId ? { organizationId: request.clientId } : {}),
        clientKey: request.clientKey,
        success: true,
        metadata: {
          requestId: request.id,
          version: request.workflow.version,
          contentHash: request.workflow.contentHash,
          instanceId: request.instanceId,
          executionId: request.executionId,
          stepId: request.step.id,
          stepType: request.step.type,
          fingerprint: request.fingerprint,
          ownerId: request.ownerId,
          starterId: request.starter.id,
          approverId: request.answer?.by ?? null,
          decision: request.answer?.decision ?? null,
          scope: request.answer?.scope ?? null,
          samePerson: request.answer?.samePerson ?? false,
          grant: request.answer?.grant ?? null,
          status: request.status,
          expiresAt: request.expiresAt.toISOString(),
          ...(options.extra || {}),
        },
      });
    } catch (error) {
      this.log('warn', `Step approval ${request.id}: ${action} could not be audited`, error);
    }
  }

  private log(level: 'info' | 'warn' | 'error', message: string, error?: unknown): void {
    const write = this.deps.logger?.[level];
    if (typeof write === 'function') write(message, error instanceof Error ? { error: error.message } : error);
  }
}

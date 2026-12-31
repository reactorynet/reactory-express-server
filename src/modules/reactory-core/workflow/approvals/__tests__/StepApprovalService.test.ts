/**
 * WP-37: the step approval service on its own, over the in-memory store. The
 * engine suite (`WorkflowRunner.stepApproval.engine.test.ts`) runs it with a
 * real runner.
 */
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { BadRequestError } from '@reactory/server-core/exceptions';
import { StepApprovalNotFoundError, StepApprovalService, type IStepApprovalExecution } from '../StepApprovalService';
import { STEP_APPROVAL_EVENT } from '../types';
import { InMemoryStepApprovalStore } from './support/InMemoryStepApprovalStore';
import type { IWorkflowPrincipal } from '../../access/types';

const OWNER = 'a37000000000000000000011';
const STARTER = 'a37000000000000000000012';
const ADMIN = 'a37000000000000000000014';
const CLIENT_ID = 'ca3700000000000000000000';

const principal = (userId: string, roles: string[]): IWorkflowPrincipal => ({
  userId,
  clientId: CLIENT_ID,
  clientKey: 'client-a',
  memberships: [{ clientId: CLIENT_ID, organizationId: null, businessUnitId: null, roles }],
  businessUnits: [],
  teamIds: [],
  platformRoles: [],
});

const execution = (overrides: Partial<IStepApprovalExecution> = {}): IStepApprovalExecution => ({
  instanceId: 'run-1',
  executionId: 'pointer-1',
  tenantId: 'client-a',
  clientKey: 'client-a',
  workflow: { nameSpace: `user-${OWNER}`, name: 'Probe', version: '1.0.0', contentHash: 'a'.repeat(64) },
  ownerId: OWNER,
  starterId: STARTER,
  step: { id: 'probe', type: 'custom' },
  fingerprint: 'f'.repeat(64),
  view: { configuration: { said: 'a resolved input' }, truncated: false },
  privilegedSteps: [{ id: 'probe', type: 'custom' }],
  ...overrides,
});

function harness(overrides: Record<string, any> = {}) {
  let nowMs = Date.UTC(2026, 11, 31, 9);
  const store = new InMemoryStepApprovalStore();
  const published: Array<{ name: string; key: string }> = [];
  const audits: any[] = [];
  const notices: Array<{ userId: string; kind: unknown }> = [];
  const closedTasks: Array<{ taskId: string; outcome: string }> = [];
  const waitingRun = (requestId: string) => ({
    status: 0,
    executionPointers: [{ id: 'pointer-1', eventName: STEP_APPROVAL_EVENT, eventKey: requestId, eventPublished: false, status: 5 }],
  });
  const state = { instance: null as any, promotionHolds: true, publishFails: false };
  const service = new StepApprovalService({
    store,
    now: () => new Date(nowMs),
    expiryMs: async () => 60 * 60 * 1000,
    publish: async (name, key) => {
      if (state.publishFails) throw new Error('bus down');
      published.push({ name, key });
    },
    loadInstance: async () => state.instance,
    promotionHolds: async () => state.promotionHolds,
    loadPrincipal: async (userId) => (userId === ADMIN ? principal(ADMIN, ['USER', 'WORKFLOW_ADMIN']) : principal(userId, ['USER'])),
    describeUser: async (userId) => ({ email: `${userId}@example.test`, name: null }),
    resolveClientId: async () => CLIENT_ID,
    listClientAdministrators: async () => [ADMIN],
    createTask: async () => 'task-1',
    closeTask: async (taskId, outcome) => { closedTasks.push({ taskId, outcome }); },
    notify: async (userId, notice) => { notices.push({ userId, kind: notice.details.kind }); },
    audit: { logAuditEvent: async (params) => { audits.push(params); } },
    ...overrides,
  });
  return {
    service, store, published, audits, notices, closedTasks, state,
    advance: (ms: number) => { nowMs += ms; },
    waitOn: (requestId: string) => { state.instance = waitingRun(requestId); },
  };
}

describe('making a request', () => {
  it('stores it pending, gives the owner a task, notifies the owner and the administrators, audits without the configuration', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    expect(request).toMatchObject({ status: 'pending', taskId: 'task-1', clientId: CLIENT_ID, starter: { id: STARTER, email: `${STARTER}@example.test` } });
    expect(request.expiresAt.getTime() - request.requestedAt.getTime()).toBe(60 * 60 * 1000);
    expect(h.notices).toEqual([
      { userId: OWNER, kind: 'workflow_step_approval.requested' },
      { userId: ADMIN, kind: 'workflow_step_approval.requested' },
    ]);
    expect(h.audits).toEqual([expect.objectContaining({ action: 'workflow_step_approval.request', resourceType: 'workflow_step_approval', organizationId: CLIENT_ID })]);
    expect(JSON.stringify(h.audits)).not.toContain('a resolved input');
  });

  it('notifies once per run while it has open requests, and again once none is open', async () => {
    const h = harness();
    const first = await h.service.request(execution({ executionId: 'p1' }));
    await h.service.request(execution({ executionId: 'p2' }));
    await h.service.request(execution({ executionId: 'p3', instanceId: 'run-2' }));
    const requested = () => h.notices.filter((notice) => notice.kind === 'workflow_step_approval.requested');
    // run-1 once (owner and administrator), run-2 once.
    expect(requested()).toHaveLength(4);
    const second = (await h.store.listPendingForInstance('run-1', 10)).find((request) => request.id !== first.id)!;
    await h.store.transition(first.id, ['pending'], { status: 'closed', closed: { reason: 'x', at: new Date() }, at: new Date() });
    await h.store.transition(second.id, ['pending'], { status: 'closed', closed: { reason: 'x', at: new Date() }, at: new Date() });
    await h.service.request(execution({ executionId: 'p4' }));
    expect(requested()).toHaveLength(6);
    // Every request still gets its task and its audit event.
    expect(h.audits.filter((event) => event.action === 'workflow_step_approval.request')).toHaveLength(4);
  });

  it('wakes the run\'s queued executions with every wake of one of its requests', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    await h.service.wake(request);
    expect(h.published).toEqual([
      { name: STEP_APPROVAL_EVENT, key: request.id },
      { name: 'workflow.step_approval.queue', key: 'run-1' },
    ]);
  });

  it('makes the request even when the task, the notices or the audit fail', async () => {
    const h = harness({
      createTask: async () => { throw new Error('no tasks'); },
      notify: async () => { throw new Error('no notices'); },
      audit: { logAuditEvent: async () => { throw new Error('no audit'); } },
    });
    expect(await h.service.request(execution())).toMatchObject({ status: 'pending', taskId: null });
  });
});

describe('answering', () => {
  it('answers a request someone may not answer exactly as one that does not exist', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.waitOn(request.id);
    const forbidden = await h.service.answer({ requestId: request.id, principal: principal(STARTER, ['USER']), decision: 'approve_once' }).catch((error) => error);
    const missing = await h.service.answer({ requestId: '6b6f6e7365727665000000ab', principal: principal(OWNER, ['USER']), decision: 'approve_once' }).catch((error) => error);
    expect(forbidden).toBeInstanceOf(StepApprovalNotFoundError);
    expect(missing).toBeInstanceOf(StepApprovalNotFoundError);
    expect(forbidden.message).toBe(missing.message);
    expect(h.published).toEqual([]);
  });

  it('approves: one atomic change, audited with the approver and the starter, the task closed, the starter told, the run woken', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.waitOn(request.id);
    const answered = await h.service.answer({ requestId: request.id, principal: principal(OWNER, ['USER']), callerEmail: 'owner@example.test', decision: 'approve_once' });
    expect(answered).toMatchObject({ status: 'approved', answer: { by: OWNER, scope: 'once', samePerson: false, grant: 'owner' } });
    expect((await h.store.getById(request.id))?.wake.pending).toBe(false);
    expect(h.audits.filter((event) => event.action === 'workflow_step_approval.approve')).toEqual([expect.objectContaining({
      actorId: OWNER, metadata: expect.objectContaining({ approverId: OWNER, starterId: STARTER, ownerId: OWNER, fingerprint: request.fingerprint }),
    })]);
    expect(h.closedTasks).toEqual([{ taskId: 'task-1', outcome: 'approved' }]);
    expect(h.notices).toContainEqual({ userId: STARTER, kind: 'workflow_step_approval.approved' });
    expect(h.published.filter((event) => event.name === STEP_APPROVAL_EVENT)).toEqual([{ name: STEP_APPROVAL_EVENT, key: request.id }]);
    await expect(h.service.answer({ requestId: request.id, principal: principal(ADMIN, ['WORKFLOW_ADMIN']), decision: 'reject', reason: 'x' }))
      .rejects.toBeInstanceOf(BadRequestError);
  });

  it('needs a reason to reject, and keeps the reason out of the audit', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.waitOn(request.id);
    await expect(h.service.answer({ requestId: request.id, principal: principal(ADMIN, ['WORKFLOW_ADMIN']), decision: 'reject' })).rejects.toBeInstanceOf(BadRequestError);
    const rejected = await h.service.answer({ requestId: request.id, principal: principal(ADMIN, ['WORKFLOW_ADMIN']), decision: 'reject', reason: 'Private reason' });
    expect(rejected).toMatchObject({ status: 'rejected', answer: { reason: 'Private reason', scope: null } });
    expect(JSON.stringify(h.audits)).not.toContain('Private reason');
  });

  it('closes a request whose run no longer waits on it, and wakes nothing that could run', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.state.instance = { status: 3, executionPointers: [] };
    await expect(h.service.answer({ requestId: request.id, principal: principal(OWNER, ['USER']), decision: 'approve_once' })).rejects.toThrow(/no longer waits/);
    expect(await h.store.getById(request.id)).toMatchObject({ status: 'closed', answer: null });
  });

  it('cannot approve once the promotion was withdrawn; the request is closed and the run woken to end', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.waitOn(request.id);
    h.state.promotionHolds = false;
    await expect(h.service.answer({ requestId: request.id, principal: principal(OWNER, ['USER']), decision: 'approve_once' })).rejects.toThrow(/withdrawn/);
    expect(await h.store.getById(request.id)).toMatchObject({ status: 'closed', answer: null });
    expect(h.published.filter((event) => event.name === STEP_APPROVAL_EVENT)).toEqual([{ name: STEP_APPROVAL_EVENT, key: request.id }]);
  });

  it('expires a request answered after its time, instead of answering it', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.waitOn(request.id);
    h.advance(60 * 60 * 1000);
    await expect(h.service.answer({ requestId: request.id, principal: principal(OWNER, ['USER']), decision: 'approve_once' })).rejects.toThrow(/expired/);
    expect(await h.store.getById(request.id)).toMatchObject({ status: 'expired', answer: null });
  });
});

describe('expiry and waking', () => {
  it('only the winner of the expiry audits it and wakes the run', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.advance(60 * 60 * 1000 + 1);
    const results = await Promise.all([h.service.expire(request), h.service.expire(request), h.service.sweep()]);
    expect(results.filter((result: any) => result && result.status === 'expired')).toHaveLength(1);
    expect(h.audits.filter((event) => event.action === 'workflow_step_approval.expire')).toHaveLength(1);
    expect(h.published.filter((event) => event.name === STEP_APPROVAL_EVENT)).toHaveLength(1);
    expect(h.notices).toContainEqual({ userId: STARTER, kind: 'workflow_step_approval.expired' });
  });

  it('a wake that could not be published is published by a later sweep', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.waitOn(request.id);
    h.state.publishFails = true;
    await h.service.answer({ requestId: request.id, principal: principal(OWNER, ['USER']), decision: 'approve_once' });
    expect((await h.store.getById(request.id))?.wake.pending).toBe(true);
    h.state.publishFails = false;
    expect(await h.service.sweep()).toEqual({ expired: 0, woken: 0 });
    h.advance(31_000);
    expect(await h.service.sweep()).toEqual({ expired: 0, woken: 1 });
    expect((await h.store.getById(request.id))?.wake.pending).toBe(false);
    expect(h.published.filter((event) => event.name === STEP_APPROVAL_EVENT)).toEqual([{ name: STEP_APPROVAL_EVENT, key: request.id }]);
  });
});

describe('the approver\'s standing, and reads', () => {
  it('holds while the approver may still answer, and not after', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    h.waitOn(request.id);
    const answered = await h.service.answer({ requestId: request.id, principal: principal(ADMIN, ['WORKFLOW_ADMIN']), decision: 'approve_once' });
    expect(await h.service.approverStanding(answered)).toEqual({ ok: true, approverId: ADMIN });
    const lost = harness({ loadPrincipal: async () => principal(ADMIN, ['USER']) });
    expect(await lost.service.approverStanding(answered)).toMatchObject({ ok: false });
    const gone = harness({ loadPrincipal: async (): Promise<IWorkflowPrincipal | null> => null });
    expect(await gone.service.approverStanding(answered)).toMatchObject({ ok: false });
    const failing = harness({ loadPrincipal: async (): Promise<IWorkflowPrincipal> => { throw new Error('down'); } });
    expect(await failing.service.approverStanding(answered)).toMatchObject({ ok: false });
  });

  it('lists and reads only what the caller may answer', async () => {
    const h = harness();
    const request = await h.service.request(execution());
    expect((await h.service.listFor(principal(OWNER, ['USER']))).map((r) => r.id)).toEqual([request.id]);
    expect((await h.service.listFor(principal(ADMIN, ['WORKFLOW_ADMIN']))).map((r) => r.id)).toEqual([request.id]);
    expect(await h.service.listFor(principal(STARTER, ['USER']))).toEqual([]);
    expect(await h.service.getFor(request.id, principal(STARTER, ['USER']))).toBeNull();
    expect((await h.service.getFor(request.id, principal(OWNER, ['USER'])))?.id).toBe(request.id);
  });
});

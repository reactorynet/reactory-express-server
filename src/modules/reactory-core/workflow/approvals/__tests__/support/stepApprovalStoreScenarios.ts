/**
 * What every step approval store must do (WP-37). Run against the in-memory
 * store (`StepApprovalStore.test.ts`) and against MongoDB
 * (`StepApprovalStore.mongo.test.ts`).
 */
import type { IStepApprovalStore, NewStepApprovalRequest } from '../../types';

let sequence = 0;

export function newRequest(overrides: Partial<NewStepApprovalRequest> = {}): NewStepApprovalRequest {
  sequence += 1;
  const requestedAt = overrides.requestedAt ?? new Date(Date.UTC(2026, 11, 31, 9, 0, sequence));
  return {
    clientKey: 'client-a',
    clientId: 'ca3700000000000000000000',
    tenantId: 'client-a',
    instanceId: `instance-${sequence}`,
    executionId: `pointer-${sequence}`,
    workflow: { nameSpace: 'user-a37000000000000000000011', name: 'Probe', version: '1.0.0', contentHash: 'a'.repeat(64) },
    ownerId: 'a37000000000000000000011',
    starter: { id: 'a37000000000000000000012', email: 'member@example.test', name: null },
    step: { id: 'probe', type: 'custom' },
    requestedAt,
    expiresAt: new Date(requestedAt.getTime() + 60 * 60 * 1000),
    fingerprint: 'f'.repeat(64),
    view: { configuration: { said: 'hello', nested: { list: [1, 2] } }, truncated: false },
    privilegedSteps: [{ id: 'probe', type: 'custom' }],
    ...overrides,
  };
}

export function describeStepApprovalStore(label: string, storeFor: () => IStepApprovalStore): void {
  describe(`${label}: the step approval store`, () => {
    let store: IStepApprovalStore;
    beforeEach(() => {
      store = storeFor();
    });

    it('creates a pending request with what the server made, and reads it back by id', async () => {
      const created = await store.create(newRequest());
      expect(created).toMatchObject({
        status: 'pending', answer: null, closed: null, taskId: null, wake: { pending: false }, uses: 0,
        view: { configuration: { said: 'hello', nested: { list: [1, 2] } }, truncated: false },
      });
      expect(await store.getById(created.id)).toEqual(expect.objectContaining({ id: created.id, fingerprint: created.fingerprint }));
      expect(await store.getById('not-an-id')).toBeNull();
      expect(await store.getById('6b6f6e7365727665000000ab')).toBeNull();
    });

    it('changes state only from the states named, so exactly one of two competing changes applies', async () => {
      const created = await store.create(newRequest());
      const at = new Date();
      const answer = {
        by: 'a37000000000000000000014', byEmail: null as string | null, at, decision: 'approve' as const, scope: 'once' as const,
        reason: null as string | null, samePerson: false, grant: 'client_admin' as const,
      };
      const [approved, expired] = await Promise.all([
        store.transition(created.id, ['pending'], { status: 'approved', answer, wake: true, at }),
        store.transition(created.id, ['pending'], { status: 'expired', closed: { reason: 'late', at }, wake: true, at }),
      ]);
      expect([approved, expired].filter(Boolean)).toHaveLength(1);
      const stored = await store.getById(created.id);
      expect(['approved', 'expired']).toContain(stored?.status);
      expect(stored?.wake).toEqual({ pending: true, requestedAt: at });
      expect(await store.transition(created.id, ['pending'], { status: 'rejected', at })).toBeNull();
    });

    it('finds the newest request of one execution, and the approval in force for the rest of a run', async () => {
      const first = await store.create(newRequest({ instanceId: 'run-x', executionId: 'p1', requestedAt: new Date(Date.UTC(2026, 11, 31, 10)) }));
      const second = await store.create(newRequest({ instanceId: 'run-x', executionId: 'p1', requestedAt: new Date(Date.UTC(2026, 11, 31, 11)) }));
      await store.create(newRequest({ instanceId: 'run-x', executionId: 'p2', requestedAt: new Date(Date.UTC(2026, 11, 31, 12)) }));
      expect((await store.latestForExecution('run-x', 'p1'))?.id).toBe(second.id);
      expect(await store.runScopeApproval('run-x')).toBeNull();
      const at = new Date();
      await store.transition(first.id, ['pending'], {
        status: 'approved',
        answer: { by: 'u', byEmail: null, at, decision: 'approve', scope: 'run', reason: null, samePerson: false, grant: 'owner' },
        at,
      });
      expect((await store.runScopeApproval('run-x'))?.id).toBe(first.id);
      expect(await store.runScopeApproval('run-y')).toBeNull();
    });

    it('lists a client\'s pending requests newest first, and finds one by its task', async () => {
      const older = await store.create(newRequest({ clientKey: 'client-l', requestedAt: new Date(Date.UTC(2026, 11, 31, 10)) }));
      const newer = await store.create(newRequest({ clientKey: 'client-l', requestedAt: new Date(Date.UTC(2026, 11, 31, 11)) }));
      await store.create(newRequest({ clientKey: 'client-other' }));
      const done = await store.create(newRequest({ clientKey: 'client-l' }));
      await store.transition(done.id, ['pending'], { status: 'closed', closed: { reason: 'gone', at: new Date() }, at: new Date() });
      expect((await store.listPending('client-l', 10)).map((request) => request.id)).toEqual([newer.id, older.id]);
      await store.setTaskId(older.id, 'task-77');
      expect((await store.findByTaskId('task-77'))?.id).toBe(older.id);
      expect(await store.findByTaskId('task-78')).toBeNull();
    });

    it('finds requests whose time ran out, and wakes not yet published', async () => {
      const now = new Date(Date.UTC(2027, 0, 5, 9));
      const due = await store.create(newRequest({ clientKey: 'client-d', expiresAt: new Date(now.getTime() - 1) }));
      await store.create(newRequest({ clientKey: 'client-d', expiresAt: new Date(now.getTime() + 60_000) }));
      expect((await store.findDue(now, 100)).map((request) => request.id)).toContain(due.id);
      expect((await store.findDue(now, 100)).every((request) => request.expiresAt.getTime() <= now.getTime())).toBe(true);

      const asked = new Date(now.getTime() - 60_000);
      await store.transition(due.id, ['pending'], { status: 'expired', closed: { reason: 'late', at: asked }, wake: true, at: asked });
      expect((await store.findUnwoken(now, 100)).map((request) => request.id)).toContain(due.id);
      await store.markWoken(due.id, now);
      expect((await store.findUnwoken(now, 100)).map((request) => request.id)).not.toContain(due.id);
    });

    it('lists the pending requests of one run, oldest first', async () => {
      const a = await store.create(newRequest({ instanceId: 'run-p', executionId: 'a', requestedAt: new Date(Date.UTC(2026, 11, 31, 10)) }));
      const b = await store.create(newRequest({ instanceId: 'run-p', executionId: 'b', requestedAt: new Date(Date.UTC(2026, 11, 31, 11)) }));
      const done = await store.create(newRequest({ instanceId: 'run-p', executionId: 'c' }));
      await store.create(newRequest({ instanceId: 'run-q', executionId: 'a' }));
      await store.transition(done.id, ['pending'], { status: 'expired', closed: { reason: 'late', at: new Date() }, at: new Date() });
      expect((await store.listPendingForInstance('run-p', 10)).map((request) => request.id)).toEqual([a.id, b.id]);
      expect((await store.listPendingForInstance('run-p', 1)).map((request) => request.id)).toEqual([a.id]);
    });

    it('counts the executions that ran under a request', async () => {
      const created = await store.create(newRequest());
      const at = new Date();
      await store.recordUse(created.id, at);
      await store.recordUse(created.id, at);
      expect(await store.getById(created.id)).toMatchObject({ uses: 2, lastUsedAt: at });
    });
  });
}

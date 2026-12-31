/**
 * An in-memory step approval store for tests, with the same contract as
 * `MongoStepApprovalStore`: records are copied in and out (nothing a caller
 * holds changes the store), and `transition` applies only from the named
 * states. `stepApprovalStoreScenarios.ts` runs the same checks against both.
 *
 * Two runners given the same store see the same requests, as two servers
 * share one database.
 */
import mongoose from 'mongoose';
import type {
  IStepApprovalRequest,
  IStepApprovalStore,
  IStepApprovalTransition,
  NewStepApprovalRequest,
  StepApprovalStatus,
} from '../../types';

const clone = <T>(value: T): T => {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return new Date(value.getTime()) as any;
  if (Array.isArray(value)) return value.map(clone) as any;
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as any).map(([key, entry]) => [key, clone(entry)])) as any;
  }
  return value;
};

const newest = (a: IStepApprovalRequest, b: IStepApprovalRequest): number =>
  b.requestedAt.getTime() - a.requestedAt.getTime() || (b.id > a.id ? 1 : -1);

export class InMemoryStepApprovalStore implements IStepApprovalStore {
  private readonly records = new Map<string, IStepApprovalRequest>();

  /** Every record, as stored (copies). */
  all(): IStepApprovalRequest[] {
    return Array.from(this.records.values()).map(clone);
  }

  /** Replace a stored record's fields directly, as another writer of the collection could. */
  poke(id: string, fields: Partial<IStepApprovalRequest>): void {
    const record = this.records.get(id);
    if (record) this.records.set(id, { ...record, ...clone(fields) });
  }

  async create(request: NewStepApprovalRequest): Promise<IStepApprovalRequest> {
    const id = new mongoose.Types.ObjectId().toHexString();
    const record: IStepApprovalRequest = {
      ...clone(request),
      id,
      status: 'pending',
      answer: null,
      closed: null,
      taskId: null,
      wake: { pending: false, requestedAt: null },
      uses: 0,
      lastUsedAt: null,
      updatedAt: new Date(),
    };
    this.records.set(id, record);
    return clone(record);
  }

  async getById(id: string): Promise<IStepApprovalRequest | null> {
    return clone(this.records.get(String(id)) ?? null);
  }

  async latestForExecution(instanceId: string, executionId: string): Promise<IStepApprovalRequest | null> {
    const found = Array.from(this.records.values())
      .filter((record) => record.instanceId === String(instanceId) && record.executionId === String(executionId))
      .sort(newest);
    return clone(found[0] ?? null);
  }

  async runScopeApproval(instanceId: string): Promise<IStepApprovalRequest | null> {
    const found = Array.from(this.records.values())
      .filter((record) => record.instanceId === String(instanceId) && record.status === 'approved' && record.answer?.scope === 'run')
      .sort(newest);
    return clone(found[0] ?? null);
  }

  async findByTaskId(taskId: string): Promise<IStepApprovalRequest | null> {
    return clone(Array.from(this.records.values()).find((record) => record.taskId === String(taskId)) ?? null);
  }

  async listPendingForInstance(instanceId: string, limit: number): Promise<IStepApprovalRequest[]> {
    return Array.from(this.records.values())
      .filter((record) => record.status === 'pending' && record.instanceId === String(instanceId))
      .sort((a, b) => -newest(a, b))
      .slice(0, limit)
      .map(clone);
  }

  async listPending(clientKey: string, limit: number): Promise<IStepApprovalRequest[]> {
    return Array.from(this.records.values())
      .filter((record) => record.status === 'pending' && record.clientKey === String(clientKey))
      .sort(newest)
      .slice(0, limit)
      .map(clone);
  }

  async transition(id: string, from: StepApprovalStatus[], change: IStepApprovalTransition): Promise<IStepApprovalRequest | null> {
    const record = this.records.get(String(id));
    if (!record || !from.includes(record.status)) return null;
    const next: IStepApprovalRequest = {
      ...record,
      status: change.status,
      ...(change.answer ? { answer: clone(change.answer) } : {}),
      ...(change.closed ? { closed: clone(change.closed) } : {}),
      ...(change.wake ? { wake: { pending: true, requestedAt: new Date(change.at.getTime()) } } : {}),
      updatedAt: new Date(),
    };
    this.records.set(record.id, next);
    return clone(next);
  }

  async setTaskId(id: string, taskId: string): Promise<void> {
    const record = this.records.get(String(id));
    if (record) record.taskId = String(taskId);
  }

  async markWoken(id: string, at: Date): Promise<void> {
    const record = this.records.get(String(id));
    if (record && record.wake.pending && record.wake.requestedAt && record.wake.requestedAt.getTime() <= at.getTime()) {
      record.wake = { pending: false, requestedAt: record.wake.requestedAt };
    }
  }

  async recordUse(id: string, at: Date): Promise<void> {
    const record = this.records.get(String(id));
    if (record) {
      record.uses += 1;
      record.lastUsedAt = new Date(at.getTime());
    }
  }

  async findDue(now: Date, limit: number): Promise<IStepApprovalRequest[]> {
    return Array.from(this.records.values())
      .filter((record) => record.status === 'pending' && record.expiresAt.getTime() <= now.getTime())
      .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime())
      .slice(0, limit)
      .map(clone);
  }

  async findUnwoken(before: Date, limit: number): Promise<IStepApprovalRequest[]> {
    return Array.from(this.records.values())
      .filter((record) => record.wake.pending && !!record.wake.requestedAt && record.wake.requestedAt.getTime() <= before.getTime())
      .slice(0, limit)
      .map(clone);
  }
}

/**
 * Step approval requests in MongoDB (`reactory_workflow_step_approvals`).
 *
 * State changes only through `transition`, a single `findOneAndUpdate` whose
 * filter names the states the change may start from. Of two servers that try
 * to change the same pending request at the same moment (an answer and the
 * expiry sweep, or two answers), MongoDB applies one; the other matches
 * nothing and gets null.
 */
import mongoose from 'mongoose';
import WorkflowStepApprovalModel from '../../models/WorkflowStepApproval';
import type {
  IStepApprovalRequest,
  IStepApprovalStore,
  IStepApprovalTransition,
  NewStepApprovalRequest,
  StepApprovalStatus,
} from './types';

const isObjectIdText = (value: string): boolean => /^[0-9a-f]{24}$/i.test(value);

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

const date = (value: unknown): Date | null => {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value as any);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/** A stored document as the record the rest of the code uses. */
export function toStepApprovalRequest(doc: any): IStepApprovalRequest {
  const answer = doc.answer && doc.answer.by
    ? {
      by: String(doc.answer.by),
      byEmail: text(doc.answer.byEmail),
      at: date(doc.answer.at) as Date,
      decision: doc.answer.decision === 'approve' ? 'approve' as const : 'reject' as const,
      scope: doc.answer.scope === 'run' ? 'run' as const : doc.answer.scope === 'once' ? 'once' as const : null,
      reason: text(doc.answer.reason),
      samePerson: doc.answer.samePerson === true,
      grant: doc.answer.grant === 'owner' ? 'owner' as const : 'client_admin' as const,
    }
    : null;
  return {
    id: String(doc._id),
    clientKey: String(doc.clientKey),
    clientId: text(doc.clientId),
    tenantId: text(doc.tenantId),
    instanceId: String(doc.instanceId),
    executionId: String(doc.executionId),
    workflow: {
      nameSpace: String(doc.workflow?.nameSpace ?? ''),
      name: String(doc.workflow?.name ?? ''),
      version: String(doc.workflow?.version ?? ''),
      contentHash: String(doc.workflow?.contentHash ?? ''),
    },
    ownerId: String(doc.ownerId),
    starter: { id: String(doc.starter?.id ?? ''), email: text(doc.starter?.email), name: text(doc.starter?.name) },
    step: { id: String(doc.step?.id ?? ''), type: String(doc.step?.type ?? '') },
    requestedAt: date(doc.requestedAt) as Date,
    expiresAt: date(doc.expiresAt) as Date,
    fingerprint: String(doc.fingerprint),
    view: { configuration: doc.view?.configuration ?? null, truncated: doc.view?.truncated === true },
    privilegedSteps: (Array.isArray(doc.privilegedSteps) ? doc.privilegedSteps : [])
      .map((step: any) => ({ id: String(step.id), type: String(step.type) })),
    status: doc.status as StepApprovalStatus,
    answer,
    closed: doc.closed && doc.closed.reason ? { reason: String(doc.closed.reason), at: date(doc.closed.at) as Date } : null,
    taskId: text(doc.taskId),
    wake: { pending: doc.wake?.pending === true, requestedAt: date(doc.wake?.requestedAt) },
    uses: Number(doc.uses) || 0,
    lastUsedAt: date(doc.lastUsedAt),
    updatedAt: date(doc.updatedAt) ?? new Date(0),
  };
}

export interface IMongoStepApprovalStoreOptions {
  /** The model; defaults to `WorkflowStepApproval`. Tests pass a stand-in. */
  model?: any;
}

/** The store cannot be used: no database connection. */
export class StepApprovalStoreUnavailableError extends Error {
  constructor() {
    super('The workflow step approval store is not connected');
    this.name = 'StepApprovalStoreUnavailableError';
  }
}

const CONNECTED_STATE = 1;

export class MongoStepApprovalStore implements IStepApprovalStore {
  private readonly modelValue: any;
  private readonly ownModel: boolean;

  constructor(options: IMongoStepApprovalStoreOptions = {}) {
    this.modelValue = options.model || WorkflowStepApprovalModel;
    this.ownModel = !options.model;
  }

  /**
   * The model, once the database is connected. Without a connection every
   * call fails at once rather than waiting on Mongoose's buffer: a step that
   * needs an approval then fails its attempt (retried under its policy), and
   * the sweep tries again later. Nothing is assumed approved.
   */
  private get model(): any {
    if (this.ownModel && mongoose.connection?.readyState !== CONNECTED_STATE) throw new StepApprovalStoreUnavailableError();
    return this.modelValue;
  }

  async create(request: NewStepApprovalRequest): Promise<IStepApprovalRequest> {
    const created = await this.model.create({
      ...request,
      status: 'pending',
      answer: null,
      closed: null,
      taskId: null,
      wake: { pending: false, requestedAt: null },
      uses: 0,
      lastUsedAt: null,
    });
    return toStepApprovalRequest(typeof created.toObject === 'function' ? created.toObject() : created);
  }

  async getById(id: string): Promise<IStepApprovalRequest | null> {
    const key = text(id);
    if (!key || !isObjectIdText(key)) return null;
    const doc = await this.model.findOne({ _id: new mongoose.Types.ObjectId(key) }).lean().exec();
    return doc ? toStepApprovalRequest(doc) : null;
  }

  async latestForExecution(instanceId: string, executionId: string): Promise<IStepApprovalRequest | null> {
    const docs = await this.model.find({ instanceId: String(instanceId), executionId: String(executionId) })
      .sort({ requestedAt: -1, _id: -1 }).limit(1).lean().exec();
    return docs && docs[0] ? toStepApprovalRequest(docs[0]) : null;
  }

  async runScopeApproval(instanceId: string): Promise<IStepApprovalRequest | null> {
    const docs = await this.model.find({ instanceId: String(instanceId), status: 'approved', 'answer.scope': 'run' })
      .sort({ requestedAt: -1, _id: -1 }).limit(1).lean().exec();
    return docs && docs[0] ? toStepApprovalRequest(docs[0]) : null;
  }

  async findByTaskId(taskId: string): Promise<IStepApprovalRequest | null> {
    const key = text(taskId);
    if (!key) return null;
    const doc = await this.model.findOne({ taskId: key }).lean().exec();
    return doc ? toStepApprovalRequest(doc) : null;
  }

  async listPendingForInstance(instanceId: string, limit: number): Promise<IStepApprovalRequest[]> {
    const docs = await this.model.find({ status: 'pending', instanceId: String(instanceId) })
      .sort({ requestedAt: 1, _id: 1 }).limit(limit).lean().exec();
    return (docs || []).map(toStepApprovalRequest);
  }

  async listPending(clientKey: string, limit: number): Promise<IStepApprovalRequest[]> {
    const docs = await this.model.find({ status: 'pending', clientKey: String(clientKey) })
      .sort({ requestedAt: -1, _id: -1 }).limit(limit).lean().exec();
    return (docs || []).map(toStepApprovalRequest);
  }

  async transition(id: string, from: StepApprovalStatus[], change: IStepApprovalTransition): Promise<IStepApprovalRequest | null> {
    const key = text(id);
    if (!key || !isObjectIdText(key) || from.length === 0) return null;
    const set: Record<string, unknown> = { status: change.status };
    if (change.answer) set.answer = change.answer;
    if (change.closed) set.closed = change.closed;
    if (change.wake) set.wake = { pending: true, requestedAt: change.at };
    const doc = await this.model.findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId(key), status: { $in: from } },
      { $set: set },
      { new: true },
    ).lean().exec();
    return doc ? toStepApprovalRequest(doc) : null;
  }

  async setTaskId(id: string, taskId: string): Promise<void> {
    const key = text(id);
    if (!key || !isObjectIdText(key)) return;
    await this.model.updateOne({ _id: new mongoose.Types.ObjectId(key) }, { $set: { taskId: String(taskId) } }).exec();
  }

  async markWoken(id: string, at: Date): Promise<void> {
    const key = text(id);
    if (!key || !isObjectIdText(key)) return;
    // Only a wake asked for at or before this publish is cleared; a later state
    // change asks again.
    await this.model.updateOne(
      { _id: new mongoose.Types.ObjectId(key), 'wake.pending': true, 'wake.requestedAt': { $lte: at } },
      { $set: { 'wake.pending': false } },
    ).exec();
  }

  async recordUse(id: string, at: Date): Promise<void> {
    const key = text(id);
    if (!key || !isObjectIdText(key)) return;
    await this.model.updateOne({ _id: new mongoose.Types.ObjectId(key) }, { $inc: { uses: 1 }, $set: { lastUsedAt: at } }).exec();
  }

  async findDue(now: Date, limit: number): Promise<IStepApprovalRequest[]> {
    const docs = await this.model.find({ status: 'pending', expiresAt: { $lte: now } })
      .sort({ expiresAt: 1, _id: 1 }).limit(limit).lean().exec();
    return (docs || []).map(toStepApprovalRequest);
  }

  async findUnwoken(before: Date, limit: number): Promise<IStepApprovalRequest[]> {
    const docs = await this.model.find({ 'wake.pending': true, 'wake.requestedAt': { $lte: before } })
      .sort({ 'wake.requestedAt': 1, _id: 1 }).limit(limit).lean().exec();
    return (docs || []).map(toStepApprovalRequest);
  }
}

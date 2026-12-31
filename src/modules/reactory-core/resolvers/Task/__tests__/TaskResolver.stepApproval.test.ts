/**
 * WP-37: the task of a step approval request is the server's. It lists the
 * request in the owner's task queue; it is never a way to answer it.
 *
 * `completeWorkflowTask` on it is refused (the request is answered with
 * `answerWorkflowStepApproval`, which shows the approver what will run), and
 * so are `updateTask` and `deleteTask`. `createTask` cannot make one. Whatever
 * is tried, the request stays pending and no event is published.
 */
import { ObjectId } from 'mongodb';
import TaskResolver from '../TaskResolver';
import TaskModel from '../../../models/Task';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { configureStepApprovals } from '../../../workflow/approvals/runtime';
import { StepApprovalService, STEP_APPROVAL_TASK_CATEGORY } from '../../../workflow/approvals/StepApprovalService';
import { InMemoryStepApprovalStore } from '../../../workflow/approvals/__tests__/support/InMemoryStepApprovalStore';
import { newRequest } from '../../../workflow/approvals/__tests__/support/stepApprovalStoreScenarios';

jest.mock('../../../models/Task', () => {
  const { ObjectId: MockObjectId } = require('mongodb');
  const store = new Map<string, any>();
  // Ids compare by their text, as MongoDB compares an ObjectId with its hex string cast by Mongoose.
  const same = (a: any, b: any) => a === b || (a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b));
  const matches = (doc: any, query: Record<string, any>) =>
    Object.entries(query).every(([key, value]) => same(doc[key], value));

  class FakeTask {
    static store = store;
    static findById = jest.fn((id: any) => ({ exec: async () => store.get(String(id)) ?? null }));
    static findOne = jest.fn((query: Record<string, any>) => ({
      exec: async () => [...store.values()].find((doc) => matches(doc, query)) ?? null,
    }));
    static findByIdAndDelete = jest.fn((id: any) => ({
      exec: async () => {
        const doc = store.get(String(id)) ?? null;
        store.delete(String(id));
        return doc;
      },
    }));

    _id: any;

    constructor(fields: Record<string, any>) {
      Object.assign(this, fields);
      if (!this._id) this._id = new MockObjectId();
    }
  }
  (FakeTask.prototype as any).save = jest.fn(async function save(this: any) {
    store.set(this._id.toString(), this);
    return this;
  });

  return { __esModule: true, default: FakeTask };
});

const Tasks: any = TaskModel;

const OWNER_ID = new ObjectId();
const STARTER_ID = new ObjectId();
const CLIENT_A = 'client-a';

const createContext = (userId: ObjectId, roles: string[] = ['USER'], workflowService: any = null) => ({
  user: { _id: userId, email: `${userId.toHexString()}@example.test` },
  partner: { _id: new ObjectId(), key: CLIENT_A },
  hasRole: jest.fn((role: string) => roles.includes(role)),
  log: jest.fn(),
  getService: jest.fn((id: string) => (id === 'core.ReactoryWorkflowService@1.0.0' ? workflowService : null)),
});

const resolverMap = () => (Object.create((TaskResolver as any).prototype) as any).resolver;
const completeTask = (context: any, taskId: string, resultData: any = { approved: true }) =>
  resolverMap().Mutation.completeWorkflowTask(null, { taskId, resultData }, context, {});
const updateTask = (context: any, id: string, input: Record<string, any>) => resolverMap().Mutation.updateTask(null, { id, input }, context, {});
const deleteTask = (context: any, id: string) => resolverMap().Mutation.deleteTask(null, { id }, context, {});
const createTask = (context: any, input: Record<string, any>) => resolverMap().Mutation.createTask(null, { input }, context, {});

describe('the task of a step approval request', () => {
  let store: InMemoryStepApprovalStore;
  let requestId: string;
  let taskId: string;
  const published: unknown[] = [];
  const workflowService = {
    getWorkflowHistoryById: jest.fn(async () => ({ tenantId: CLIENT_A, data: { __identity: { partnerKey: CLIENT_A } }, executionPointers: [] as any[] })),
    publishWorkflowEvent: jest.fn(async (...args: unknown[]) => { published.push(args); return { success: true }; }),
  };

  beforeEach(async () => {
    Tasks.store.clear();
    published.length = 0;
    store = new InMemoryStepApprovalStore();
    configureStepApprovals(new StepApprovalService({
      store,
      publish: async (...args) => { published.push(args); },
      loadInstance: async () => null,
      promotionHolds: async () => true,
      loadPrincipal: async () => null,
    }));
    const request = await store.create(newRequest({ instanceId: 'run-1', ownerId: OWNER_ID.toHexString(), starter: { id: STARTER_ID.toHexString(), email: null, name: null } }));
    const task = new Tasks({
      title: 'Approve step "probe" (custom)',
      category: STEP_APPROVAL_TASK_CATEGORY,
      workflowStatus: 'awaiting_approval',
      status: 'pending',
      instanceId: 'run-1',
      componentProps: { stepApprovalRequestId: request.id },
      user: OWNER_ID,
    });
    Tasks.store.set(task._id.toString(), task);
    await store.setTaskId(request.id, task._id.toString());
    requestId = request.id;
    taskId = task._id.toString();
  });

  afterAll(() => configureStepApprovals(null));

  const unchanged = async () => {
    expect((await store.getById(requestId))?.status).toBe('pending');
    expect(Tasks.store.get(taskId).status).toBe('pending');
    expect(published).toEqual([]);
  };

  it('completeWorkflowTask by the owner, whose task it is, does not answer the request: it is refused', async () => {
    await expect(completeTask(createContext(OWNER_ID), taskId)).rejects.toThrow(/answerWorkflowStepApproval/);
    await unchanged();
  });

  it('completeWorkflowTask by the starter does not approve', async () => {
    await expect(completeTask(createContext(STARTER_ID), taskId)).rejects.toBeInstanceOf(InsufficientPermissions);
    await unchanged();
  });

  it('completeWorkflowTask by a workflow administrator of the client does not approve either', async () => {
    await expect(completeTask(createContext(new ObjectId(), ['USER', 'WORKFLOW_ADMIN'], workflowService), taskId)).rejects.toBeInstanceOf(InsufficientPermissions);
    await unchanged();
  });

  it('updateTask to a completed status does not approve: it is refused', async () => {
    await expect(updateTask(createContext(OWNER_ID), taskId, { status: 'completed', percentComplete: 100 })).rejects.toThrow(/answerWorkflowStepApproval/);
    await unchanged();
  });

  it('deleteTask is refused', async () => {
    await expect(deleteTask(createContext(OWNER_ID), taskId)).rejects.toBeInstanceOf(InsufficientPermissions);
    expect(Tasks.store.has(taskId)).toBe(true);
    await unchanged();
  });

  it('a task the records name is the request\'s task, whatever its category says', async () => {
    Tasks.store.get(taskId).category = 'workflow';
    await expect(completeTask(createContext(OWNER_ID), taskId)).rejects.toBeInstanceOf(InsufficientPermissions);
    await unchanged();
  });

  it('createTask cannot make one, and updateTask cannot turn a task into one', async () => {
    await expect(createTask(createContext(OWNER_ID), { title: 'Approve', category: STEP_APPROVAL_TASK_CATEGORY })).rejects.toBeInstanceOf(InsufficientPermissions);
    const own = new Tasks({ title: 'Mine', category: 'personal', status: 'pending', user: OWNER_ID });
    Tasks.store.set(own._id.toString(), own);
    await expect(updateTask(createContext(OWNER_ID), own._id.toString(), { category: STEP_APPROVAL_TASK_CATEGORY })).rejects.toBeInstanceOf(InsufficientPermissions);
    expect(own.category).toBe('personal');
  });

  it('an ordinary task of the same owner still completes', async () => {
    const own = new Tasks({ title: 'Mine', category: 'personal', status: 'pending', user: OWNER_ID });
    Tasks.store.set(own._id.toString(), own);
    const result = await completeTask(createContext(OWNER_ID), own._id.toString());
    expect(result.success).toBe(true);
    expect((await store.getById(requestId))?.status).toBe('pending');
  });
});

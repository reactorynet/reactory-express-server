/**
 * Who may create, update or delete a task, and what a completed task may resume.
 *
 * `task` and `completeWorkflowTask` already allow only the task's own user or an
 * ADMIN / WORKFLOW_ADMIN of the client its workflow instance runs under. These
 * tests pin the same rule on the other mutations, plus two ways a task created by
 * hand could otherwise resume someone else's workflow:
 *
 *  - `updateTask` and `deleteTask` needed only the USER role, so anyone could change
 *    or delete another user's approval task and leave the workflow stuck.
 *  - `createTask` accepted any `instanceId` and `stepId`. A user_activity step
 *    re-uses a pending task it finds for its instance and step, and when the
 *    task-completed publish failed, `completeWorkflowTask` fell back to signalling
 *    every step waiting on the instance, each under its own event key.
 *
 * The Task model is an in-memory fake, shared by the resolver and the real
 * UserActivityStep, so the last block runs the whole gate: the step raises its
 * task, the assignee completes it, and the step resumes.
 */
import { ObjectId } from 'mongodb';
import TaskResolver from '../TaskResolver';
import TaskModel from '../../../models/Task';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { UserActivityStep, TASK_COMPLETED_EVENT } from '../../../workflow/YamlFlow/steps/core/UserActivityStep';
import { StepExecutionContext } from '../../../workflow/YamlFlow/steps/interfaces/IYamlStep';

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
const saveSpy: jest.Mock = Tasks.prototype.save;

const CLIENT_A = 'client-a';
const CLIENT_B = 'client-b';
const INSTANCE_ID = 'instance-1';
const ASSIGNEE_ID = new ObjectId();
const OTHER_USER_ID = new ObjectId();

/** Puts a task in the store without counting it as a save by the code under test. */
const seedTask = (overrides: Record<string, any> = {}) => {
  const task = new Tasks({
    title: 'Approve the release',
    status: 'pending',
    category: 'workflow',
    workflowStatus: 'awaiting_input',
    workflowId: 'core.ReleaseApproval@1.0.0',
    instanceId: INSTANCE_ID,
    stepId: 'approve',
    user: ASSIGNEE_ID,
    componentProps: {},
    ...overrides,
  });
  Tasks.store.set(task._id.toString(), task);
  return task;
};

/** A waiting execution pointer, as getWorkflowHistoryById reports it. */
const waitingPointer = (stepName: string, eventName: string, eventKey: string) => ({
  stepName,
  eventName,
  eventKey,
  eventPublished: false,
});

const createWorkflowService = (instance: any = { tenantId: CLIENT_A, data: {}, executionPointers: [] }) => ({
  getWorkflowHistoryById: jest.fn().mockResolvedValue(instance),
  publishWorkflowEvent: jest.fn().mockResolvedValue({ success: true }),
  signalWorkflowInstance: jest.fn().mockResolvedValue({ success: true }),
});

interface Caller {
  id?: ObjectId;
  email?: string;
  roles?: string[];
  clientKey?: string | null;
}

/** A context whose roles all apply to its current client, as the real hasRole does. */
const createContext = (caller: Caller, workflowService: any) => {
  const roles = caller.roles ?? ['USER'];
  return {
    user: { _id: caller.id ?? new ObjectId(), email: caller.email ?? 'someone@reactory.net' },
    partner: caller.clientKey === null ? undefined : { _id: new ObjectId(), key: caller.clientKey ?? CLIENT_A },
    hasRole: jest.fn((role: string) => roles.includes(role)),
    hasAnyRole: jest.fn((wanted: string[]) => wanted.some((role) => roles.includes(role))),
    log: jest.fn(),
    getService: jest.fn((serviceId: string) =>
      serviceId === 'core.ReactoryWorkflowService@1.0.0' ? workflowService : null,
    ),
  };
};

const assignee = (): Caller => ({ id: ASSIGNEE_ID, email: 'assignee@reactory.net' });
const otherUser = (): Caller => ({ id: OTHER_USER_ID, email: 'other@reactory.net' });
const workflowAdmin = (clientKey = CLIENT_A): Caller => ({
  email: 'wf-admin@reactory.net',
  roles: ['USER', 'WORKFLOW_ADMIN'],
  clientKey,
});
const clientAdmin = (clientKey = CLIENT_A): Caller => ({
  email: 'admin@reactory.net',
  roles: ['USER', 'ADMIN'],
  clientKey,
});

/** Runs a resolver the way GraphQL does: through the class's resolver map, detached. */
const resolverMap = () => (Object.create((TaskResolver as any).prototype) as any).resolver;

const createTask = async (context: any, input: Record<string, any>) =>
  resolverMap().Mutation.createTask(null, { input }, context, {});

const updateTask = async (context: any, id: string, input: Record<string, any>) =>
  resolverMap().Mutation.updateTask(null, { id, input }, context, {});

const deleteTask = async (context: any, id: string) => resolverMap().Mutation.deleteTask(null, { id }, context, {});

const completeTask = async (context: any, taskId: string, resultData: any = { approved: true }) =>
  resolverMap().Mutation.completeWorkflowTask(null, { taskId, resultData }, context, {});

const loggedAdminAction = (context: any, action: string) =>
  context.log.mock.calls.some((call: any[]) =>
    new RegExp(`${action} by a workflow admin on behalf`).test(String(call[0])),
  );

describe('TaskResolver task mutations', () => {
  let workflowService: any;

  beforeEach(() => {
    jest.clearAllMocks();
    Tasks.store.clear();
    workflowService = createWorkflowService();
  });

  describe('updateTask', () => {
    it('refuses another USER before anything changes', async () => {
      const task = seedTask();
      const context = createContext(otherUser(), workflowService);

      await expect(
        updateTask(context, task._id.toString(), { status: 'cancelled', title: 'hijacked' }),
      ).rejects.toBeInstanceOf(InsufficientPermissions);
      expect(task.status).toBe('pending');
      expect(task.title).toBe('Approve the release');
      expect(saveSpy).not.toHaveBeenCalled();
      // Plain users never trigger an instance lookup.
      expect(workflowService.getWorkflowHistoryById).not.toHaveBeenCalled();
    });

    it("lets the task's user update it", async () => {
      const task = seedTask();
      const context = createContext(assignee(), workflowService);

      const updated = await updateTask(context, task._id.toString(), { percentComplete: 50, title: 'Approve v2' });

      expect(updated).toBe(task);
      expect(task.percentComplete).toBe(50);
      expect(task.title).toBe('Approve v2');
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });

    it("lets a WORKFLOW_ADMIN of the instance's client update it, and logs it", async () => {
      const task = seedTask();
      const context = createContext(workflowAdmin(), workflowService);

      await updateTask(context, task._id.toString(), { dueDate: new Date('2026-12-31') });

      expect(task.dueDate).toEqual(new Date('2026-12-31'));
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(workflowService.getWorkflowHistoryById).toHaveBeenCalledWith(INSTANCE_ID);
      expect(loggedAdminAction(context, 'updated')).toBe(true);
    });

    it('refuses an admin of a different client', async () => {
      const task = seedTask();
      const context = createContext(clientAdmin(CLIENT_B), workflowService);

      await expect(updateTask(context, task._id.toString(), { status: 'cancelled' })).rejects.toBeInstanceOf(
        InsufficientPermissions,
      );
      expect(task.status).toBe('pending');
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('cannot move a task onto another user or another workflow', async () => {
      const task = seedTask();
      const context = createContext(assignee(), workflowService);

      await updateTask(context, task._id.toString(), {
        title: 'renamed',
        user: OTHER_USER_ID,
        instanceId: 'instance-2',
        stepId: 'other-step',
      });

      expect(task.title).toBe('renamed');
      expect(task.user).toBe(ASSIGNEE_ID);
      expect(task.instanceId).toBe(INSTANCE_ID);
      expect(task.stepId).toBe('approve');
    });

    it('still reports an unknown id as not found', async () => {
      const context = createContext(otherUser(), workflowService);

      await expect(updateTask(context, new ObjectId().toString(), { title: 'x' })).rejects.toThrow(
        /Task not found/,
      );
    });
  });

  describe('deleteTask', () => {
    it('refuses another USER before anything is removed', async () => {
      const task = seedTask();
      const context = createContext(otherUser(), workflowService);

      await expect(deleteTask(context, task._id.toString())).rejects.toBeInstanceOf(InsufficientPermissions);
      expect(Tasks.findByIdAndDelete).not.toHaveBeenCalled();
      expect(Tasks.store.has(task._id.toString())).toBe(true);
    });

    it("lets the task's user delete it", async () => {
      const task = seedTask();
      const context = createContext(assignee(), workflowService);

      await expect(deleteTask(context, task._id.toString())).resolves.toEqual(
        expect.objectContaining({ success: true }),
      );
      expect(Tasks.store.has(task._id.toString())).toBe(false);
    });

    it("lets an ADMIN of the instance's client delete it, and logs it", async () => {
      const task = seedTask();
      const context = createContext(clientAdmin(), workflowService);

      await expect(deleteTask(context, task._id.toString())).resolves.toEqual(
        expect.objectContaining({ success: true }),
      );
      expect(Tasks.store.has(task._id.toString())).toBe(false);
      expect(loggedAdminAction(context, 'deleted')).toBe(true);
    });

    it('refuses an admin of a different client', async () => {
      const task = seedTask();
      const context = createContext(workflowAdmin(CLIENT_B), workflowService);

      await expect(deleteTask(context, task._id.toString())).rejects.toBeInstanceOf(InsufficientPermissions);
      expect(Tasks.store.has(task._id.toString())).toBe(true);
    });

    it('still reports an unknown id as not found', async () => {
      const context = createContext(otherUser(), workflowService);

      await expect(deleteTask(context, new ObjectId().toString())).resolves.toEqual(
        expect.objectContaining({ success: false }),
      );
    });
  });

  describe('createTask', () => {
    it('lets a USER create a personal task, owned by them', async () => {
      const context = createContext(otherUser(), workflowService);

      const task = await createTask(context, { title: 'Buy milk', category: 'personal' });

      expect(String(task.user)).toBe(OTHER_USER_ID.toString());
      expect(task.status).toBe('pending');
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(workflowService.getWorkflowHistoryById).not.toHaveBeenCalled();
    });

    it("refuses a USER binding a task to someone else's workflow instance", async () => {
      const context = createContext(otherUser(), workflowService);

      await expect(
        createTask(context, { title: 'Approve', instanceId: INSTANCE_ID, stepId: 'approve' }),
      ).rejects.toBeInstanceOf(InsufficientPermissions);
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('refuses a USER binding a task even to an instance they started', async () => {
      // The starter is the person a reviewer gate exists to check.
      workflowService = createWorkflowService({
        tenantId: CLIENT_A,
        data: { __identity: { userId: OTHER_USER_ID.toString(), partnerKey: CLIENT_A } },
        executionPointers: [],
      });
      const context = createContext(otherUser(), workflowService);

      await expect(createTask(context, { title: 'Approve', instanceId: INSTANCE_ID })).rejects.toBeInstanceOf(
        InsufficientPermissions,
      );
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('refuses a step id without an instance id', async () => {
      const context = createContext(workflowAdmin(), workflowService);

      await expect(createTask(context, { title: 'Approve', stepId: 'approve' })).rejects.toBeInstanceOf(
        InsufficientPermissions,
      );
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it("lets a WORKFLOW_ADMIN of the instance's client create a bound task, and logs it", async () => {
      const context = createContext(workflowAdmin(), workflowService);

      const task = await createTask(context, { title: 'Extra review', instanceId: INSTANCE_ID, stepId: 'review' });

      expect(task.instanceId).toBe(INSTANCE_ID);
      expect(String(task.user)).toBe(context.user._id.toString());
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(workflowService.getWorkflowHistoryById).toHaveBeenCalledWith(INSTANCE_ID);
      expect(
        context.log.mock.calls.some((call: any[]) => /created by a workflow admin/.test(String(call[0]))),
      ).toBe(true);
    });

    it('refuses an admin of a different client', async () => {
      const context = createContext(clientAdmin(CLIENT_B), workflowService);

      await expect(createTask(context, { title: 'Approve', instanceId: INSTANCE_ID })).rejects.toBeInstanceOf(
        InsufficientPermissions,
      );
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('refuses an admin when the instance cannot be found', async () => {
      workflowService.getWorkflowHistoryById.mockResolvedValue(null);
      const context = createContext(workflowAdmin(), workflowService);

      await expect(
        createTask(context, { title: 'Approve', instanceId: 'not-a-workflow-instance' }),
      ).rejects.toBeInstanceOf(InsufficientPermissions);
    });
  });

  describe('resuming a workflow when the task-completed publish fails', () => {
    const REAL_TASK_ID = new ObjectId().toString();
    const SIBLING_TASK_ID = new ObjectId().toString();

    /**
     * An instance with a user_activity gate waiting on its own task, and a
     * wait_event step waiting on a key only its workflow knows.
     */
    const instanceWithWaiters = (...extra: any[]) => ({
      tenantId: CLIENT_A,
      data: {},
      executionPointers: [
        waitingPointer('approve', TASK_COMPLETED_EVENT, REAL_TASK_ID),
        waitingPointer('waitForWake', 'agent.continuation.wake', 'secret-correlation-key'),
        ...extra,
      ],
    });

    const publishedKeys = () => workflowService.publishWorkflowEvent.mock.calls.map((call: any[]) => call[1]);

    beforeEach(() => {
      workflowService = createWorkflowService(instanceWithWaiters());
      workflowService.publishWorkflowEvent.mockResolvedValue({ success: false, message: 'engine unavailable' });
    });

    it.each([
      ['without a step id', {}],
      ['with the gate step id', { stepId: 'approve' }],
    ])('a task created by hand %s resumes nothing', async (_label, binding) => {
      // e.g. created before createTask checked bindings: it belongs to the user who
      // made it, so they may complete it, but no step is waiting on it.
      const forged = seedTask({ user: OTHER_USER_ID, stepId: undefined, ...binding });
      const context = createContext(otherUser(), workflowService);

      const result = await completeTask(context, forged._id.toString(), { approved: true });

      expect(result.success).toBe(true);
      expect(forged.status).toBe('completed');
      expect(workflowService.signalWorkflowInstance).not.toHaveBeenCalled();
      expect(publishedKeys()).toEqual([forged._id.toString()]);
      expect(publishedKeys()).not.toContain(REAL_TASK_ID);
      expect(publishedKeys()).not.toContain('secret-correlation-key');
      expect(context.log).toHaveBeenCalledWith(
        expect.stringContaining('no step is waiting on it'),
        expect.anything(),
        'warn',
        'TaskResolver',
      );
    });

    it('a task a step is waiting on is published once more, and only for that task', async () => {
      workflowService = createWorkflowService(
        // A second gate of the same step, as in a foreach, waiting on its own task.
        instanceWithWaiters(waitingPointer('approve', TASK_COMPLETED_EVENT, SIBLING_TASK_ID)),
      );
      workflowService.publishWorkflowEvent
        .mockResolvedValueOnce({ success: false, message: 'engine unavailable' })
        .mockResolvedValueOnce({ success: true });
      const task = seedTask({ _id: new ObjectId(REAL_TASK_ID) });
      const context = createContext(assignee(), workflowService);

      const result = await completeTask(context, REAL_TASK_ID, { approved: true });

      expect(result.signalResult).toEqual({ success: true });
      expect(task.status).toBe('completed');
      expect(workflowService.signalWorkflowInstance).not.toHaveBeenCalled();
      expect(workflowService.publishWorkflowEvent).toHaveBeenCalledTimes(2);
      for (const call of workflowService.publishWorkflowEvent.mock.calls) {
        expect(call).toEqual([
          TASK_COMPLETED_EVENT,
          REAL_TASK_ID,
          expect.objectContaining({ approved: true, completedBy: ASSIGNEE_ID.toString() }),
          CLIENT_A,
        ]);
      }
    });

    it('does not retry for a step that already received its event', async () => {
      workflowService = createWorkflowService({
        tenantId: CLIENT_A,
        data: {},
        executionPointers: [{ ...waitingPointer('approve', TASK_COMPLETED_EVENT, REAL_TASK_ID), eventPublished: true }],
      });
      workflowService.publishWorkflowEvent.mockResolvedValue({ success: false, message: 'engine unavailable' });
      seedTask({ _id: new ObjectId(REAL_TASK_ID) });

      await completeTask(createContext(assignee(), workflowService), REAL_TASK_ID);

      expect(workflowService.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe('user_activity gate, end to end', () => {
    const makeStepContext = (opts: { eventPublished?: boolean; eventData?: any; stepResults?: any } = {}) =>
      ({
        inputs: {},
        workflowInputs: {},
        variables: {},
        env: {},
        stepResults: opts.stepResults || {},
        logger: { log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
        workflow: {
          id: 'core.ReleaseApproval@1.0.0',
          instanceId: INSTANCE_ID,
          nameSpace: 'core',
          name: 'ReleaseApproval',
          version: '1.0.0',
          tenantId: CLIENT_A,
        },
        // The instance runs as the user who started it; with no assignee configured,
        // the gate is theirs.
        reactoryContext: {
          user: { _id: ASSIGNEE_ID },
          partner: { key: CLIENT_A },
          hasFeature: () => false,
          getService: (): null => null,
        },
        control: { supportsSuspend: true, eventPublished: opts.eventPublished === true, eventData: opts.eventData },
      }) as unknown as StepExecutionContext;

    it('raises the task, lets its assignee complete it, and resumes the step', async () => {
      const step = new UserActivityStep('approve', { activityType: 'approval', message: 'Approve the release' });

      // 1. The step raises its task and suspends on it.
      const raised = await step.execute(makeStepContext());
      const taskId = raised.outputs.taskId;
      const task = Tasks.store.get(taskId);
      expect(task).toEqual(
        expect.objectContaining({ instanceId: INSTANCE_ID, stepId: 'approve', status: 'pending' }),
      );
      expect(String(task.user)).toBe(ASSIGNEE_ID.toString());
      expect(raised.control?.waitForEvent).toEqual({ eventName: TASK_COMPLETED_EVENT, eventKey: taskId });

      // 2. The assignee completes it, which publishes the event the step waits on.
      workflowService = createWorkflowService({
        tenantId: CLIENT_A,
        data: {},
        executionPointers: [waitingPointer('approve', TASK_COMPLETED_EVENT, taskId)],
      });
      const result = await completeTask(createContext(assignee(), workflowService), taskId, {
        approved: true,
        comment: 'ship it',
      });
      expect(result.success).toBe(true);
      expect(task.status).toBe('completed');
      expect(workflowService.publishWorkflowEvent).toHaveBeenCalledTimes(1);
      const [eventName, eventKey, payload, tenantId] = workflowService.publishWorkflowEvent.mock.calls[0];
      expect([eventName, eventKey, tenantId]).toEqual([TASK_COMPLETED_EVENT, taskId, CLIENT_A]);

      // 3. The engine re-runs the step with that payload, and it completes.
      const resumed = await step.execute(
        makeStepContext({
          eventPublished: true,
          eventData: payload,
          stepResults: { approve: { success: true, outputs: raised.outputs, metadata: {} } },
        }),
      );
      expect(resumed.success).toBe(true);
      expect(resumed.outputs).toEqual(
        expect.objectContaining({
          status: 'completed',
          approved: true,
          taskId,
          completedBy: ASSIGNEE_ID.toString(),
          completedByEmail: 'assignee@reactory.net',
        }),
      );
    });

    it('re-uses its own pending task on a retry before the suspension', async () => {
      const own = seedTask({ user: ASSIGNEE_ID, stepId: 'approve' });
      const step = new UserActivityStep('approve', { activityType: 'approval' });
      const raised = await step.execute(makeStepContext());
      expect(raised.outputs.taskId).toBe(own._id.toString());
      expect(Tasks.store.size).toBe(1);
    });

    it('never adopts a pending task of another user for the same instance and step, however it got there', async () => {
      // Written straight to the collection, as a task created before createTask
      // checked bindings could have been.
      const planted = seedTask({ user: OTHER_USER_ID, stepId: 'approve' });
      const step = new UserActivityStep('approve', { activityType: 'approval' });
      const raised = await step.execute(makeStepContext());
      expect(raised.outputs.taskId).not.toBe(planted._id.toString());
      expect(String(Tasks.store.get(raised.outputs.taskId).user)).toBe(ASSIGNEE_ID.toString());
      expect(raised.control?.waitForEvent).toEqual({ eventName: TASK_COMPLETED_EVENT, eventKey: raised.outputs.taskId });
    });

    it('never adopts a task of another category for the same instance, step and user', async () => {
      const other = seedTask({ user: ASSIGNEE_ID, stepId: 'approve', category: 'workflow_step_approval' });
      const step = new UserActivityStep('approve', { activityType: 'approval' });
      const raised = await step.execute(makeStepContext());
      expect(raised.outputs.taskId).not.toBe(other._id.toString());
    });

    it('cannot be pre-empted by a task another USER creates for the same instance and step', async () => {
      // The step re-uses a pending task it finds for its instance and step. A task
      // planted there first would have been adopted, and completable by its creator.
      await expect(
        createTask(createContext(otherUser(), workflowService), {
          title: 'Approve the release',
          instanceId: INSTANCE_ID,
          stepId: 'approve',
        }),
      ).rejects.toBeInstanceOf(InsufficientPermissions);

      const step = new UserActivityStep('approve', { activityType: 'approval' });
      const raised = await step.execute(makeStepContext());

      expect(Tasks.store.size).toBe(1);
      expect(String(Tasks.store.get(raised.outputs.taskId).user)).toBe(ASSIGNEE_ID.toString());
    });
  });
});

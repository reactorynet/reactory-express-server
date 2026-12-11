/**
 * Who may read (`task`) or complete (`completeWorkflowTask`) a task.
 *
 * Both operations used to need only the USER role, so any signed-in user could
 * read or close any task by id, including another user's approval gate. They now
 * allow the task's own user (a user_activity step stores its assignee there), or a
 * caller who holds ADMIN or WORKFLOW_ADMIN in the client the task's workflow
 * instance runs under. Everyone else gets InsufficientPermissions, the error the
 * @roles decorator throws.
 */
import { ObjectId } from 'mongodb';
import TaskResolver from '../TaskResolver';
import TaskModel from '../../../models/Task';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { TASK_COMPLETED_EVENT } from '../../../workflow/YamlFlow/steps/core/UserActivityStep';
import { resolveWorkflowTaskAccess } from '../taskAccess';

jest.mock('../../../models/Task', () => {
  const model: any = jest.fn();
  model.findById = jest.fn();
  return { __esModule: true, default: model };
});

const CLIENT_A = 'client-a';
const CLIENT_B = 'client-b';
const INSTANCE_ID = 'instance-1';
const ASSIGNEE_ID = new ObjectId();

const createTask = (overrides: Record<string, any> = {}) => ({
  _id: new ObjectId(),
  title: 'Approve the release',
  status: 'pending',
  workflowId: 'core.ReleaseApproval@1.0.0',
  instanceId: INSTANCE_ID,
  stepId: 'approve',
  user: ASSIGNEE_ID,
  componentProps: {},
  save: jest.fn().mockResolvedValue(undefined),
  ...overrides,
});

const createWorkflowService = (instance: any = { tenantId: CLIENT_A, data: {} }) => ({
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
const otherUser = (): Caller => ({ email: 'other@reactory.net' });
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

/**
 * Runs a resolver the way GraphQL does: through the class's resolver map, detached.
 * The helpers are async because the @roles wrapper throws synchronously; GraphQL
 * treats that like a rejection, and so do these.
 */
const resolverMap = () => (Object.create((TaskResolver as any).prototype) as any).resolver;

const readTask = async (context: any, id: string) => resolverMap().Query.task(null, { id }, context, {});

const completeTask = async (context: any, taskId: string, resultData: any = { approved: true }) =>
  resolverMap().Mutation.completeWorkflowTask(null, { taskId, resultData }, context, {});

const stubTaskLookup = (task: any) => {
  (TaskModel as any).findById.mockReturnValue({ exec: jest.fn().mockResolvedValue(task) });
};

describe('TaskResolver task access', () => {
  let task: any;
  let workflowService: any;

  beforeEach(() => {
    jest.clearAllMocks();
    task = createTask();
    stubTaskLookup(task);
    workflowService = createWorkflowService();
  });

  describe('task query', () => {
    it('returns the task to its assignee without loading the instance', async () => {
      const context = createContext(assignee(), workflowService);

      await expect(readTask(context, task._id.toString())).resolves.toBe(task);
      expect(workflowService.getWorkflowHistoryById).not.toHaveBeenCalled();
    });

    it('refuses another USER with InsufficientPermissions', async () => {
      const context = createContext(otherUser(), workflowService);

      await expect(readTask(context, task._id.toString())).rejects.toBeInstanceOf(InsufficientPermissions);
      // Plain users never trigger an instance lookup.
      expect(workflowService.getWorkflowHistoryById).not.toHaveBeenCalled();
    });

    it('returns the task to a WORKFLOW_ADMIN of the instance client', async () => {
      const context = createContext(workflowAdmin(), workflowService);

      await expect(readTask(context, task._id.toString())).resolves.toBe(task);
      expect(workflowService.getWorkflowHistoryById).toHaveBeenCalledWith(INSTANCE_ID);
    });

    it('returns the task to an ADMIN of the instance client', async () => {
      const context = createContext(clientAdmin(), workflowService);

      await expect(readTask(context, task._id.toString())).resolves.toBe(task);
    });

    it('refuses an admin of a different client', async () => {
      const context = createContext(workflowAdmin(CLIENT_B), workflowService);

      await expect(readTask(context, task._id.toString())).rejects.toBeInstanceOf(InsufficientPermissions);
    });

    it('still returns null for an unknown id', async () => {
      stubTaskLookup(null);
      const context = createContext(otherUser(), workflowService);

      await expect(readTask(context, new ObjectId().toString())).resolves.toBeNull();
    });

    it('keeps the USER role gate in front of the ownership check', async () => {
      const context = createContext({ id: ASSIGNEE_ID, roles: [] }, workflowService);

      await expect(readTask(context, task._id.toString())).rejects.toBeInstanceOf(InsufficientPermissions);
      expect((TaskModel as any).findById).not.toHaveBeenCalled();
    });
  });

  describe('completeWorkflowTask mutation', () => {
    it('lets the assignee complete the task and publishes the task-completed event', async () => {
      const context = createContext(assignee(), workflowService);

      const result = await completeTask(context, task._id.toString(), { approved: true });

      expect(result.success).toBe(true);
      expect(task.status).toBe('completed');
      expect(task.save).toHaveBeenCalledTimes(1);
      expect(String(task.completedBy)).toBe(ASSIGNEE_ID.toString());
      expect(task.completedByEmail).toBe('assignee@reactory.net');
      // The workflow resumes: the event is keyed on the task id, under the instance's tenant.
      expect(workflowService.publishWorkflowEvent).toHaveBeenCalledWith(
        TASK_COMPLETED_EVENT,
        task._id.toString(),
        expect.objectContaining({
          approved: true,
          completedBy: ASSIGNEE_ID.toString(),
          completedByEmail: 'assignee@reactory.net',
          taskId: task._id.toString(),
        }),
        CLIENT_A,
      );
    });

    it('refuses another USER before anything is written or published', async () => {
      const context = createContext(otherUser(), workflowService);

      await expect(completeTask(context, task._id.toString())).rejects.toBeInstanceOf(InsufficientPermissions);
      expect(task.status).toBe('pending');
      expect(task.save).not.toHaveBeenCalled();
      expect(workflowService.publishWorkflowEvent).not.toHaveBeenCalled();
      expect(workflowService.signalWorkflowInstance).not.toHaveBeenCalled();
    });

    it('refuses another USER even when the payload claims to be the assignee', async () => {
      const context = createContext(otherUser(), workflowService);

      await expect(
        completeTask(context, task._id.toString(), { approved: true, completedBy: ASSIGNEE_ID.toString() }),
      ).rejects.toBeInstanceOf(InsufficientPermissions);
      expect(task.save).not.toHaveBeenCalled();
    });

    it('lets a WORKFLOW_ADMIN of the instance client complete it, stamped with the admin identity', async () => {
      const admin = workflowAdmin();
      const context = createContext(admin, workflowService);

      const result = await completeTask(context, task._id.toString(), { approved: true });

      expect(result.success).toBe(true);
      expect(task.status).toBe('completed');
      expect(String(task.completedBy)).toBe(context.user._id.toString());
      expect(task.completedByEmail).toBe('wf-admin@reactory.net');
      expect(workflowService.publishWorkflowEvent).toHaveBeenCalledWith(
        TASK_COMPLETED_EVENT,
        task._id.toString(),
        expect.objectContaining({ completedByEmail: 'wf-admin@reactory.net' }),
        CLIENT_A,
      );
      // Acting on someone else's task leaves an audit line.
      expect(
        context.log.mock.calls.some((call: any[]) => /completed by a workflow admin on behalf/.test(String(call[0]))),
      ).toBe(true);
    });

    it('lets an ADMIN of the instance client complete it', async () => {
      const context = createContext(clientAdmin(), workflowService);

      const result = await completeTask(context, task._id.toString());

      expect(result.success).toBe(true);
      expect(workflowService.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    });

    it('refuses an admin of a different client', async () => {
      const context = createContext(workflowAdmin(CLIENT_B), workflowService);

      await expect(completeTask(context, task._id.toString())).rejects.toBeInstanceOf(InsufficientPermissions);
      expect(task.save).not.toHaveBeenCalled();
      expect(workflowService.publishWorkflowEvent).not.toHaveBeenCalled();
    });

    it('still reports an unknown task id as not found rather than refused', async () => {
      stubTaskLookup(null);
      const context = createContext(otherUser(), workflowService);

      const result = await completeTask(context, new ObjectId().toString());

      expect(result).toEqual(expect.objectContaining({ success: false, task: null }));
    });
  });

  describe('resolveWorkflowTaskAccess', () => {
    it('matches an assignee stored as a plain string id', async () => {
      const context: any = createContext(assignee(), workflowService);

      await expect(
        resolveWorkflowTaskAccess(createTask({ user: ASSIGNEE_ID.toString() }), context),
      ).resolves.toBe('assignee');
    });

    it('matches an assignee on a populated user document', async () => {
      const context: any = createContext(assignee(), workflowService);

      await expect(
        resolveWorkflowTaskAccess(createTask({ user: { _id: ASSIGNEE_ID, email: 'assignee@reactory.net' } }), context),
      ).resolves.toBe('assignee');
    });

    it('uses the identity client when the instance has no tenant', async () => {
      workflowService = createWorkflowService({
        tenantId: null,
        data: { __identity: { userEmail: 'starter@reactory.net', partnerKey: CLIENT_A } },
      });

      await expect(
        resolveWorkflowTaskAccess(createTask(), createContext(workflowAdmin(CLIENT_A), workflowService) as any),
      ).resolves.toBe('client_admin');
      await expect(
        resolveWorkflowTaskAccess(createTask(), createContext(workflowAdmin(CLIENT_B), workflowService) as any),
      ).resolves.toBeNull();
    });

    it('gives admins nothing when the task has no workflow instance', async () => {
      const context: any = createContext(workflowAdmin(), workflowService);

      await expect(resolveWorkflowTaskAccess(createTask({ instanceId: undefined }), context)).resolves.toBeNull();
      expect(workflowService.getWorkflowHistoryById).not.toHaveBeenCalled();
    });

    it('gives admins nothing when the instance cannot be found', async () => {
      // e.g. a chat tool approval, whose instanceId holds a conversation id
      workflowService.getWorkflowHistoryById.mockResolvedValue(null);
      const context: any = createContext(workflowAdmin(), workflowService);

      await expect(resolveWorkflowTaskAccess(createTask(), context)).resolves.toBeNull();
    });

    it('gives admins nothing when the instance lookup throws, and logs why', async () => {
      workflowService.getWorkflowHistoryById.mockRejectedValue(new Error('persistence offline'));
      const context: any = createContext(workflowAdmin(), workflowService);

      await expect(resolveWorkflowTaskAccess(createTask(), context)).resolves.toBeNull();
      expect(context.log).toHaveBeenCalledWith(
        expect.stringContaining('Could not load workflow instance'),
        expect.anything(),
        'warn',
        'TaskResolver',
      );
    });

    it('gives admins nothing when the caller has no current client', async () => {
      const context: any = createContext({ ...workflowAdmin(), clientKey: null }, workflowService);

      await expect(resolveWorkflowTaskAccess(createTask(), context)).resolves.toBeNull();
      expect(context.hasRole).not.toHaveBeenCalled();
    });

    it('does not count WORKFLOW_OPERATOR as an admin', async () => {
      const context: any = createContext({ roles: ['USER', 'WORKFLOW_OPERATOR'] }, workflowService);

      await expect(resolveWorkflowTaskAccess(createTask(), context)).resolves.toBeNull();
    });
  });
});

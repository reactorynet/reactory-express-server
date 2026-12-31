/**
 * The step approval service as the server runs it: requests in MongoDB, the
 * owner's task in `reactory_tasks`, in-app notifications in
 * `reactory_notifications`, users and clients loaded the way a run's identity
 * is (`WorkflowIdentity.ts`), and an approver's principal built as for a
 * signed-in caller acting in the run's client (`Scheduler/scheduleOwner.ts`).
 *
 * The WorkflowRunner adds what only it knows: how to publish the wake event,
 * how to read a run, and whether a version's promotion still holds.
 */
import mongoose from 'mongoose';
import logger from '../../../../logging';
import TaskModel from '../../models/Task';
import NotificationModel from '../../models/Notification';
import { loadScheduleOwner } from '../Scheduler/scheduleOwner';
import { resolveWorkflowClient, resolveWorkflowUser } from '../YamlFlow/execution/WorkflowIdentity';
import { WORKFLOW_ADMIN_ROLES } from '../access/policy';
import { MongoStepApprovalStore } from './MongoStepApprovalStore';
import {
  STEP_APPROVAL_TASK_CATEGORY,
  StepApprovalService,
  type IStepApprovalServiceDependencies,
} from './StepApprovalService';
import type { StepApprovalStatus } from './types';

const CONNECTED_STATE = 1;
const isObjectIdText = (value: string): boolean => /^[0-9a-f]{24}$/i.test(value);

const userName = (user: any): string | null => {
  const name = [user?.firstName, user?.lastName].filter((part) => typeof part === 'string' && part.trim()).join(' ').trim();
  return name.length > 0 ? name : null;
};

/** The task status for a request that has ended. */
const TASK_STATUS: Record<StepApprovalStatus, string> = {
  pending: 'pending',
  approved: 'completed',
  rejected: 'completed',
  expired: 'cancelled',
  superseded: 'cancelled',
  closed: 'cancelled',
};

export const defaultStepApprovalDependencies = (): Omit<IStepApprovalServiceDependencies, 'publish' | 'loadInstance' | 'promotionHolds'> => ({
  store: new MongoStepApprovalStore(),
  loadPrincipal: async (userId, clientKey) => {
    try {
      const owner = await loadScheduleOwner({ ownerId: userId, clientId: null, clientKey });
      return owner.principal;
    } catch {
      return null;
    }
  },
  describeUser: async (userId) => {
    const user: any = await resolveWorkflowUser({ userId });
    return { email: user?.email ? String(user.email) : null, name: userName(user) };
  },
  resolveClientId: async (clientKey) => {
    const client: any = await resolveWorkflowClient(clientKey);
    return client?._id ? String(client._id) : null;
  },
  listClientAdministrators: async (_clientKey, clientId) => {
    if (!clientId || !isObjectIdText(clientId) || mongoose.connection?.readyState !== CONNECTED_STATE) return [];
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const User = require('../../models/User').default;
    const users = await User.find({
      deleted: { $ne: true },
      memberships: {
        $elemMatch: {
          clientId: new mongoose.Types.ObjectId(clientId),
          roles: { $in: [...WORKFLOW_ADMIN_ROLES] },
          enabled: { $ne: false },
          organizationId: null,
          businessUnitId: null,
        },
      },
    }).select('_id').limit(100).lean().exec();
    return (users || []).map((user: any) => String(user._id));
  },
  createTask: async (task) => {
    const created = await TaskModel.create({
      title: task.title,
      description: task.description,
      category: STEP_APPROVAL_TASK_CATEGORY,
      workflowStatus: 'awaiting_approval',
      status: 'pending',
      workflowId: task.workflowId,
      // No run id and no step id: the task names the request only, as the
      // request shows the approver nothing of the run, and no step re-finds it.
      componentProps: { stepApprovalRequestId: task.requestId },
      dueDate: task.dueDate,
      user: task.userId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return String(created._id);
  },
  closeTask: async (taskId, outcome, at) => {
    if (!isObjectIdText(taskId)) return;
    await TaskModel.updateOne(
      { _id: new mongoose.Types.ObjectId(taskId), category: STEP_APPROVAL_TASK_CATEGORY },
      { $set: { status: TASK_STATUS[outcome] || 'cancelled', workflowStatus: outcome, completionDate: at, updatedAt: at } },
    ).exec();
  },
  notify: async (userId, notice, at) => {
    await NotificationModel.create({
      user: userId,
      title: notice.title,
      text: notice.text,
      link: notice.link,
      createdAt: at,
      read: false,
      details: notice.details,
    });
  },
  logger: {
    info: (message: string, meta?: unknown) => logger.info(message, meta),
    warn: (message: string, meta?: unknown) => logger.warn(message, meta),
    error: (message: string, meta?: unknown) => logger.error(message, meta),
  },
});

/** The service with the server's defaults, and the runner's three dependencies. */
export function createStepApprovalService(
  dependencies: Pick<IStepApprovalServiceDependencies, 'publish' | 'loadInstance' | 'promotionHolds'> & Partial<IStepApprovalServiceDependencies>,
): StepApprovalService {
  return new StepApprovalService({ ...defaultStepApprovalDependencies(), ...dependencies });
}

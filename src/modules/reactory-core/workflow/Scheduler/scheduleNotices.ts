/**
 * What happens after the scheduler disables a schedule on the system's behalf
 * (a firing check refused it with `disable: true`):
 *
 * - the owner gets an in-app notification: a document in the platform's
 *   notification collection (`core.Notification`, `reactory_notifications`),
 *   with the schedule's name, the reason, and nothing from its properties;
 * - an audit event `workflow_schedule.system_disable` is recorded.
 *
 * Neither may stop the disable: each failure is logged and swallowed. A
 * schedule without an owner (a platform schedule kept in the database) gets
 * the audit event only.
 */
import logger from '../../../../logging';
import NotificationModel from '../../models/Notification';

/** Audit vocabulary for schedules, shared with the workflow service. */
export const SCHEDULE_AUDIT_RESOURCE = 'workflow_schedule';
export const SCHEDULE_AUDIT_SOURCE = 'core.ReactoryWorkflowService';
export const SCHEDULE_AUDIT_ACTIONS = Object.freeze({
  create: 'workflow_schedule.create',
  update: 'workflow_schedule.update',
  delete: 'workflow_schedule.delete',
  systemDisable: 'workflow_schedule.system_disable',
});

export interface IScheduleDisabledEvent {
  scheduleId: string;
  scheduleName: string;
  ownerId: string | null;
  clientId: string | null;
  clientKey: string | null;
  workflowId: string;
  reason: string;
  at: Date;
}

export type ScheduleDisabledHandler = (event: IScheduleDisabledEvent) => Promise<void>;

export interface IScheduleNoticeDependencies {
  /** Writes the owner's notification. Defaults to a `Notification` document. */
  notifyOwner?: (ownerId: string, notice: { title: string; text: string; link: string; details: Record<string, unknown> }, at: Date) => Promise<void>;
  /** Writes an audit event. Defaults to nothing when no audit service is given. */
  audit?: { logAuditEvent?: (params: Record<string, any>) => Promise<unknown> } | null;
}

/** Where the notification points: the workflow registry, where schedules are listed. */
export const MY_SCHEDULES_LINK = '/workflows/registry';

const writeNotification: NonNullable<IScheduleNoticeDependencies['notifyOwner']> = async (ownerId, notice, at) => {
  await NotificationModel.create({
    user: ownerId,
    title: notice.title,
    text: notice.text,
    link: notice.link,
    createdAt: at,
    read: false,
    details: notice.details,
  });
};

/** The handler the scheduler calls after it disabled a schedule. */
export function createScheduleDisabledHandler(dependencies: IScheduleNoticeDependencies = {}): ScheduleDisabledHandler {
  const notifyOwner = dependencies.notifyOwner || writeNotification;
  return async (event) => {
    if (event.ownerId) {
      try {
        await notifyOwner(
          event.ownerId,
          {
            title: `Schedule "${event.scheduleName}" was disabled`,
            text: `Your schedule "${event.scheduleName}" for ${event.workflowId} was disabled and did not run: ${event.reason}`,
            link: MY_SCHEDULES_LINK,
            details: {
              kind: 'workflow_schedule.disabled',
              scheduleId: event.scheduleId,
              workflowId: event.workflowId,
              reason: event.reason,
            },
          },
          event.at,
        );
      } catch (error) {
        logger.error(`Schedule ${event.scheduleId}: the owner could not be notified that it was disabled`, error);
      }
    }

    const audit = dependencies.audit;
    if (audit && typeof audit.logAuditEvent === 'function') {
      try {
        await audit.logAuditEvent({
          action: SCHEDULE_AUDIT_ACTIONS.systemDisable,
          source: SCHEDULE_AUDIT_SOURCE,
          actorType: 'system',
          eventType: 'update',
          resourceType: SCHEDULE_AUDIT_RESOURCE,
          resourceId: event.scheduleId,
          ...(event.ownerId ? { user: event.ownerId } : {}),
          ...(event.clientId ? { organizationId: event.clientId } : {}),
          // The scheduler has no client of its own; the row belongs to the schedule's.
          ...(event.clientKey ? { clientKey: event.clientKey } : {}),
          success: true,
          metadata: {
            reason: event.reason,
            workflowId: event.workflowId,
            clientKey: event.clientKey,
            ownerId: event.ownerId,
          },
        });
      } catch (error) {
        logger.error(`Schedule ${event.scheduleId}: the system disable could not be audited`, error);
      }
    }
  };
}

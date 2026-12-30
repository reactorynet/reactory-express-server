import amq from '../../../amq';

/**
 * Live activity: workflow runs starting and finishing, and support tickets
 * changing, announced on the in-process message bus (AMQ) and streamed to
 * signed-in clients by `GET /activity/stream` (see routes/activity).
 *
 * Events carry ids and states only, never ticket content: a client that
 * wants more reads it through GraphQL, under the usual access rules.
 */

/** AMQ event ids: runs on the workflow channel, tickets on the data channel. */
export const ACTIVITY_EVENTS = {
  runStarted: 'activity.run.started',
  runFinished: 'activity.run.finished',
  ticketChanged: 'activity.ticket.changed',
} as const;

/** Roles that may see every ticket (the same as ReactorySupportTickets). */
export const ACTIVITY_STAFF_ROLES = ['ADMIN', 'SUPPORT_ADMIN', 'SUPPORT'];

export type ActivityEvent =
  | { type: 'run.started'; instanceId: string; workflowId: string; at: string }
  | { type: 'run.finished'; instanceId: string; workflowId: string; status: 'complete' | 'failed'; at: string }
  | {
      type: 'ticket.changed';
      ticketId?: string;
      change: 'created' | 'updated';
      at: string;
      /** For visibility checks only; removed before an event leaves the server. */
      createdBy?: string;
      assignedTo?: string;
    };

const now = (): string => new Date().toISOString();
const idOf = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  const id = typeof value === 'object' && '_id' in (value as object) ? (value as { _id: unknown })._id : value;
  const text = String(id);
  return text && text !== '[object Object]' ? text : undefined;
};

/** Announcements never throw: activity is a side channel and must not break the work it reports. */
const safely = (publish: () => void): void => {
  try {
    publish();
  } catch {
    /* ignore */
  }
};

export const announceRunStarted = (instanceId: string, workflowId: string): void =>
  safely(() => amq.raiseWorkFlowEvent(ACTIVITY_EVENTS.runStarted, { type: 'run.started', instanceId, workflowId, at: now() }));

export const announceRunFinished = (instanceId: string, workflowId: string, status: 'complete' | 'failed'): void =>
  safely(() => amq.raiseWorkFlowEvent(ACTIVITY_EVENTS.runFinished, { type: 'run.finished', instanceId, workflowId, status, at: now() }));

export const announceTicketChanged = (
  change: 'created' | 'updated',
  ticket: { _id?: unknown; createdBy?: unknown; assignedTo?: unknown } | null | undefined,
): void =>
  safely(() =>
    amq.raiseDataEvent(ACTIVITY_EVENTS.ticketChanged, {
      type: 'ticket.changed',
      change,
      at: now(),
      ...(idOf(ticket?._id) ? { ticketId: idOf(ticket?._id) } : {}),
      ...(idOf(ticket?.createdBy) ? { createdBy: idOf(ticket?.createdBy) } : {}),
      ...(idOf(ticket?.assignedTo) ? { assignedTo: idOf(ticket?.assignedTo) } : {}),
    }),
  );

export interface ActivityViewer {
  id: string;
  roles: string[];
}

/**
 * The event as `viewer` may see it, or null. Runs are visible to every
 * signed-in user (as `workflowExecutionHistory` is). Ticket changes reach
 * support staff, and otherwise only the user who logged the ticket or is
 * assigned to it; who that is never leaves the server.
 */
export const visibleTo = (event: ActivityEvent, viewer: ActivityViewer): ActivityEvent | null => {
  if (event.type !== 'ticket.changed') return event;
  const staff = viewer.roles.some((role) => ACTIVITY_STAFF_ROLES.includes(String(role).toUpperCase()));
  const own = event.createdBy === viewer.id || event.assignedTo === viewer.id;
  if (!staff && !own) return null;
  const { createdBy: _createdBy, assignedTo: _assignedTo, ...visible } = event;
  return visible;
};

/** Listen for every activity event; returns a function that stops listening. */
export const subscribeActivity = (listener: (event: ActivityEvent) => void): (() => void) => {
  const forward = (data: unknown) => {
    if (data && typeof data === 'object' && 'type' in (data as object)) listener(data as ActivityEvent);
  };
  const subscriptions = [
    amq.onWorkflowEvent(ACTIVITY_EVENTS.runStarted, forward),
    amq.onWorkflowEvent(ACTIVITY_EVENTS.runFinished, forward),
    amq.onDataEvent(ACTIVITY_EVENTS.ticketChanged, forward),
  ];
  return () => subscriptions.forEach((subscription) => subscription?.unsubscribe?.());
};

/** One server-sent event frame. */
export const sseFrame = (event: ActivityEvent | { type: string; [key: string]: unknown }): string =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

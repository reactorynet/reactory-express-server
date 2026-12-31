import amq from '../../../amq';

/**
 * Live activity: workflow runs starting and finishing, and support tickets
 * changing, announced on the in-process message bus (AMQ) and streamed to
 * signed-in clients by `GET /activity/stream` (see routes/activity).
 *
 * Events carry ids and states only, never ticket content or run data: a
 * client that wants more reads it through GraphQL, under the usual access
 * rules.
 *
 * Who receives what is decided per viewer, on the server:
 *
 * - A run event reaches a viewer only if that viewer could read the run
 *   through the workflow service: the user who started it, workflow
 *   administrators and operators of the client it belongs to, and holders of
 *   a platform role (the run rule of `services/Workflow/runAccess.ts`, decided
 *   by `core.WorkflowAccessService`). The client is a hard boundary. A run
 *   event carries who started the run and its client for that check only; an
 *   event without a client, or one the check cannot decide, is not sent.
 * - A ticket change reaches support staff, and otherwise only the user who
 *   logged the ticket or is assigned to it.
 *
 * The fields that exist for a check (`startedBy`, `startedByEmail`, `client`,
 * `createdBy`, `assignedTo`) are removed before an event leaves the server.
 */

/** AMQ event ids: runs on the workflow channel, tickets on the data channel. */
export const ACTIVITY_EVENTS = {
  runStarted: 'activity.run.started',
  runFinished: 'activity.run.finished',
  ticketChanged: 'activity.ticket.changed',
} as const;

/** Roles that may see every ticket (the same as ReactorySupportTickets). */
export const ACTIVITY_STAFF_ROLES = ['ADMIN', 'SUPPORT_ADMIN', 'SUPPORT'];

/**
 * Who started a run and which client it belongs to, as the run's stamped
 * identity names them (see `activity/runFacts.ts`). For visibility checks
 * only; removed before an event leaves the server.
 */
export interface ActivityRunFacts {
  /** The user id of the run's starter (`data.__identity.userId`). */
  startedBy?: string;
  /** The starter's email, for runs stamped before user ids were. */
  startedByEmail?: string;
  /** The key of the client the run belongs to. */
  client?: string;
}

/** The run a run event reports, as a viewer's run check receives it. */
export type ActivityRunCheck = { instanceId: string } & ActivityRunFacts;

export type ActivityEvent =
  | ({ type: 'run.started'; instanceId: string; workflowId: string; at: string } & ActivityRunFacts)
  | ({ type: 'run.finished'; instanceId: string; workflowId: string; status: 'complete' | 'failed'; at: string } & ActivityRunFacts)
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

/** The run facts that are set, and nothing else. */
const factsOf = (run: ActivityRunFacts | null | undefined): ActivityRunFacts => ({
  ...(run?.startedBy ? { startedBy: run.startedBy } : {}),
  ...(run?.startedByEmail ? { startedByEmail: run.startedByEmail } : {}),
  ...(run?.client ? { client: run.client } : {}),
});

/**
 * Announces that a run started. `run` names its starter and client; without a
 * client the event reaches no one.
 */
export const announceRunStarted = (instanceId: string, workflowId: string, run?: ActivityRunFacts | null): void =>
  safely(() => amq.raiseWorkFlowEvent(ACTIVITY_EVENTS.runStarted, {
    type: 'run.started', instanceId, workflowId, at: now(), ...factsOf(run),
  }));

/**
 * Announces that a run finished. `run` names its starter and client; without
 * a client the event reaches no one.
 */
export const announceRunFinished = (
  instanceId: string,
  workflowId: string,
  status: 'complete' | 'failed',
  run?: ActivityRunFacts | null,
): void =>
  safely(() => amq.raiseWorkFlowEvent(ACTIVITY_EVENTS.runFinished, {
    type: 'run.finished', instanceId, workflowId, status, at: now(), ...factsOf(run),
  }));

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
  /**
   * Whether this viewer may read the run an event reports, as the workflow
   * service would decide it (see `activity/runReader.ts`). Without it the
   * viewer receives no run events.
   */
  mayReadRun?: (run: ActivityRunCheck) => boolean;
}

/**
 * The event as `viewer` may see it, or null.
 *
 * A run event is shown only when it names the run's client and the viewer's
 * run check allows it; a check that is missing or throws hides it. Ticket
 * changes reach support staff, and otherwise only the user who logged the
 * ticket or is assigned to it. The fields a check reads never leave the
 * server.
 */
export const visibleTo = (event: ActivityEvent, viewer: ActivityViewer): ActivityEvent | null => {
  if (event.type === 'ticket.changed') {
    const staff = viewer.roles.some((role) => ACTIVITY_STAFF_ROLES.includes(String(role).toUpperCase()));
    const own = event.createdBy === viewer.id || event.assignedTo === viewer.id;
    if (!staff && !own) return null;
    const { createdBy: _createdBy, assignedTo: _assignedTo, ...visible } = event;
    return visible;
  }

  if (event.type !== 'run.started' && event.type !== 'run.finished') return null;
  const { startedBy, startedByEmail, client, ...visible } = event;
  if (!client || typeof viewer.mayReadRun !== 'function') return null;
  let allowed = false;
  try {
    allowed = viewer.mayReadRun({ instanceId: event.instanceId, startedBy, startedByEmail, client }) === true;
  } catch {
    return null;
  }
  return allowed ? visible : null;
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

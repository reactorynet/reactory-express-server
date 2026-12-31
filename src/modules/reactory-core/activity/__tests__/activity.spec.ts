import { EventEmitter } from 'events';

jest.mock('@reactory/server-modules/reactory-core/models', () => ({
  User: { findById: jest.fn(async () => null) },
}));

import {
  ACTIVITY_STAFF_ROLES,
  ActivityEvent,
  announceRunFinished,
  announceRunStarted,
  announceTicketChanged,
  sseFrame,
  subscribeActivity,
  visibleTo,
} from '../index';
import { streamActivity } from '../../routes/activity/Activity';

const ticketEvent = (patch: Partial<Extract<ActivityEvent, { type: 'ticket.changed' }>> = {}): ActivityEvent => ({
  type: 'ticket.changed',
  change: 'updated',
  ticketId: 't1',
  createdBy: 'author',
  assignedTo: 'agent',
  at: '2026-12-13T12:00:00.000Z',
  ...patch,
});

describe('visibleTo', () => {
  it('shows a run only to a viewer whose run check allows it, without the check-only fields', () => {
    const run: ActivityEvent = {
      type: 'run.started', instanceId: 'r1', workflowId: 'core.Job@1.0.0', at: 'now',
      startedBy: 'u1', startedByEmail: 'u1@example.test', client: 'client-a',
    };
    const mayReadRun = jest.fn((check: any) => check.startedBy === 'u1');
    expect(visibleTo(run, { id: 'u1', roles: ['USER'], mayReadRun })).toEqual({
      type: 'run.started', instanceId: 'r1', workflowId: 'core.Job@1.0.0', at: 'now',
    });
    expect(mayReadRun).toHaveBeenCalledWith({ instanceId: 'r1', startedBy: 'u1', startedByEmail: 'u1@example.test', client: 'client-a' });
    expect(visibleTo(run, { id: 'someone', roles: ['USER'], mayReadRun: () => false })).toBeNull();
    // Roles alone grant nothing: the run check decides.
    expect(visibleTo(run, { id: 'someone', roles: ['ADMIN', 'USER'] })).toBeNull();
  });

  it('shows ticket changes to support staff, the author and the assignee, without saying who they are', () => {
    for (const role of ACTIVITY_STAFF_ROLES) {
      expect(visibleTo(ticketEvent(), { id: 'staff', roles: [role.toLowerCase()] })).toEqual({
        type: 'ticket.changed',
        change: 'updated',
        ticketId: 't1',
        at: '2026-12-13T12:00:00.000Z',
      });
    }
    expect(visibleTo(ticketEvent(), { id: 'author', roles: ['USER'] })).not.toBeNull();
    expect(visibleTo(ticketEvent(), { id: 'agent', roles: ['USER'] })).not.toBeNull();
    expect(visibleTo(ticketEvent(), { id: 'other', roles: ['USER'] })).toBeNull();
    // A bulk update names no one: only staff hear of it.
    expect(visibleTo(ticketEvent({ createdBy: undefined, assignedTo: undefined }), { id: 'other', roles: ['USER'] })).toBeNull();
  });
});

describe('announcing activity', () => {
  it('delivers runs and ticket changes to subscribers until they stop listening', () => {
    const received: ActivityEvent[] = [];
    const stop = subscribeActivity((event) => received.push(event));

    announceRunStarted('r1', 'core.Job@1.0.0', { startedBy: 'u1', client: 'client-a' });
    announceRunFinished('r1', 'core.Job@1.0.0', 'failed', { startedBy: 'u1', startedByEmail: '', client: 'client-a' });
    announceTicketChanged('created', { _id: { toString: () => 't1' }, createdBy: { _id: 'u1' }, assignedTo: null });
    stop();
    announceRunStarted('r2', 'core.Job@1.0.0');

    expect(received.map((event) => event.type)).toEqual(['run.started', 'run.finished', 'ticket.changed']);
    expect(received[0]).toMatchObject({ instanceId: 'r1', startedBy: 'u1', client: 'client-a' });
    expect(received[1]).toMatchObject({ instanceId: 'r1', workflowId: 'core.Job@1.0.0', status: 'failed', startedBy: 'u1', client: 'client-a' });
    // Facts that are not set are left out.
    expect(received[1]).not.toHaveProperty('startedByEmail');
    expect(received[2]).toMatchObject({ change: 'created', ticketId: 't1', createdBy: 'u1' });
    expect(received[2]).not.toHaveProperty('assignedTo');
  });

  it('formats a server-sent event frame', () => {
    expect(sseFrame({ type: 'hello', at: 'now' })).toBe('event: hello\ndata: {"type":"hello","at":"now"}\n\n');
  });
});

describe('GET /activity/stream', () => {
  const request = (user: unknown, roles: string[] = []) => {
    const req = new EventEmitter() as any;
    req.user = user;
    req.context = { hasRole: (role: string) => roles.includes(role) };
    return req;
  };
  const response = () => {
    const res = new EventEmitter() as any;
    res.headers = {};
    res.written = [] as string[];
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    res.setHeader = (name: string, value: string) => (res.headers[name] = value);
    res.flushHeaders = jest.fn();
    res.write = (chunk: string) => res.written.push(chunk);
    return res;
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('refuses a request without a signed-in user', async () => {
    const res = response();
    await streamActivity(request(undefined), res);
    expect(res.status).toHaveBeenCalledWith(401);
    await streamActivity(request({ _id: 'x', anon: true }), res);
    expect(res.status).toHaveBeenLastCalledWith(401);
  });

  it('streams what the user may see, keeps the connection alive and stops on close', async () => {
    let emit: (event: ActivityEvent) => void = () => {};
    const unsubscribe = jest.fn();
    const subscribe = (listener: (event: ActivityEvent) => void) => {
      emit = listener;
      return unsubscribe;
    };
    const req = request({ _id: 'author' }, ['USER']);
    const res = response();

    const runReader = { refresh: jest.fn(async () => undefined), mayRead: jest.fn(() => true) };
    await streamActivity(req, res, { heartbeatMs: 1000, subscribe, runReader });
    expect(runReader.refresh).toHaveBeenCalledWith({ reload: false });
    expect(res.headers['Content-Type']).toBe('text/event-stream');
    expect(res.written[0]).toBe('retry: 5000\n\n');
    expect(res.written[1]).toMatch(/^event: hello\n/);

    emit({ type: 'run.started', instanceId: 'r1', workflowId: 'core.Job@1.0.0', at: 'now', startedBy: 'author', client: 'client-a' });
    emit(ticketEvent({ createdBy: 'someone-else', assignedTo: undefined }));
    emit(ticketEvent());
    expect(res.written.slice(2).map((frame: string) => frame.split('\n')[0])).toEqual(['event: run.started', 'event: ticket.changed']);
    expect(res.written.join('')).not.toContain('author');

    jest.advanceTimersByTime(1000);
    expect(res.written[res.written.length - 1]).toBe(': keep-alive\n\n');

    req.emit('close');
    res.emit('close');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    const count = res.written.length;
    jest.advanceTimersByTime(5000);
    expect(res.written).toHaveLength(count);
  });
});

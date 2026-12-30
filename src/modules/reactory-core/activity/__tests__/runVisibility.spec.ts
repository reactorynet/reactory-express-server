/**
 * Who receives run events on the live activity stream.
 *
 * A run event reaches a viewer only if that viewer could read the run through
 * the workflow service: its starter, workflow administrators and operators of
 * its client, and platform roles. The stream is driven end to end: the route,
 * the run reader and a real `core.WorkflowAccessService` built on each
 * viewer's request context.
 *
 * Viewers, all in client A unless named otherwise:
 * - Alice and Bob: ordinary users; Carol: one whose runs predate stamped ids;
 * - an administrator and an operator of client A;
 * - an administrator of client B; a platform role holder.
 */
import { EventEmitter } from 'events';

jest.mock('@reactory/server-modules/reactory-core/models', () => ({
  User: { findById: jest.fn(async () => null) },
}));

import { ActivityEvent, ActivityRunFacts, visibleTo } from '../index';
import { ActivityRunReader } from '../runReader';
import { runFactsOf } from '../runFacts';
import { streamActivity } from '../../routes/activity/Activity';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../workflow/access/WorkflowAccessService';

const CLIENT_A = { _id: 'ca0000000000000000000000', key: 'client-a' };
const CLIENT_B = { _id: 'cb0000000000000000000000', key: 'client-b' };

const membership = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});

const ALICE = { _id: 'a00000000000000000000001', email: 'alice@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const BOB = { _id: 'a00000000000000000000002', email: 'bob@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const CAROL = { _id: 'a00000000000000000000003', email: 'carol@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const ADMIN_A = { _id: 'a00000000000000000000004', email: 'admin-a@example.test', memberships: [membership(CLIENT_A, ['USER', 'WORKFLOW_ADMIN'])] };
const OPERATOR_A = { _id: 'a00000000000000000000005', email: 'operator-a@example.test', memberships: [membership(CLIENT_A, ['USER', 'WORKFLOW_OPERATOR'])] };
const ADMIN_B = { _id: 'a00000000000000000000006', email: 'admin-b@example.test', memberships: [membership(CLIENT_B, ['USER', 'ADMIN', 'WORKFLOW_ADMIN'])] };
const SYSADMIN = { _id: 'a00000000000000000000007', email: 'root@example.test', roles: ['SYSADMIN'], memberships: [] as any[] };

const CHECK_ONLY_FIELDS = ['startedBy', 'startedByEmail', 'client'];

const started = (facts: ActivityRunFacts, instanceId = 'run-1'): ActivityEvent => ({
  type: 'run.started', instanceId, workflowId: 'core.Sample@1.0.0', at: 'now', ...facts,
});
const finished = (facts: ActivityRunFacts, instanceId = 'run-1'): ActivityEvent => ({
  type: 'run.finished', instanceId, workflowId: 'core.Sample@1.0.0', status: 'failed', at: 'now', ...facts,
});
const aliceRun: ActivityRunFacts = { startedBy: ALICE._id, startedByEmail: ALICE.email, client: CLIENT_A.key };

const contextFor = (user: any, partner: any = CLIENT_A): any => {
  const context: any = {
    user,
    partner,
    log: jest.fn(),
    warn: jest.fn(),
    hasRole: () => false,
  };
  context.getService = jest.fn((id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
    ? new WorkflowAccessService({ findTeamIds: async () => [], findBusinessUnits: async () => [] }, context)
    : undefined));
  return context;
};

const request = (user: any, partner: any = CLIENT_A) => {
  const req = new EventEmitter() as any;
  req.user = user;
  req.context = contextFor(user, partner);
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

/** Opens a stream for `user` and returns a way to emit events and read the frames written. */
const openStream = async (user: any, partner: any = CLIENT_A, options: Record<string, any> = {}) => {
  let emit: (event: ActivityEvent) => void = () => {};
  const subscribe = (listener: (event: ActivityEvent) => void) => {
    emit = listener;
    return jest.fn();
  };
  const req = request(user, partner);
  const res = response();
  await streamActivity(req, res, { subscribe, ...options });
  const runFrames = () => res.written.filter((frame: string) => frame.startsWith('event: run.'));
  return { req, res, emit: (event: ActivityEvent) => emit(event), runFrames };
};

/** Whether `user` (acting in `partner`) receives `event` on the stream. */
const receives = async (user: any, event: ActivityEvent, partner: any = CLIENT_A): Promise<boolean> => {
  const stream = await openStream(user, partner);
  stream.emit(event);
  stream.req.emit('close');
  return stream.runFrames().length === 1;
};

describe('run events on the activity stream follow the run rule', () => {
  it('reach the user who started the run', async () => {
    expect(await receives(ALICE, started(aliceRun))).toBe(true);
    expect(await receives(ALICE, finished(aliceRun))).toBe(true);
  });

  it('do not reach another user of the same client', async () => {
    expect(await receives(BOB, started(aliceRun))).toBe(false);
    expect(await receives(BOB, finished(aliceRun))).toBe(false);
  });

  it('reach workflow administrators and operators of the run\'s client', async () => {
    expect(await receives(ADMIN_A, started(aliceRun))).toBe(true);
    expect(await receives(OPERATOR_A, finished(aliceRun))).toBe(true);
  });

  it('do not reach an administrator of another client', async () => {
    expect(await receives(ADMIN_B, started(aliceRun), CLIENT_B)).toBe(false);
    // Nor the run's own starter while acting in another client.
    expect(await receives(ALICE, started(aliceRun), CLIENT_B)).toBe(false);
  });

  it('reach a platform role holder', async () => {
    expect(await receives(SYSADMIN, started(aliceRun))).toBe(true);
    expect(await receives(SYSADMIN, started({ ...aliceRun, client: CLIENT_B.key }))).toBe(true);
  });

  it('of a run with no starter reach only administrators, operators and platform roles', async () => {
    const orphan = started({ client: CLIENT_A.key });
    expect(await receives(ALICE, orphan)).toBe(false);
    expect(await receives(ADMIN_A, orphan)).toBe(true);
    expect(await receives(OPERATOR_A, orphan)).toBe(true);
    expect(await receives(SYSADMIN, orphan)).toBe(true);
  });

  it('of a run stamped with an email only reach the user with that email, as the service reads it', async () => {
    const legacy = started({ startedByEmail: CAROL.email, client: CLIENT_A.key });
    expect(await receives(CAROL, legacy)).toBe(true);
    expect(await receives(BOB, legacy)).toBe(false);
  });

  it('that name no client are dropped, for everyone', async () => {
    const clientless = started({ startedBy: ALICE._id, startedByEmail: ALICE.email });
    for (const viewer of [ALICE, ADMIN_A, OPERATOR_A, SYSADMIN]) {
      expect(await receives(viewer, clientless)).toBe(false);
    }
  });

  it('are dropped when the check cannot be made', async () => {
    // The access service is missing from the context: no principal.
    const req = request(ADMIN_A);
    req.context.getService = jest.fn(() => undefined);
    const res = response();
    let emit: (event: ActivityEvent) => void = () => {};
    await streamActivity(req, res, { subscribe: (listener: any) => { emit = listener; return jest.fn(); } });
    emit(started(aliceRun));
    expect(res.written.some((frame: string) => frame.startsWith('event: run.'))).toBe(false);

    // The principal cannot be resolved.
    const failing = request(ADMIN_A);
    failing.context.getService = jest.fn(() => ({ getPrincipal: async () => { throw new Error('lookup failed'); }, decide: jest.fn() }));
    const res2 = response();
    await streamActivity(failing, res2, { subscribe: (listener: any) => { emit = listener; return jest.fn(); } });
    emit(started(aliceRun));
    expect(res2.written.some((frame: string) => frame.startsWith('event: run.'))).toBe(false);

    // The check throws.
    expect(visibleTo(started(aliceRun), { id: ADMIN_A._id, roles: [], mayReadRun: () => { throw new Error('boom'); } })).toBeNull();
    // There is no check at all.
    expect(visibleTo(started(aliceRun), { id: ADMIN_A._id, roles: ['ADMIN'] })).toBeNull();
  });

  it('never carry the check-only fields in the frame written to the response', async () => {
    const stream = await openStream(ADMIN_A);
    stream.emit(started(aliceRun));
    stream.emit(finished(aliceRun));
    const frames = stream.runFrames();
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      const payload = JSON.parse(frame.split('\n')[1].replace(/^data: /, ''));
      for (const field of CHECK_ONLY_FIELDS) expect(payload).not.toHaveProperty(field);
      expect(payload).toMatchObject({ instanceId: 'run-1' });
    }
    const written = stream.res.written.join('');
    expect(written).not.toContain(ALICE._id);
    expect(written).not.toContain(ALICE.email);
    expect(written).not.toContain(CLIENT_A.key);
  });

  it('keep the ticket events, the hello frame and the heartbeat as they were', async () => {
    jest.useFakeTimers();
    try {
      const stream = await openStream(BOB, CLIENT_A, { heartbeatMs: 1000 });
      expect(stream.res.written[1]).toMatch(/^event: hello\n/);
      stream.emit({ type: 'ticket.changed', change: 'created', ticketId: 't1', createdBy: BOB._id, at: 'now' });
      expect(stream.res.written[stream.res.written.length - 1]).toMatch(/^event: ticket.changed\n/);
      jest.advanceTimersByTime(1000);
      expect(stream.res.written[stream.res.written.length - 1]).toBe(': keep-alive\n\n');
      stream.req.emit('close');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('a long-lived stream resolves its viewer again', () => {
  afterEach(() => jest.useRealTimers());

  it('stops sending another user\'s runs once the viewer loses the administrator role', async () => {
    jest.useFakeTimers();
    const demoted = { ...ADMIN_A, memberships: [membership(CLIENT_A, ['USER'])] };
    const loadUser = jest.fn(async () => demoted);
    let reader: ActivityRunReader | null = null;
    const req = request(ADMIN_A);
    reader = new ActivityRunReader(req.context, { loadUser });
    const res = response();
    let emit: (event: ActivityEvent) => void = () => {};
    await streamActivity(req, res, {
      refreshMs: 60_000,
      runReader: reader,
      subscribe: (listener: any) => { emit = listener; return jest.fn(); },
    });

    emit(started(aliceRun, 'before'));
    await jest.advanceTimersByTimeAsync(60_000);
    emit(started(aliceRun, 'after'));
    // Still sees their own runs.
    emit(started({ startedBy: ADMIN_A._id, client: CLIENT_A.key }, 'own'));

    const ids = res.written
      .filter((frame: string) => frame.startsWith('event: run.'))
      .map((frame: string) => JSON.parse(frame.split('\n')[1].replace(/^data: /, '')).instanceId);
    expect(loadUser).toHaveBeenCalledWith(ADMIN_A._id);
    expect(ids).toEqual(['before', 'own']);
    req.emit('close');
  });

  it('sends no run events once the user is deleted or cannot be loaded', async () => {
    for (const loaded of [{ ...ADMIN_A, deleted: true }, null, 'throws']) {
      const req = request(ADMIN_A);
      const reader = new ActivityRunReader(req.context, {
        loadUser: async () => {
          if (loaded === 'throws') throw new Error('database down');
          return loaded;
        },
      });
      await reader.refresh({ reload: false });
      expect(reader.mayRead({ instanceId: 'r', ...aliceRun })).toBe(true);
      await reader.refresh();
      expect(reader.ready).toBe(false);
      expect(reader.mayRead({ instanceId: 'r', ...aliceRun })).toBe(false);
    }
  });

  it('stops refreshing when the stream closes', async () => {
    jest.useFakeTimers();
    const req = request(ALICE);
    const reader = { refresh: jest.fn(async () => undefined), mayRead: jest.fn(() => true) };
    await streamActivity(req, response(), { refreshMs: 1000, runReader: reader, subscribe: () => jest.fn() });
    await jest.advanceTimersByTimeAsync(1000);
    expect(reader.refresh).toHaveBeenCalledTimes(2);
    req.emit('close');
    await jest.advanceTimersByTimeAsync(5000);
    expect(reader.refresh).toHaveBeenCalledTimes(2);
  });

  it('subscribes to nothing when the client goes away while the viewer is resolved', async () => {
    const req = request(ALICE);
    const subscribe = jest.fn(() => jest.fn());
    const reader = {
      refresh: jest.fn(async () => { req.emit('close'); }),
      mayRead: jest.fn(() => true),
    };
    const res = response();
    await streamActivity(req, res, { runReader: reader, subscribe });
    expect(subscribe).not.toHaveBeenCalled();
    expect(res.written).toHaveLength(0);
  });
});

describe('runFactsOf', () => {
  it('reads the starter and client as the workflow service reads them', () => {
    expect(runFactsOf({ data: { __identity: { userId: 'u1', userEmail: 'u1@example.test', partnerKey: 'client-a' } }, tenantId: 'client-a' }))
      .toEqual({ startedBy: 'u1', startedByEmail: 'u1@example.test', client: 'client-a' });
    // The engine tenant names the client when the identity does not.
    expect(runFactsOf({ data: {}, tenantId: 'client-b' })).toEqual({ client: 'client-b' });
    // The engine's default tenant names no client.
    expect(runFactsOf({ data: [1, 2], tenantId: 'default' })).toEqual({});
    expect(runFactsOf(null)).toEqual({});
  });
});

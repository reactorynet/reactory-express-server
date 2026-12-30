const mockUpdateOne = jest.fn();
jest.mock('@reactory/server-modules/reactory-core/models', () => ({
  User: { updateOne: (...args: unknown[]) => mockUpdateOne(...args) },
}));
jest.mock('@reactory/server-core/logging', () => ({ error: jest.fn(), debug: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('@reactory/server-core/amq', () => ({ raiseWorkFlowEvent: jest.fn() }));
jest.mock('../telemetry', () => ({ recordAttempt: jest.fn(), recordFailure: jest.fn(), recordSuccess: jest.fn(), recordTokenGeneration: jest.fn() }));

import {
  DEFAULT_MAX_SESSION_DAYS,
  handleTokenRefresh,
  maxSessionMs,
  persistRenewal,
  renewPayload,
  tokenLifetimeMs,
} from '../refresh';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-13T12:00:00Z');

const payload = (patch: Record<string, unknown> = {}) => ({
  iss: 'id.reactory.net',
  userId: 'u1',
  refresh: 'r1',
  sid: 's1',
  client: 'reactory',
  name: 'Ada Lovelace',
  iat: NOW - 20 * HOUR,
  exp: NOW + 4 * HOUR,
  ...patch,
});

const rules = { now: NOW, lifetimeMs: 24 * HOUR, maxSessionMs: 30 * DAY };

describe('renewPayload', () => {
  it('extends a session-backed token by a full lifetime, keeping its session and first sign-in', () => {
    const outcome = renewPayload(payload(), rules);
    expect(outcome).toEqual({
      ok: true,
      payload: { ...payload(), iat: NOW, exp: NOW + 24 * HOUR, auth_time: NOW - 20 * HOUR },
    });
  });

  it('keeps the first sign-in across renewals and never reaches past the cap', () => {
    const signedIn = NOW - 29.5 * DAY;
    const outcome = renewPayload(payload({ auth_time: signedIn, iat: NOW - HOUR }), rules);
    expect(outcome).toMatchObject({ ok: true, payload: { auth_time: signedIn, exp: signedIn + 30 * DAY } });
    expect(renewPayload(payload({ auth_time: NOW - 30 * DAY }), rules)).toEqual({ ok: false, reason: 'session_too_old' });
  });

  it('refuses the anonymous token, tokens without a session, and tokens without a sign-in time', () => {
    expect(renewPayload(payload({ userId: '-1' }), rules)).toEqual({ ok: false, reason: 'not_renewable' });
    expect(renewPayload(payload({ sid: undefined }), rules)).toEqual({ ok: false, reason: 'not_renewable' });
    expect(renewPayload(payload({ iat: undefined }), rules)).toEqual({ ok: false, reason: 'not_renewable' });
    expect(renewPayload(null, rules)).toEqual({ ok: false, reason: 'not_renewable' });
  });

  it('reads an ISO sign-in time', () => {
    const outcome = renewPayload(payload({ iat: new Date(NOW - HOUR).toISOString() }), rules);
    expect(outcome).toMatchObject({ ok: true, payload: { auth_time: NOW - HOUR } });
  });
});

describe('settings', () => {
  it('reads the token lifetime and session cap from the environment, with safe defaults', () => {
    expect(tokenLifetimeMs({} as NodeJS.ProcessEnv)).toBe(24 * HOUR);
    expect(tokenLifetimeMs({ JWT_EXP_AMOUNT: '2', JWT_EXP_UNIT: 'h' } as NodeJS.ProcessEnv)).toBe(2 * HOUR);
    expect(maxSessionMs({} as NodeJS.ProcessEnv)).toBe(DEFAULT_MAX_SESSION_DAYS * DAY);
    expect(maxSessionMs({ JWT_MAX_SESSION_DAYS: '7' } as NodeJS.ProcessEnv)).toBe(7 * DAY);
    expect(maxSessionMs({ JWT_MAX_SESSION_DAYS: 'nonsense' } as NodeJS.ProcessEnv)).toBe(DEFAULT_MAX_SESSION_DAYS * DAY);
  });
});

describe('POST /auth/refresh', () => {
  const response = () => {
    const res: any = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  };
  const request = (authorization?: string) =>
    ({ headers: authorization ? { authorization } : {}, context: { id: 'ctx' } } as any);

  const deps = (patch: Record<string, unknown> = {}) => ({
    now: () => NOW,
    decode: jest.fn(() => payload()),
    sign: jest.fn((p: Record<string, unknown>) => `signed:${p.exp}`),
    persist: jest.fn(async () => true),
    invalidate: jest.fn(async () => {}),
    env: {} as NodeJS.ProcessEnv,
    ...patch,
  });

  it('re-signs the session and answers with the renewed token', async () => {
    const res = response();
    const d = deps();
    await handleTokenRefresh(request('Bearer old.token.here'), res, d);

    expect(d.decode).toHaveBeenCalledWith('old.token.here');
    expect(d.persist).toHaveBeenCalledWith('u1', 's1', expect.objectContaining({ sid: 's1', refresh: 'r1', exp: NOW + 24 * HOUR }));
    expect(d.invalidate).toHaveBeenCalledWith('u1', { id: 'ctx' });
    expect(res.json).toHaveBeenCalledWith({ token: `signed:${NOW + 24 * HOUR}`, exp: NOW + 24 * HOUR });
    expect(res.status).not.toHaveBeenCalled();
  });

  it('says why a token cannot be renewed', async () => {
    const missing = response();
    await handleTokenRefresh(request(), missing, deps());
    expect(missing.status).toHaveBeenCalledWith(401);
    expect(missing.json).toHaveBeenCalledWith({ error: 'not_renewable' });

    const old = response();
    await handleTokenRefresh(request('Bearer t'), old, deps({ decode: () => payload({ auth_time: NOW - 31 * DAY }) }));
    expect(old.json).toHaveBeenCalledWith({ error: 'session_too_old' });

    const revoked = response();
    const d = deps({ persist: jest.fn(async () => false) });
    await handleTokenRefresh(request('Bearer t'), revoked, d);
    expect(revoked.status).toHaveBeenCalledWith(401);
    expect(revoked.json).toHaveBeenCalledWith({ error: 'session_revoked' });
    expect(d.invalidate).not.toHaveBeenCalled();
  });

  it('answers 500 when the session cannot be written', async () => {
    const res = response();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    await handleTokenRefresh(request('Bearer t'), res, deps({ persist: jest.fn(async () => { throw new Error('db down'); }) }));
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'renewal_failed' });
    error.mockRestore();
  });
});

describe('persistRenewal', () => {
  it('re-signs the stored session in one conditional update', async () => {
    mockUpdateOne.mockReturnValueOnce({ exec: async () => ({ matchedCount: 1 }) });
    const renewed = payload({ exp: NOW + DAY });
    await expect(persistRenewal('u1', 's1', renewed)).resolves.toBe(true);
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { _id: 'u1', 'sessionInfo.id': 's1' },
      { $set: { 'sessionInfo.$.jwtPayload': renewed, 'sessionInfo.$.jwtPayloadJson': JSON.stringify(renewed) } }
    );
  });

  it('reports a session that is gone', async () => {
    mockUpdateOne.mockReturnValueOnce({ exec: async () => ({ matchedCount: 0 }) });
    await expect(persistRenewal('u1', 'gone', payload())).resolves.toBe(false);
  });
});

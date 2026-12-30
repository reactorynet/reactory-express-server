import express, { Application } from 'express';
import passport from 'passport';
import jwt from 'jwt-simple';
import moment, { DurationInputArg1, DurationInputArg2 } from 'moment';
import { ExtractJwt } from 'passport-jwt';
import { User } from '@reactory/server-modules/reactory-core/models';
import logger from '@reactory/server-core/logging';
import Helpers, { invalidateUserSessionCache } from './helpers';

/**
 * Token renewal: `POST /auth/refresh`.
 *
 * A Reactory token lives 24 h (`JWT_EXP_AMOUNT`/`JWT_EXP_UNIT`) and nothing
 * renewed it, so a page left open (an embedded app, a dashboard) was signed
 * out mid-use. A client holding a still-valid, session-backed token can now
 * exchange it for one that lives another full lifetime.
 *
 * Renewal extends the caller's own session rather than creating another: the
 * stored payload is re-signed with the new `exp` (same `sid`, same `refresh`),
 * so a later sign-in from the same host reuses it and every holder of the
 * session converges on the renewed token. Older tokens for the session keep
 * working until their own `exp`.
 *
 * A session cannot slide forever: `auth_time` records the first sign-in, and
 * no renewal reaches past `JWT_MAX_SESSION_DAYS` (default 30) after it.
 */

export const DEFAULT_MAX_SESSION_DAYS = 30;

export type RenewalFailure = 'not_renewable' | 'session_too_old';

export type RenewalOutcome =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; reason: RenewalFailure };

const toMs = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = moment(value);
    return parsed.isValid() ? parsed.valueOf() : null;
  }
  return null;
};

/** How long a token lives, from the same settings that issue it. */
export const tokenLifetimeMs = (env: NodeJS.ProcessEnv = process.env): number => {
  const amount = (env.JWT_EXP_AMOUNT ?? 24) as DurationInputArg1;
  const unit = (env.JWT_EXP_UNIT ?? 'h') as DurationInputArg2;
  const ms = moment.duration(amount, unit).asMilliseconds();
  return Number.isFinite(ms) && ms > 0 ? ms : 24 * 60 * 60 * 1000;
};

/** The longest a session may be renewed for, after its first sign-in. */
export const maxSessionMs = (env: NodeJS.ProcessEnv = process.env): number => {
  const days = Number(env.JWT_MAX_SESSION_DAYS ?? DEFAULT_MAX_SESSION_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_MAX_SESSION_DAYS) * 24 * 60 * 60 * 1000;
};

/**
 * The renewed payload for a token, or why it cannot be renewed. Only a
 * signed-in user's session-backed token (`sid`) renews; the anonymous token
 * and older tokens without a session do not.
 */
export const renewPayload = (
  payload: Record<string, unknown> | null | undefined,
  { now, lifetimeMs, maxSessionMs: maxMs }: { now: number; lifetimeMs: number; maxSessionMs: number },
): RenewalOutcome => {
  if (!payload || typeof payload.sid !== 'string' || !payload.userId || payload.userId === '-1') {
    return { ok: false, reason: 'not_renewable' };
  }
  const authTime = toMs(payload.auth_time) ?? toMs(payload.iat);
  if (authTime === null) return { ok: false, reason: 'not_renewable' };
  const deadline = authTime + maxMs;
  if (now >= deadline) return { ok: false, reason: 'session_too_old' };
  return {
    ok: true,
    payload: { ...payload, iat: now, exp: Math.min(now + lifetimeMs, deadline), auth_time: authTime },
  };
};

/**
 * Re-sign the session in place. Atomic, and conditional on the session still
 * existing: a revoked or evicted session is not brought back.
 */
export const persistRenewal = async (userId: string, sid: string, payload: Record<string, unknown>): Promise<boolean> => {
  const result = await (User as any)
    .updateOne(
      { _id: userId, 'sessionInfo.id': sid },
      { $set: { 'sessionInfo.$.jwtPayload': payload, 'sessionInfo.$.jwtPayloadJson': JSON.stringify(payload) } },
    )
    .exec();
  return (result?.matchedCount ?? result?.n ?? 0) > 0;
};

export interface RefreshDependencies {
  now?: () => number;
  persist?: typeof persistRenewal;
  invalidate?: typeof invalidateUserSessionCache;
  decode?: (token: string) => Record<string, unknown>;
  sign?: (payload: Record<string, unknown>) => string;
  env?: NodeJS.ProcessEnv;
}

const bearer = ExtractJwt.fromAuthHeaderAsBearerToken();

export const handleTokenRefresh = async (
  req: Reactory.Server.ReactoryExpressRequest,
  res: express.Response,
  {
    now = () => Date.now(),
    persist = persistRenewal,
    invalidate = invalidateUserSessionCache,
    decode = (token) => jwt.decode(token, process.env.SECRET_SAUCE as string),
    sign = (payload) => Helpers.jwtMake(payload),
    env = process.env,
  }: RefreshDependencies = {},
): Promise<void> => {
  try {
    // passport-jwt types its own copy of express' Request.
    const token = bearer(req as unknown as Parameters<typeof bearer>[0]);
    if (!token) {
      res.status(401).json({ error: 'not_renewable' });
      return;
    }
    const outcome = renewPayload(decode(token), { now: now(), lifetimeMs: tokenLifetimeMs(env), maxSessionMs: maxSessionMs(env) });
    if (outcome.ok === false) {
      res.status(401).json({ error: outcome.reason });
      return;
    }
    const userId = String(outcome.payload.userId);
    if (!(await persist(userId, String(outcome.payload.sid), outcome.payload))) {
      res.status(401).json({ error: 'session_revoked' });
      return;
    }
    await invalidate(userId, req.context);
    res.json({ token: sign(outcome.payload), exp: outcome.payload.exp });
  } catch (error) {
    logger.error('Token renewal failed', error);
    res.status(500).json({ error: 'renewal_failed' });
  }
};

export const useTokenRefreshRoute = (app: Application): void => {
  if (typeof app.post !== 'function') return;
  app.post('/auth/refresh', passport.authenticate('jwt', { session: false }), (req, res) =>
    handleTokenRefresh(req as unknown as Reactory.Server.ReactoryExpressRequest, res),
  );
};

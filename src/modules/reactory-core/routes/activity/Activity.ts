import express from 'express';
import passport from 'passport';
import { sseFrame, subscribeActivity, visibleTo, ActivityViewer } from '../../activity';

/**
 * `GET /activity/stream`: live activity as server-sent events, for a
 * signed-in user (JWT in the Authorization header).
 *
 * Frames: `hello` once, then `run.started`, `run.finished` and
 * `ticket.changed` as they happen (see ../../activity), and a comment line
 * every 25 s so proxies keep the connection open.
 */
export const HEARTBEAT_MS = 25_000;

const router: express.IRouter = express.Router({ caseSensitive: true, mergeParams: false, strict: false });

export const streamActivity = (
  req: Reactory.Server.ReactoryExpressRequest,
  res: express.Response,
  { heartbeatMs = HEARTBEAT_MS, subscribe = subscribeActivity } = {},
): void => {
  const user = (req as any).user ?? req.context?.user;
  if (!user || user.anon === true) {
    res.status(401).json({ error: 'UNAUTHENTICATED' });
    return;
  }
  const viewer: ActivityViewer = {
    id: String(user._id ?? user.id),
    roles: typeof req.context?.hasRole === 'function'
      ? ['ADMIN', 'SUPPORT_ADMIN', 'SUPPORT', 'USER'].filter((role) => req.context.hasRole(role) === true)
      : [],
  };

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write('retry: 5000\n\n');
  res.write(sseFrame({ type: 'hello', at: new Date().toISOString() }));

  const unsubscribe = subscribe((event) => {
    const visible = visibleTo(event, viewer);
    if (visible) res.write(sseFrame(visible));
  });
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), heartbeatMs);
  heartbeat.unref?.();

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on('close', close);
  res.on?.('close', close);
};

router.get('/stream', passport.authenticate('jwt', { session: false }), (req, res) =>
  streamActivity(req as Reactory.Server.ReactoryExpressRequest, res),
);

export default router;

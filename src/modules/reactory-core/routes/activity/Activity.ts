import express from 'express';
import passport from 'passport';
import logger from '@reactory/server-core/logging';
import { sseFrame, subscribeActivity, visibleTo, ActivityViewer } from '../../activity';
import { ACTIVITY_PRINCIPAL_REFRESH_MS, ActivityRunReader } from '../../activity/runReader';

/**
 * `GET /activity/stream`: live activity as server-sent events, for a
 * signed-in user (JWT in the Authorization header).
 *
 * Frames: `hello` once, then `run.started`, `run.finished` and
 * `ticket.changed` as they happen (see ../../activity), and a comment line
 * every 25 s so proxies keep the connection open.
 *
 * A run event is written only when the viewer could read that run through the
 * workflow service (see ../../activity/runReader.ts). The viewer's principal is
 * resolved before the first frame and again every minute while the stream is
 * open.
 */
export const HEARTBEAT_MS = 25_000;

const router: express.IRouter = express.Router({ caseSensitive: true, mergeParams: false, strict: false });

/** What a run reader must offer the stream. */
export interface IActivityStreamRunReader {
  refresh(options?: { reload?: boolean }): Promise<void>;
  mayRead: NonNullable<ActivityViewer['mayReadRun']>;
}

export interface IStreamActivityOptions {
  heartbeatMs?: number;
  /** How often the viewer's principal is resolved again. */
  refreshMs?: number;
  subscribe?: typeof subscribeActivity;
  /** Replaces the reader built on the request's context. */
  runReader?: IActivityStreamRunReader;
}

export const streamActivity = async (
  req: Reactory.Server.ReactoryExpressRequest,
  res: express.Response,
  {
    heartbeatMs = HEARTBEAT_MS,
    refreshMs = ACTIVITY_PRINCIPAL_REFRESH_MS,
    subscribe = subscribeActivity,
    runReader,
  }: IStreamActivityOptions = {},
): Promise<void> => {
  const user = (req as any).user ?? req.context?.user;
  if (!user || user.anon === true) {
    res.status(401).json({ error: 'UNAUTHENTICATED' });
    return;
  }

  // The access service reads the user and the client from the context, as it
  // does for the workflow service's own reads.
  if (req.context) {
    req.context.user = user;
    if (!req.context.partner && (req as any).partner) req.context.partner = (req as any).partner;
  }

  let closed = false;
  let stop: () => void = () => {};
  const close = () => {
    if (closed) return;
    closed = true;
    stop();
  };
  req.on('close', close);
  res.on?.('close', close);

  const reader: IActivityStreamRunReader = runReader ?? new ActivityRunReader(req.context);
  // The user was loaded for this request; there is no need to load it again.
  await reader.refresh({ reload: false });
  if (closed) return;

  const viewer: ActivityViewer = {
    id: String(user._id ?? user.id),
    roles: typeof req.context?.hasRole === 'function'
      ? ['ADMIN', 'SUPPORT_ADMIN', 'SUPPORT', 'USER'].filter((role) => req.context.hasRole(role) === true)
      : [],
    mayReadRun: reader.mayRead,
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
  const refresher = setInterval(() => {
    void reader.refresh().catch(() => undefined);
  }, refreshMs);
  refresher.unref?.();

  stop = () => {
    clearInterval(heartbeat);
    clearInterval(refresher);
    unsubscribe();
  };
};

router.get('/stream', passport.authenticate('jwt', { session: false }), (req, res) => {
  streamActivity(req as Reactory.Server.ReactoryExpressRequest, res).catch((error) => {
    logger.warn('Activity stream failed', { error: (error as Error)?.message });
    if (!res.headersSent) res.status(500).json({ error: 'ACTIVITY_STREAM_FAILED' });
    else res.end();
  });
});

export default router;

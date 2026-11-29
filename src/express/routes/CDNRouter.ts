import express from 'express';
import passport from 'passport';
import bodyParser from 'body-parser';
import os from 'os';
import path from 'path';
import rateLimit from 'express-rate-limit';

import {
  denyArchivedStatic,
  isArchivedWorkflowLogPath,
  serveArchivedWorkflowLog,
} from './serveArchivedWorkflowLog';

const router: express.IRouter = express.Router({
  caseSensitive: true,
  mergeParams: false,
  strict: false
});

/**
 * Rate limit for archived workflow log downloads.
 *
 * These are the only CDN requests that touch the filesystem on the server's
 * behalf (they are read, gunzipped and sent), so they are the only ones that need
 * a ceiling: a client iterating instance ids would otherwise turn a cheap GET into
 * sustained disk + CPU work.
 *
 * `skip` is deliberate — every other CDN path (themes, fonts, i18n, plugins) must
 * not be throttled by a limit introduced for logs.
 */
const archivedLogLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: express.Request) => !isArchivedWorkflowLogPath(req.path),
  message: 'Too many archived log requests; retry shortly.',
});

// [DESKTOP OVERRIDE]: Serve local home folder files if requested via CDN
router.use('/profiles/:userId/home', (req, res, next) => {
  if (process.env.IS_DESKTOP_INSTALL === "true") {
    const desktopRoot = process.env.REACTOR_DESKTOP_ROOT ? path.join(os.homedir(), process.env.REACTOR_DESKTOP_ROOT) : os.homedir();
    const rootFolder = process.env.REACTOR_HOME_PATH || desktopRoot;
    
    // req.path will be the remainder of the URL after '/profiles/:userId/home'
    // e.g. if original URL is '/cdn/profiles/123/home/Desktop/file.txt', req.path is '/Desktop/file.txt'
    express.static(rootFolder)(req, res, next);
  } else {
    next();
  }
});

router.use('/',
  passport.authenticate(['jwt', 'anonymous'], { session: false }),
  bodyParser.urlencoded({ extended: true }),
  // Archived workflow logs are stored gzipped; decode them so the log viewer's
  // `fetch(url).then(r => r.text())` receives text rather than mojibake. Requires a
  // real authenticated user (the anonymous strategy always succeeds, so "past
  // passport" proves nothing). Scoped to /workflows/archive/**/*.log.gz.
  archivedLogLimiter,
  serveArchivedWorkflowLog,
  // SECURITY (B1): the archive holds complete instance payloads and sits inside
  // APP_DATA_ROOT, so `express.static` below would publish it. This runs first and
  // 404s the entire subtree: no archived file is ever served as a static asset,
  // and the NDJSON/manifest artefacts have no web route at all.
  denyArchivedStatic,
  express.static(process.env.APP_DATA_ROOT));

export default router;

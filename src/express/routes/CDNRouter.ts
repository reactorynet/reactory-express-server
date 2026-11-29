import express from 'express';
import passport from 'passport';
import bodyParser from 'body-parser';
import os from 'os';
import path from 'path';
import rateLimit from 'express-rate-limit';

import {
  denyArchivedStatic,
  isArchivedLogRequest,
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
 * These are the only CDN requests that read, gunzip and send a file on the
 * server's behalf, so they are the only ones that need a ceiling: a client
 * iterating instance ids would otherwise turn a cheap GET into sustained disk +
 * CPU work.
 *
 * The predicate uses the SAME resolved-path decision as the handler, so an
 * encoded spelling cannot dodge the limiter either. Every other CDN path
 * (themes, fonts, i18n, plugins) is skipped and therefore unaffected.
 */
const archivedLogLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: express.Request) => !isArchivedLogRequest(req.path),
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
  // SECURITY (B1): the archive holds complete instance payloads and sits inside
  // APP_DATA_ROOT, so `express.static` below would publish it. This guard decides
  // on the RESOLVED FILESYSTEM PATH (decode -> resolve -> realpath), not on the URL
  // string, so percent-encoded, double-slash, dot-segment and case-variant
  // spellings cannot slip past it. Inside the archive it either serves a log to an
  // authenticated user or refuses; it calls next() for everything else.
  archivedLogLimiter,
  serveArchivedWorkflowLog,
  // Belt and braces, immediately before static: nothing inside the archive may
  // ever be served as a static asset, whatever the guard concluded.
  denyArchivedStatic,
  express.static(process.env.APP_DATA_ROOT));

export default router;

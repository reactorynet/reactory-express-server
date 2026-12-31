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
import {
  denyNonPublicCdnStatic,
  servePrivateCdnAsset,
  servePublicCdnStatic,
} from './cdnAssetGuard';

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

// [DESKTOP OVERRIDE]: Serve local home folder files if requested via CDN.
// NOTE: this desktop-only mount is tracked by its own ticket
// (REACTORY-302016408/20261129/3860720459) — it serves os.homedir() with no
// authentication and no :userId check. It is left untouched here; the hosted
// path is what this router's allow-list replaces.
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
  // `anonymous` ALWAYS succeeds, so being past this line proves nothing about
  // who is calling. Every guard below re-checks the identity itself.
  passport.authenticate(['jwt', 'anonymous'], { session: false }),
  bodyParser.urlencoded({ extended: true }),
  // SECURITY (B1): the archive holds complete instance payloads and sits inside
  // APP_DATA_ROOT, so a blanket `express.static` would publish it. This guard
  // decides on the RESOLVED FILESYSTEM PATH (decode -> resolve -> realpath), not
  // on the URL string, so percent-encoded, double-slash, dot-segment and
  // case-variant spellings cannot slip past it. Inside the archive it either
  // serves a log to an authenticated user or refuses; it calls next() for
  // everything else.
  archivedLogLimiter,
  serveArchivedWorkflowLog,
  // Belt and braces, immediately before the static gate: nothing inside the
  // archive may ever be served as a static asset, whatever the guard concluded.
  denyArchivedStatic,
  // SECURITY (REACTORY-302016408/20261231/4075309483): the CDN no longer serves
  // APP_DATA_ROOT. The old chain ended in `express.static(process.env.APP_DATA_ROOT)`
  // behind passport's always-succeeding `anonymous` strategy, which published
  // every user profile folder, chat log, organisation asset, request log and temp
  // directory to anyone.
  //
  // The chain is now an explicit allow-list, decided on the RESOLVED path:
  //   1. servePrivateCdnAsset   — profile/organisation private subtrees: owner,
  //                               ADMIN, explicit share or a signed asset token.
  //                               Serves the file itself or refuses; never falls
  //                               through to static.
  //   2. denyNonPublicCdnStatic — the allow-list gate: only paths the policy in
  //                               `cdnAssetPolicy.ts` classifies as PUBLIC reach
  //                               `express.static`. Everything else is a 404.
  //   3. servePublicCdnStatic   — `express.static` over the data root, reachable
  //                               only for allow-listed public assets.
  servePrivateCdnAsset,
  denyNonPublicCdnStatic,
  servePublicCdnStatic);

export default router;

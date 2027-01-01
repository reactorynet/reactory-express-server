/**
 * The `/cdn` guard chain that replaced `express.static(APP_DATA_ROOT)`.
 *
 * Three middlewares, mounted in this order by `CDNRouter`:
 *
 *   servePrivateCdnAsset     handles a private profile/organisation asset itself
 *                            (authorise, then send the file, or refuse). It never
 *                            calls next() for a private path, so static cannot
 *                            serve one by accident.
 *   denyNonPublicCdnStatic   the allow-list gate in front of `express.static`: only
 *                            a path the policy classifies as PUBLIC reaches the
 *                            static handler. Everything else is a 404.
 *   servePublicCdnStatic     `express.static` over the data root, reached only for
 *                            allow-listed public assets.
 *
 * Deny-by-default: a file dropped anywhere under APP_DATA_ROOT that is not under
 * an allow-listed prefix is NOT served until someone adds the prefix to
 * `CDN_PUBLIC_PREFIXES` in `cdnAssetPolicy.ts`.
 */

import * as fs from 'fs';
import * as path from 'path';

import express from 'express';

import logger from '@reactory/server-core/logging';

import { resolveCdnAssetDecision } from './cdnAssetPolicy';
import { authorizeCdnAssetRequest } from './cdnAssetAccess';
import { CDN_ASSET_TOKEN_PARAM } from './cdnAssetToken';
import { resolveStaticRoot } from './serveArchivedWorkflowLog';

const privateLogger = logger;

/** One static handler per configured data root (the root does not move). */
const staticHandlers = new Map<string, express.RequestHandler>();

function publicStaticHandler(root: string): express.RequestHandler {
  const cached = staticHandlers.get(root);
  if (cached) return cached;

  const handler = express.static(root, {
    // The policy is the authority on what may be served; these options only
    // remove capabilities the CDN never wanted anyway.
    dotfiles: 'deny',
    index: false,
    redirect: false,
    fallthrough: true,
  });
  staticHandlers.set(root, handler);
  return handler;
}

/**
 * Classify the request once and remember it.
 *
 * Three middlewares in the chain ask the same question, and answering it walks
 * the filesystem (realpath). One decision per request keeps that work flat while
 * still ensuring every middleware acts on the SAME answer.
 */
function decisionFor(req: express.Request) {
  const cached = (req as any).cdnAssetDecision;
  if (cached) return cached;
  const decision = resolveCdnAssetDecision(req.path);
  (req as any).cdnAssetDecision = decision;
  return decision;
}

/** Test hook: forget cached static handlers. */
export function clearCdnStaticHandlerCache(): void {
  staticHandlers.clear();
}

/**
 * Serve (or refuse) a PRIVATE profile/organisation asset.
 *
 * Calls next() only when the request is not a private asset — public assets fall
 * through to the allow-list gate, denied paths fall through to the 404.
 */
export function servePrivateCdnAsset(
  req: express.Request,
  res: express.Response,
  next: (error?: any) => void,
): void {
  const decision = decisionFor(req);

  if (decision.kind === 'bad-path') {
    privateLogger.warn('Refused a malformed CDN asset path', { path: req.path });
    res.status(400).send('Invalid asset path');
    return;
  }

  if (decision.kind !== 'private') {
    next();
    return;
  }

  const token = (req.query?.[CDN_ASSET_TOKEN_PARAM] as string | undefined) ?? undefined;

  authorizeCdnAssetRequest({ decision, user: (req as any).user, token })
    .then((access) => {
      if (!access.allowed) {
        privateLogger.warn('Refused a private CDN asset', {
          path: decision.relativePath,
          reason: access.reason,
          grant: access.grant,
        });
        res.status(access.status ?? 404).send(
          access.status === 401 ? 'Authentication required' : 'Not found',
        );
        return;
      }

      const file = decision.file as string;

      // A directory is not an asset, and sendFile() with index:false would not
      // serve one either — refuse explicitly rather than raise.
      fs.stat(file, (statError, stats) => {
        if (statError || !stats.isFile()) {
          res.status(404).send('Not found');
          return;
        }

        // Private material must never be stored by a shared cache.
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Vary', 'Authorization');
        res.sendFile(file, { dotfiles: 'deny' }, (sendError?: NodeJS.ErrnoException) => {
          if (sendError && sendError.code !== 'ECONNABORTED') {
            privateLogger.warn('Failed to send a private CDN asset', {
              path: decision.relativePath,
              error: sendError.message,
            });
            if (!res.headersSent) res.status(404).send('Not found');
          }
        });
      });
    })
    .catch((error) => next(error));
}

/**
 * The allow-list gate immediately in front of `express.static`.
 *
 * Only a PUBLIC classification reaches the static handler. A private path should
 * already have been handled by `servePrivateCdnAsset`, so reaching this point with
 * one means the chain was re-ordered — refuse it rather than publish it.
 */
export function denyNonPublicCdnStatic(
  req: express.Request,
  res: express.Response,
  next: (error?: any) => void,
): void {
  const decision = decisionFor(req);

  if (decision.kind === 'bad-path') {
    res.status(400).send('Invalid asset path');
    return;
  }

  if (decision.kind === 'public') {
    next();
    return;
  }

  if (decision.kind === 'private') {
    // Belt and braces: a private path must never be published statically, even
    // if the private handler was bypassed.
    privateLogger.warn('Refused a private CDN asset at the static gate', {
      path: decision.relativePath,
    });
  }

  res.status(404).send('Not found');
}

/**
 * `express.static` over the data root — reachable only for allow-listed public
 * assets, because `denyNonPublicCdnStatic` runs first.
 */
export function servePublicCdnStatic(
  req: express.Request,
  res: express.Response,
  next: (error?: any) => void,
): void {
  const root = resolveStaticRoot();
  if (!root) {
    res.status(404).send('Not found');
    return;
  }
  publicStaticHandler(root)(req, res, next);
}

/** Absolute path of a private asset, for a resolver that wants to mint a token. */
export function absoluteAssetPath(relativePath: string): string | undefined {
  const root = resolveStaticRoot();
  if (!root) return undefined;
  return path.join(root, relativePath);
}

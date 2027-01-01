/**
 * The explorer's file links must WORK — the asset token has to verify against
 * the path the browser will actually request.
 *
 * Ticket: REACTORY-302016408/20261231/4075309483
 * Review round 2, finding Q1: `listDirectoryContents` built the token path by
 * joining a segment array while it built the URL with `path.join`, so for the
 * default root path "/" the token was signed for
 * `profiles/{uid}/home///note.md` and the URL said
 * `profiles/{uid}/home/note.md`. `verifyCdnAssetToken` answered `path-mismatch`
 * and the owner got 401 for their own files.
 *
 * This suite asserts the ROUND TRIP, not the shape of either half: an entry's
 * `link`, parsed back, must verify against its own token, and the real
 * CDNRouter must serve it with no credentials.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { ObjectId } from 'mongodb';

import express from 'express';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: {
    debug: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  },
  debug: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));

/** Mirrors production: no credentials -> the anonymous strategy still succeeds. */
jest.mock('passport', () => ({
  __esModule: true,
  default: {
    authenticate: () => (req: any, _res: any, next: any) => {
      req.user = { id: -1, roles: ['ANON'], anon: true, hasRole: () => false };
      next();
    },
  },
}));

const CDN_ROOT = (process.env.CDN_ROOT || 'http://localhost:4000/cdn').replace(/\/+$/, '');

/** Split a CDN link into the path relative to the CDN root and its token. */
function parseLink(link: string): { relativePath: string; token?: string } {
  const withoutRoot = link.startsWith(CDN_ROOT) ? link.slice(CDN_ROOT.length) : link;
  const [pathname, query = ''] = withoutRoot.split('?');
  const params = new URLSearchParams(query);
  return {
    relativePath: decodeURIComponent(pathname.replace(/^\/+/, '')),
    token: params.get('asset_token') ?? undefined,
  };
}

const makeCtx = (roles: string[] = ['USER']): any => ({
  user: { _id: new ObjectId() },
  partner: { _id: new ObjectId(), key: 'reactory' },
  hasRole: jest.fn((role: string) => roles.includes(role)),
  log: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
});

describe('ReactoryFileService — explorer links carry a usable asset token', () => {
  let ctx: any;
  let dataRoot: string;
  let homeRoot: string;
  let legacyHome: string;
  let ReactoryFileService: any;
  let tokenModule: any;
  let policyModule: any;
  let accessModule: any;
  let originalEnv: Record<string, string | undefined>;

  const ENV_KEYS = ['APP_DATA_ROOT', 'REACTORY_DATA', 'CDN_ROOT', 'IS_DESKTOP_INSTALL', 'SECRET_SAUCE', 'CDN_ASSET_TOKEN_SECRET'];

  beforeEach(() => {
    originalEnv = {};
    ENV_KEYS.forEach((key) => { originalEnv[key] = process.env[key]; });
    delete process.env.IS_DESKTOP_INSTALL;
    if (!process.env.SECRET_SAUCE) process.env.SECRET_SAUCE = 'unit-test-secret-sauce-value-32chars!';

    jest.resetModules();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rfs-assetlinks-'));
    // In the shipped configs APP_DATA_ROOT and REACTORY_DATA are the same dir.
    delete process.env.REACTORY_DATA;
    process.env.APP_DATA_ROOT = dataRoot;

    ctx = makeCtx(['USER']);
    homeRoot = path.join(
      dataRoot, 'profiles', ctx.user._id.toString(), 'files', ctx.partner._id.toString(), 'home',
    );
    legacyHome = path.join(dataRoot, 'profiles', ctx.user._id.toString(), 'home');

    // What the explorer lists (the hosted home layout)...
    fs.mkdirSync(path.join(homeRoot, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(homeRoot, 'note.md'), 'ROOT-NOTE');
    fs.writeFileSync(path.join(homeRoot, 'docs', 'note.md'), 'DOCS-NOTE');
    // ...and where the link addresses it (the legacy folder the ticket says is
    // still present for some profiles; `listDirectoryContents` has always
    // emitted `profiles/{uid}/home/...`).
    fs.mkdirSync(path.join(legacyHome, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(legacyHome, 'note.md'), 'ROOT-NOTE');
    fs.writeFileSync(path.join(legacyHome, 'docs', 'note.md'), 'DOCS-NOTE');

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    ReactoryFileService = require('../ReactoryFileService').ReactoryFileService;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    tokenModule = require('@reactory/server-core/express/routes/cdnAssetToken');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    policyModule = require('@reactory/server-core/express/routes/cdnAssetPolicy');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    accessModule = require('@reactory/server-core/express/routes/cdnAssetAccess');
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    });
    const removeDir = (fs as unknown as {
      rmSync: (p: string, opts: { recursive: boolean; force: boolean }) => void;
    }).rmSync;
    removeDir(dataRoot, { recursive: true, force: true });
  });

  const list = (rootPath?: string) => {
    const service = new ReactoryFileService({}, ctx);
    return rootPath === undefined
      ? service.getUserFiles(ctx.user._id)
      : service.getUserFiles(ctx.user._id, rootPath);
  };

  // ── Q1: the round trip ────────────────────────────────────────────────────

  it.each([
    ['the default root path "//"', '/'],
    ['a nested root path', '/docs'],
    ['an empty root path', ''],
  ])('every entry link verifies against itself for %s', (_label, rootPath) => {
    const result = rootPath === '/' ? list() : list(rootPath);
    expect(result.files.length).toBeGreaterThan(0);

    result.files.forEach((file: any) => {
      expect(typeof file.link).toBe('string');
      const { relativePath, token } = parseLink(file.link);

      expect(token).toBeTruthy();
      // The bug: this returned { valid: false, reason: 'path-mismatch' }.
      expect(tokenModule.verifyCdnAssetToken(token, relativePath)).toMatchObject({
        valid: true,
        userId: ctx.user._id.toString(),
      });

      // No stray separators survive in the signed path.
      expect(relativePath).not.toContain('//');
    });
  });

  it('binds each entry token to its own file, not to a sibling', () => {
    // One entry from the root listing, one from the nested folder listing.
    const [rootEntry] = list().files.map((file: any) => parseLink(file.link));
    const [docsEntry] = list('/docs').files.map((file: any) => parseLink(file.link));

    expect(rootEntry.relativePath).not.toBe(docsEntry.relativePath);

    // Each verifies for itself...
    expect(tokenModule.verifyCdnAssetToken(rootEntry.token, rootEntry.relativePath))
      .toMatchObject({ valid: true });
    expect(tokenModule.verifyCdnAssetToken(docsEntry.token, docsEntry.relativePath))
      .toMatchObject({ valid: true });
    // ...and neither opens the other.
    expect(tokenModule.verifyCdnAssetToken(rootEntry.token, docsEntry.relativePath))
      .toMatchObject({ valid: false, reason: 'path-mismatch' });
    expect(tokenModule.verifyCdnAssetToken(docsEntry.token, rootEntry.relativePath))
      .toMatchObject({ valid: false, reason: 'path-mismatch' });
  });

  it('authorises the link path for the owner through the CDN access rules', async () => {
    const [entry] = list().files;
    const { relativePath, token } = parseLink(entry.link);

    const decision = policyModule.resolveCdnAssetDecision(relativePath, { staticRoot: dataRoot });
    expect(decision.kind).toBe('private');
    expect(decision.owner).toEqual({ kind: 'user', id: ctx.user._id.toString() });

    // An `<img src>` arrives with no session at all: the capability is the grant.
    const access = await accessModule.authorizeCdnAssetRequest({
      decision,
      user: { id: -1, roles: ['ANON'], anon: true },
      token,
    });
    expect(access).toMatchObject({ allowed: true, grant: 'token' });
  });

  it('serves the link through the real CDNRouter with no credentials', async () => {
    const [entry] = list().files;
    const { relativePath, token } = parseLink(entry.link);

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const router = require('@reactory/server-core/express/routes/CDNRouter').default;
    const app = express();
    app.use('/cdn', router);

    const server = await new Promise<http.Server>((resolve) => {
      const listening = app.listen(0, () => resolve(listening));
    });

    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            // Exactly the URL the browser will fetch: pathname + asset_token.
            path: `/cdn/${relativePath}?asset_token=${encodeURIComponent(token as string)}`,
            method: 'GET',
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(chunk as Buffer));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });

      expect(response.status).toBe(200);
      expect(response.body).toBe('ROOT-NOTE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('emits no token for an anonymous caller (nothing to grant)', () => {
    const anonymousCtx = makeCtx(['ANON']);
    anonymousCtx.user = { _id: -1 };
    const service = new ReactoryFileService({}, anonymousCtx);
    const result = service.getUserFiles(ctx.user._id, '/');
    result.files.forEach((file: any) => {
      expect(file.link).not.toContain('asset_token');
    });
  });

  // ── normalisation hardening ───────────────────────────────────────────────

  it('normalizeAssetPath collapses interior duplicate slashes', () => {
    expect(tokenModule.normalizeAssetPath('a//b///c')).toBe('a/b/c');
    expect(tokenModule.normalizeAssetPath('/a/b/')).toBe('a/b');
    expect(tokenModule.normalizeAssetPath('a\\b')).toBe('a/b');
    expect(tokenModule.normalizeAssetPath('A/B')).toBe('a/b');
  });

  it('a token signed for a stray-separator spelling still opens the real path', () => {
    const { token } = tokenModule.issueCdnAssetToken('profiles/u1/home///note.md', {
      userId: ctx.user._id.toString(),
    });
    expect(tokenModule.verifyCdnAssetToken(token, 'profiles/u1/home/note.md')).toMatchObject({
      valid: true,
    });
  });
});

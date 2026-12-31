/**
 * Unit tests for the CDN guard middlewares and the private-asset access rules.
 *
 * Ticket: REACTORY-302016408/20261231/4075309483
 *
 * `cdnProfileExposure.test.ts` drives the whole chain over HTTP; these are the
 * white-box counterparts for the paths that suite cannot reach — the
 * defence-in-depth refusals inside `denyNonPublicCdnStatic` (which only fire if
 * the chain is ever re-ordered), the malformed-path answers, and every branch of
 * `authorizeCdnAssetRequest`.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const OWNER = '507f1f77bcf86cd799439011';
const OTHER = '507f1f77bcf86cd799439012';
const ORG = '607f1f77bcf86cd799439099';
const HOME_FILE = `profiles/${OWNER}/files/p1/home/note.md`;

/** A minimal Express response double that records what was sent. */
const makeResponse = (): any => {
  const res: any = {
    statusCode: 200,
    body: undefined,
    headers: {} as Record<string, string>,
    headersSent: false,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    send(body: any) {
      res.body = body;
      res.headersSent = true;
      return res;
    },
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
    },
    removeHeader(name: string) {
      delete res.headers[name.toLowerCase()];
    },
    sendFile(file: string, _options: any, callback?: (error?: any) => void) {
      res.file = file;
      res.body = fs.readFileSync(file, 'utf8');
      res.headersSent = true;
      if (callback) callback();
      return res;
    },
  };
  return res;
};

let dataRoot: string;
let guard: any;
let access: any;
let policy: any;
let token: any;
let setCdnShareLookup: any;

beforeEach(() => {
  jest.resetModules();
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-guard-'));
  fs.mkdirSync(path.join(dataRoot, 'themes'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'themes', 'dark.css'), 'body{}');
  fs.mkdirSync(path.join(dataRoot, 'profiles', OWNER, 'files', 'p1', 'home'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'profiles', OWNER, 'files', 'p1', 'home', 'note.md'), 'NOTE');
  fs.mkdirSync(path.join(dataRoot, 'organization', ORG), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'organization', ORG, 'logo.png'), 'LOGO');

  process.env.APP_DATA_ROOT = dataRoot;
  delete process.env.REACTORY_DATA;

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  guard = require('../routes/cdnAssetGuard');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  access = require('../routes/cdnAssetAccess');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  policy = require('../routes/cdnAssetPolicy');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  token = require('../routes/cdnAssetToken');
  setCdnShareLookup = access.setCdnShareLookup;
  setCdnShareLookup(async () => false);
});

afterEach(() => {
  setCdnShareLookup(null);
  delete process.env.APP_DATA_ROOT;
  const removeDir = (fs as unknown as {
    rmSync: (p: string, opts: { recursive: boolean; force: boolean }) => void;
  }).rmSync;
  removeDir(dataRoot, { recursive: true, force: true });
});

describe('denyNonPublicCdnStatic — the allow-list gate', () => {
  it('lets a PUBLIC path through', () => {
    const next = jest.fn();
    guard.denyNonPublicCdnStatic({ path: '/themes/dark.css' }, makeResponse(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('refuses a PRIVATE path even when the private handler was bypassed', () => {
    const res = makeResponse();
    const next = jest.fn();
    guard.denyNonPublicCdnStatic({ path: `/${HOME_FILE}` }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
  });

  it('refuses a DENIED path', () => {
    const res = makeResponse();
    const next = jest.fn();
    guard.denyNonPublicCdnStatic({ path: '/logging/requests.json.gz' }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
  });

  it('answers 400 for a malformed escape', () => {
    const res = makeResponse();
    const next = jest.fn();
    guard.denyNonPublicCdnStatic({ path: '/profiles/%ZZ/note.md' }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });
});

describe('servePrivateCdnAsset', () => {
  it('falls through for a public asset', () => {
    const next = jest.fn();
    guard.servePrivateCdnAsset({ path: '/themes/dark.css', query: {} }, makeResponse(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('falls through for a denied path (the gate answers it)', () => {
    const next = jest.fn();
    guard.servePrivateCdnAsset({ path: '/tmp/x.tmp', query: {} }, makeResponse(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('answers 400 for a malformed path instead of passing it on', () => {
    const res = makeResponse();
    const next = jest.fn();
    guard.servePrivateCdnAsset({ path: '/profiles/%ZZ/note.md', query: {} }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });

  it('404s a directory the caller owns rather than trying to send it', async () => {
    const res = makeResponse();
    const next = jest.fn();
    guard.servePrivateCdnAsset(
      {
        path: `/profiles/${OWNER}/files/p1/home`,
        query: {},
        user: { _id: OWNER, id: OWNER, roles: ['USER'], anon: false },
      },
      res,
      next,
    );

    // The authorisation is async; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(res.statusCode).toBe(404);
  });

  it('serves a private file to its owner and marks it non-cacheable', async () => {
    const res = makeResponse();
    const next = jest.fn();
    guard.servePrivateCdnAsset(
      {
        path: `/${HOME_FILE}`,
        query: {},
        user: { _id: OWNER, id: OWNER, roles: ['USER'], anon: false },
      },
      res,
      next,
    );

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('NOTE');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses an anonymous caller with 401', async () => {
    const res = makeResponse();
    guard.servePrivateCdnAsset(
      { path: `/${HOME_FILE}`, query: {}, user: { id: -1, roles: ['ANON'], anon: true } },
      res,
      jest.fn(),
    );

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(res.statusCode).toBe(401);
    expect(res.body).toBe('Authentication required');
  });
});

describe('authorizeCdnAssetRequest', () => {
  const decisionFor = (rawPath: string) => policy.resolveCdnAssetDecision(rawPath, { staticRoot: dataRoot });

  it('refuses a decision that is not private', async () => {
    const result = await access.authorizeCdnAssetRequest({
      decision: { kind: 'public', rule: 'test' },
      user: { id: OWNER, roles: ['USER'], anon: false },
    });
    expect(result).toMatchObject({ allowed: false, status: 404, reason: 'not-private' });
  });

  it('401s an anonymous caller without a token', async () => {
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      user: { id: -1, roles: ['ANON'], anon: true },
    });
    expect(result).toMatchObject({ allowed: false, status: 401, reason: 'authentication-required' });
  });

  it('lets the owner in (a user document carries both _id and the id virtual)', async () => {
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      // isAuthenticatedUser requires the `id` virtual (it is what distinguishes a
      // signed-in document from the anonymous guest), and idOf then prefers _id.
      user: { _id: OWNER, id: OWNER, roles: ['USER'], anon: false },
    });
    expect(result).toMatchObject({ allowed: true, grant: 'owner' });
  });

  it('resolves the caller id from a plain stub that only carries id', async () => {
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      user: { id: OWNER, roles: ['USER'], anon: false },
    });
    expect(result).toMatchObject({ allowed: true, grant: 'owner' });
  });

  it('lets an ADMIN in', async () => {
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      user: { id: OTHER, roles: ['USER'], anon: false, hasRole: (role: string) => role === 'ADMIN' },
    });
    expect(result).toMatchObject({ allowed: true, grant: 'admin' });
  });

  it('lets a member of the owning organisation in', async () => {
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/organization/${ORG}/logo.png`),
      user: {
        id: OTHER,
        roles: ['USER'],
        anon: false,
        memberships: [{ organizationId: ORG }],
      },
    });
    expect(result).toMatchObject({ allowed: true, grant: 'organization-member' });
  });

  it('refuses a signed-in caller who is neither owner, admin, member nor shared', async () => {
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      user: { id: OTHER, roles: ['USER'], anon: false },
    });
    expect(result).toMatchObject({ allowed: false, status: 404, reason: 'not-owner' });
  });

  it('grants on an explicit share', async () => {
    setCdnShareLookup(async ({ userId }: { userId: string }) => userId === OTHER);
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      user: { id: OTHER, roles: ['USER'], anon: false },
    });
    expect(result).toMatchObject({ allowed: true, grant: 'share' });
  });

  it('fails closed when the share lookup throws', async () => {
    setCdnShareLookup(async () => {
      throw new Error('database down');
    });
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      user: { id: OTHER, roles: ['USER'], anon: false },
    });
    expect(result).toMatchObject({ allowed: false, status: 404, reason: 'not-owner' });
  });

  it('grants on a valid token for exactly this path, even with no session', async () => {
    const { token: minted } = token.issueCdnAssetToken(HOME_FILE, { userId: OWNER });
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      user: { id: -1, roles: ['ANON'], anon: true },
      token: minted,
    });
    expect(result).toMatchObject({ allowed: true, grant: 'token' });
  });

  it('ignores a token minted for a different path', async () => {
    const { token: minted } = token.issueCdnAssetToken('profiles/other/home/x.md', { userId: OWNER });
    const result = await access.authorizeCdnAssetRequest({
      decision: decisionFor(`/${HOME_FILE}`),
      user: { id: -1, roles: ['ANON'], anon: true },
      token: minted,
    });
    expect(result).toMatchObject({ allowed: false, status: 401 });
  });
});

describe('cdnAssetToken — key handling', () => {
  it('refuses to sign when no key is configured (never a public constant)', () => {
    const originalTokenSecret = process.env.CDN_ASSET_TOKEN_SECRET;
    const originalSauce = process.env.SECRET_SAUCE;
    delete process.env.CDN_ASSET_TOKEN_SECRET;
    delete process.env.SECRET_SAUCE;

    try {
      expect(() => token.issueCdnAssetToken('profiles/u1/home/a.md')).toThrow(/signing key/i);
      // And verification answers "invalid" rather than throwing.
      expect(token.verifyCdnAssetToken('abc.def', 'profiles/u1/home/a.md')).toMatchObject({
        valid: false,
      });
    } finally {
      if (originalTokenSecret !== undefined) process.env.CDN_ASSET_TOKEN_SECRET = originalTokenSecret;
      if (originalSauce !== undefined) process.env.SECRET_SAUCE = originalSauce;
    }
  });
});

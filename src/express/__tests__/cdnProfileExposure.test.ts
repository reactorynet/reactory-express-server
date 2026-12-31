/**
 * P0 regression test — the hosted CDN must not publish APP_DATA_ROOT.
 *
 * Ticket: REACTORY-302016408/20261231/4075309483
 * "Hosted CDN serves all of APP_DATA_ROOT anonymously — user and organization
 *  profile folders are publicly readable"
 *
 * The probe: boot the REAL `CDNRouter` with passport stubbed to the anonymous
 * branch (the strategy used in production always succeeds), lay out a data root
 * the way the server writes it, and GET the private artefacts with no
 * credentials. Before the fix the chain ended in
 *
 *     express.static(process.env.APP_DATA_ROOT)
 *
 * so every one of these returned 200 with the file's contents:
 *
 *   GET /cdn/profiles/<userId>/files/<partnerId>/home/docs/secret.txt   -> 200
 *   GET /cdn/profiles/<userId>/chats/<persona>/<session>/session.log    -> 200
 *   GET /cdn/organization/<orgId>/logo_default.png                      -> 200
 *   GET /cdn/logging/requests.json.gz                                   -> 200
 *
 * The fix replaces the blanket static with a deny-by-default allow-list decided
 * on the RESOLVED path (`cdnAssetPolicy.ts`), serves private profile/organisation
 * subtrees through an authorised route (`cdnAssetGuard.ts` +
 * `cdnAssetAccess.ts`), and keeps the genuinely public assets (themes, fonts,
 * i18n, plugins, ui, wordnet, forms images/icons, content, avatars) working.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import express from 'express';

jest.mock('../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

/**
 * Stand in for `passport.authenticate(['jwt','anonymous'])`.
 *
 * Mirrors the real behaviour that made this a hole: with no credentials the
 * anonymous strategy SUCCEEDS and attaches a guest user, so "being past
 * passport" proves nothing. The extra headers simulate signed-in callers.
 */
jest.mock('passport', () => ({
  __esModule: true,
  default: {
    authenticate: () => (req: any, _res: any, next: any) => {
      const who = req.headers['x-test-user'];
      if (who === 'owner') {
        req.user = { id: '507f1f77bcf86cd799439011', _id: '507f1f77bcf86cd799439011', roles: ['USER'], anon: false };
      } else if (who === 'other') {
        req.user = { id: '507f1f77bcf86cd799439012', _id: '507f1f77bcf86cd799439012', roles: ['USER'], anon: false };
      } else if (who === 'admin') {
        req.user = { id: '507f1f77bcf86cd799439013', _id: '507f1f77bcf86cd799439013', roles: ['ADMIN'], anon: false };
      } else if (who === 'orgmember') {
        req.user = {
          id: '507f1f77bcf86cd799439014',
          _id: '507f1f77bcf86cd799439014',
          roles: ['USER'],
          anon: false,
          memberships: [{ organizationId: '607f1f77bcf86cd799439099' }],
        };
      } else {
        req.user = { id: -1, roles: ['ANON'], anon: true, hasRole: () => false };
      }
      next();
    },
  },
}));

const OWNER = '507f1f77bcf86cd799439011';
const OTHER = '507f1f77bcf86cd799439012';
const PARTNER = '507f1f77bcf86cd799439021';
const ORG = '607f1f77bcf86cd799439099';

/** The private payloads the review found exposed. */
const HOME_FILE = `/profiles/${OWNER}/files/${PARTNER}/home/docs/secret.txt`;
const LEGACY_HOME_FILE = `/profiles/${OWNER}/home/legacy.txt`;
const CHAT_LOG = `/profiles/${OWNER}/chats/ReactorAIPersona/5f0000000000000000000001/session.log`;
const USER_PERSONA_FILE = `/profiles/${OWNER}/personas/mine/notes.md`;
const ORG_ASSET = `/organization/${ORG}/logo_${ORG}_default.png`;
const ORG_PUBLIC_ASSET = `/organization/${ORG}/public/brand.png`;
const LOG_ARCHIVE = '/logging/requests.json.gz';

const PUBLIC_ASSETS = [
  ['theme css', '/themes/dark.css'],
  ['font', '/fonts/inter.woff2'],
  ['i18n bundle', '/i18n/en.json'],
  ['plugin', '/plugins/reactor/client.js'],
  ['ui asset', '/ui/css/app.css'],
  ['wordnet', '/wordnet/index.json'],
  ['content', '/content/readme.md'],
  ['form image', '/forms/images/core.Form@1.0.0.png'],
  ['form icon', '/forms/icons/core.Form@1.0.0.svg'],
  ['default profile image', '/profiles/default/default.png'],
  ['user avatar', `/profiles/${OWNER}/avatar.png`],
  ['prefixed user avatar', `/profiles/${OWNER}/avatar_default.png`],
  ['persona art', '/profiles/reactor/personas/reactor/avatar.png'],
  ['organisation public subtree', ORG_PUBLIC_ASSET],
] as const;

const removeTree = (target: string): void => {
  if (!fs.existsSync(target)) return;
  for (const name of fs.readdirSync(target)) {
    const child = path.join(target, name);
    if (fs.lstatSync(child).isDirectory()) removeTree(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(target);
};

const write = (root: string, relativePath: string, content: string): void => {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

describe('CDNRouter profile & organisation exposure (P0)', () => {
  let dataRoot: string;
  let server: http.Server;
  let host: string;
  let port: number;

  /**
   * Raw GET with a LITERAL path — deliberately not via `new URL(...)`, which
   * would normalise exactly the encodings this suite has to test.
   */
  const get = (
    requestPath: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string; contentType?: string }> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: host, port, path: `/cdn${requestPath}`, method: 'GET', headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk as Buffer));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
              contentType: res.headers['content-type'],
            }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });

  beforeEach((done) => {
    jest.resetModules();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-p0-'));

    // Private material.
    write(dataRoot, `profiles/${OWNER}/files/${PARTNER}/home/docs/secret.txt`, 'HOME-SECRET');
    write(dataRoot, `profiles/${OWNER}/home/legacy.txt`, 'LEGACY-SECRET');
    write(dataRoot, `profiles/${OWNER}/chats/ReactorAIPersona/5f0000000000000000000001/session.log`, 'CHAT-SECRET');
    write(dataRoot, `profiles/${OWNER}/personas/mine/notes.md`, 'PERSONA-SECRET');
    write(dataRoot, `organization/${ORG}/logo_${ORG}_default.png`, 'ORG-SECRET');

    // Public by design.
    write(dataRoot, `organization/${ORG}/public/brand.png`, 'ORG-PUBLIC');
    write(dataRoot, 'profiles/default/default.png', 'DEFAULT-IMAGE');
    write(dataRoot, `profiles/${OWNER}/avatar.png`, 'AVATAR');
    write(dataRoot, `profiles/${OWNER}/avatar_default.png`, 'AVATAR-DEFAULT');
    write(dataRoot, 'profiles/reactor/personas/reactor/avatar.png', 'PERSONA-ART');
    write(dataRoot, 'themes/dark.css', 'body{}');
    write(dataRoot, 'fonts/inter.woff2', 'woff');
    write(dataRoot, 'i18n/en.json', '{}');
    write(dataRoot, 'plugins/reactor/client.js', '// plugin');
    write(dataRoot, 'ui/css/app.css', 'a{}');
    write(dataRoot, 'wordnet/index.json', '{}');
    write(dataRoot, 'content/readme.md', '# readme');
    write(dataRoot, 'forms/images/core.Form@1.0.0.png', 'png');
    write(dataRoot, 'forms/icons/core.Form@1.0.0.svg', '<svg/>');

    // Everything else under the data root — never public.
    write(dataRoot, 'logging/requests.json.gz', 'LOG-SECRET');
    write(dataRoot, 'tmp/upload.tmp', 'TMP-SECRET');
    write(dataRoot, 'imports/users.csv', 'IMPORT-SECRET');
    write(dataRoot, 'www/index.html', 'WWW-SECRET');
    write(dataRoot, 'templates/email/base.html', 'TEMPLATE-SECRET');
    write(dataRoot, 'secret-at-root.txt', 'ROOT-SECRET');
    write(dataRoot, 'brand-new-folder/anything.txt', 'NEWFOLDER-SECRET');

    delete process.env.REACTORY_DATA;
    process.env.APP_DATA_ROOT = dataRoot;

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const router = require('../routes/CDNRouter').default;

    // No file is shared unless a test says so. Without this the share lookup
    // would go to the database (which a unit test has no connection for).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { setCdnShareLookup } = require('../routes/cdnAssetAccess');
    setCdnShareLookup(async () => false);
    const app = express();
    app.use('/cdn', router);
    server = app.listen(0, () => {
      const address = server.address();
      host = '127.0.0.1';
      port = typeof address === 'object' && address ? address.port : 0;
      done();
    });
  });

  afterEach((done) => {
    delete process.env.APP_DATA_ROOT;
    delete process.env.REACTORY_DATA;
    server.close(() => {
      removeTree(dataRoot);
      done();
    });
  });

  // ── Acceptance criteria 1-3: nothing private without credentials ──────────

  it('criterion 1: refuses the user home folder without credentials', async () => {
    const response = await get(HOME_FILE);
    expect(response.status).toBe(401);
    expect(response.body).not.toContain('HOME-SECRET');
  });

  it('criterion 2: refuses the chat session log without credentials', async () => {
    const response = await get(CHAT_LOG);
    expect(response.status).toBe(401);
    expect(response.body).not.toContain('CHAT-SECRET');
  });

  it('criterion 3: refuses an organisation asset without credentials', async () => {
    const response = await get(ORG_ASSET);
    expect(response.status).toBe(401);
    expect(response.body).not.toContain('ORG-SECRET');
  });

  it('refuses the legacy home folder and the user persona folder without credentials', async () => {
    const legacy = await get(LEGACY_HOME_FILE);
    const persona = await get(USER_PERSONA_FILE);

    expect(legacy.status).toBe(401);
    expect(legacy.body).not.toContain('LEGACY-SECRET');
    expect(persona.status).toBe(401);
    expect(persona.body).not.toContain('PERSONA-SECRET');
  });

  // ── Criterion 4: the owner (and ADMIN) may read, nobody else ─────────────

  it('criterion 4: serves the owner their own files', async () => {
    const home = await get(HOME_FILE, { 'x-test-user': 'owner' });
    const chat = await get(CHAT_LOG, { 'x-test-user': 'owner' });
    const legacy = await get(LEGACY_HOME_FILE, { 'x-test-user': 'owner' });

    expect(home.status).toBe(200);
    expect(home.body).toBe('HOME-SECRET');
    expect(chat.status).toBe(200);
    expect(chat.body).toBe('CHAT-SECRET');
    expect(legacy.status).toBe(200);
  });

  it('criterion 4: refuses another signed-in user', async () => {
    const home = await get(HOME_FILE, { 'x-test-user': 'other' });
    const chat = await get(CHAT_LOG, { 'x-test-user': 'other' });
    const org = await get(ORG_ASSET, { 'x-test-user': 'other' });

    expect(home.status).toBe(404);
    expect(home.body).not.toContain('HOME-SECRET');
    expect(chat.status).toBe(404);
    expect(chat.body).not.toContain('CHAT-SECRET');
    expect(org.status).toBe(404);
    expect(org.body).not.toContain('ORG-SECRET');
  });

  it('criterion 4: lets an ADMIN read any profile asset', async () => {
    const home = await get(HOME_FILE, { 'x-test-user': 'admin' });
    expect(home.status).toBe(200);
    expect(home.body).toBe('HOME-SECRET');
  });

  it('lets a member of the owning organisation read the organisation asset', async () => {
    const allowed = await get(ORG_ASSET, { 'x-test-user': 'orgmember' });
    const refused = await get(ORG_ASSET, { 'x-test-user': 'other' });

    expect(allowed.status).toBe(200);
    expect(allowed.body).toBe('ORG-SECRET');
    expect(refused.status).toBe(404);
  });

  it('marks a private response as non-cacheable', async () => {
    const response = await new Promise<{ cacheControl?: string }>((resolve, reject) => {
      const req = http.request(
        { hostname: host, port, path: `/cdn${HOME_FILE}`, method: 'GET', headers: { 'x-test-user': 'owner' } },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ cacheControl: res.headers['cache-control'] as string }));
        },
      );
      req.on('error', reject);
      req.end();
    });

    expect(response.cacheControl).toContain('no-store');
  });

  // ── Criterion 5: spellings do not evade the decision ─────────────────────

  const PRIVATE_VARIANTS = [
    ['plain', HOME_FILE],
    ['percent-encoded "p"', `/%70rofiles/${OWNER}/files/${PARTNER}/home/docs/secret.txt`],
    ['percent-encoded "r"', `/p%72ofiles/${OWNER}/files/${PARTNER}/home/docs/secret.txt`],
    ['double slash', `/profiles//${OWNER}/files/${PARTNER}/home/docs/secret.txt`],
    ['dot segment', `/profiles/./${OWNER}/files/${PARTNER}/home/docs/secret.txt`],
    ['case variant (Profiles)', `/Profiles/${OWNER}/files/${PARTNER}/home/docs/secret.txt`],
    ['case variant (FILES)', `/profiles/${OWNER}/FILES/${PARTNER}/home/docs/secret.txt`],
    ['encoded chat log', `/profiles/${OWNER}/%63hats/ReactorAIPersona/5f0000000000000000000001/session.log`],
    ['traversal from a public prefix', `/themes/../profiles/${OWNER}/files/${PARTNER}/home/docs/secret.txt`],
    ['encoded traversal', `/themes/%2e%2e/profiles/${OWNER}/files/${PARTNER}/home/docs/secret.txt`],
    ['traversal into chats', `/fonts/%2e%2e/profiles/${OWNER}/chats/ReactorAIPersona/5f0000000000000000000001/session.log`],
    ['encoded organisation asset', `/organization/${ORG}/logo_%36${ORG.slice(1)}_default.png`],
    ['traversal into organisation', `/ui/%2e%2e/organization/${ORG}/logo_${ORG}_default.png`],
  ] as const;

  it.each(PRIVATE_VARIANTS)(
    'criterion 5: refuses a private asset via %s, unauthenticated',
    async (_label, requestPath) => {
      const response = await get(requestPath);
      expect(response.status).not.toBe(200);
      expect(response.body).not.toContain('HOME-SECRET');
      expect(response.body).not.toContain('CHAT-SECRET');
      expect(response.body).not.toContain('ORG-SECRET');
    },
  );

  it.each(PRIVATE_VARIANTS)(
    'criterion 5: refuses a private asset via %s to another signed-in user',
    async (_label, requestPath) => {
      const response = await get(requestPath, { 'x-test-user': 'other' });
      expect(response.status).not.toBe(200);
      expect(response.body).not.toContain('HOME-SECRET');
      expect(response.body).not.toContain('ORG-SECRET');
    },
  );

  it('400s a malformed percent escape rather than passing it to static', async () => {
    const response = await get(`/profiles/%ZZ/files/${PARTNER}/home/docs/secret.txt`);
    expect(response.status).toBe(400);
    expect(response.body).not.toContain('HOME-SECRET');
  });

  it('404s a private DIRECTORY for its owner rather than listing or sending it', async () => {
    const folder = `/profiles/${OWNER}/files/${PARTNER}/home/docs`;

    const asOwner = await get(folder, { 'x-test-user': 'owner' });
    const anonymous = await get(folder);

    expect(asOwner.status).toBe(404);
    expect(asOwner.body).not.toContain('HOME-SECRET');
    // Anonymous is still refused at the door, not with a directory listing.
    expect(anonymous.status).toBe(401);
  });

  // ── Criterion 6: the public surface still works, without credentials ─────

  it.each(PUBLIC_ASSETS)(
    'criterion 6: still serves %s without credentials',
    async (_label, requestPath) => {
      const response = await get(requestPath);
      expect(response.status).toBe(200);
    },
  );

  // ── Criterion 8: deny by default ─────────────────────────────────────────

  it.each([
    ['request log archive', LOG_ARCHIVE],
    ['tmp', '/tmp/upload.tmp'],
    ['imports', '/imports/users.csv'],
    ['www', '/www/index.html'],
    ['templates', '/templates/email/base.html'],
    ['a file at the data root', '/secret-at-root.txt'],
    ['a folder nobody allow-listed', '/brand-new-folder/anything.txt'],
  ] as const)('criterion 8: does not serve %s', async (_label, requestPath) => {
    const anonymous = await get(requestPath);
    const owner = await get(requestPath, { 'x-test-user': 'owner' });

    expect(anonymous.status).not.toBe(200);
    expect(owner.status).not.toBe(200);
    expect(anonymous.body).not.toContain('SECRET');
    expect(owner.body).not.toContain('SECRET');
  });

  // ── Criterion 7: an explicit share is honoured for one user and revoked ──

  it('criterion 7: honours a share for the grantee only and revokes it cleanly', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { setCdnShareLookup } = require('../routes/cdnAssetAccess');

    const grants = new Set<string>([`${HOME_FILE}|${OTHER}`]);
    setCdnShareLookup(async ({ relativePath, userId }: { relativePath: string; userId: string }) =>
      grants.has(`/${relativePath}|${userId}`),
    );

    try {
      const shared = await get(HOME_FILE, { 'x-test-user': 'other' });
      expect(shared.status).toBe(200);
      expect(shared.body).toBe('HOME-SECRET');

      // The grant is on ONE file — the sibling is not shared.
      const sibling = await get(`/profiles/${OWNER}/home/legacy.txt`, { 'x-test-user': 'other' });
      expect(sibling.status).toBe(404);

      // And not to everybody: a third user still cannot read it.
      const stranger = await get(HOME_FILE, { 'x-test-user': 'orgmember' });
      expect(stranger.status).toBe(404);

      // Revoke.
      grants.clear();
      const revoked = await get(HOME_FILE, { 'x-test-user': 'other' });
      expect(revoked.status).toBe(404);
      expect(revoked.body).not.toContain('HOME-SECRET');
    } finally {
      setCdnShareLookup(null);
    }
  });

  // ── Signed asset tokens keep <img src> working for the owner ─────────────

  it('serves a private asset to the holder of a signed token for that path', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { issueCdnAssetToken } = require('../routes/cdnAssetToken');
    const { token } = issueCdnAssetToken(HOME_FILE.replace(/^\//, ''), { userId: OWNER });

    const withToken = await get(`${HOME_FILE}?asset_token=${encodeURIComponent(token)}`);
    expect(withToken.status).toBe(200);
    expect(withToken.body).toBe('HOME-SECRET');

    // The token is bound to ONE path.
    const otherPath = await get(
      `/profiles/${OWNER}/home/legacy.txt?asset_token=${encodeURIComponent(token)}`,
    );
    expect(otherPath.status).toBe(401);

    // A forged signature is refused.
    const forged = await get(`${HOME_FILE}?asset_token=${encodeURIComponent(`${token}x`)}`);
    expect(forged.status).toBe(401);
  });

  it('refuses an expired signed token', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { issueCdnAssetToken } = require('../routes/cdnAssetToken');
    // Minted an hour ago with a one-minute lifetime: already expired.
    const { token } = issueCdnAssetToken(HOME_FILE.replace(/^\//, ''), { ttlSeconds: 60, now: Date.now() - 3600 * 1000 });

    const response = await get(`${HOME_FILE}?asset_token=${encodeURIComponent(token)}`);
    expect(response.status).toBe(401);
  });

  // ── Criterion 9: tripwire on the source itself ───────────────────────────

  it('criterion 9: the router no longer mounts a blanket static over the data root', () => {
    const routerSource = fs.readFileSync(
      path.join(__dirname, '..', 'routes', 'CDNRouter.ts'),
      'utf8',
    );
    // Comments describe the fix; they are not code. Strip them before asserting.
    const code = routerSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n');
    // The blanket static is what published the whole tree. It must not come back.
    expect(code).not.toMatch(/express\.static\(\s*process\.env\.APP_DATA_ROOT\s*\)/);
    expect(code).not.toMatch(/express\.static\(\s*APP_DATA_ROOT\s*\)/);
    // And the allow-list chain must be mounted.
    expect(routerSource).toContain('denyNonPublicCdnStatic');
    expect(routerSource).toContain('servePublicCdnStatic');
    expect(routerSource).toContain('servePrivateCdnAsset');
  });
});

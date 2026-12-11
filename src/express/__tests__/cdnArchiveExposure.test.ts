/**
 * B1 regression test — the archive must not be reachable without authentication.
 *
 * The security review's probe was: boot the REAL `CDNRouter` with passport stubbed
 * to the anonymous branch, lay out a bucket exactly as `WorkflowArchiveService`
 * writes it, and `GET` the artefacts with no credentials. Before the fix all
 * three returned 200:
 *
 *   GET /cdn/workflows/archive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz -> 200
 *   GET /cdn/workflows/archive/core/ProcessAITicket/1.4.8/2026-10/manifest.json      -> 200
 *   GET /cdn/workflows/archive/core/ProcessAITicket/1.4.8/2026-10/logs/abc.log.gz    -> 200 text/plain
 *
 * This reproduces that probe. It mounts the real router (passport stubbed, since
 * the strategy stack needs a live DB), serves a real temporary data root, and
 * asserts the payloads are refused while an authenticated log request still works.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import express from 'express';

import { clearArchivePathCache } from '../routes/serveArchivedWorkflowLog';

jest.mock('../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

/**
 * Stand in for `passport.authenticate(['jwt','anonymous'])`.
 *
 * The stub mirrors the REAL behaviour that made this a hole: with no credentials
 * the anonymous strategy SUCCEEDS and attaches the guest user. So a route that
 * only checks "did passport pass?" is still open — exactly what the fix addresses.
 * `x-test-user: real` simulates a signed-in caller.
 */
jest.mock('passport', () => ({
  __esModule: true,
  default: {
    authenticate: () => (req: any, _res: any, next: any) => {
      if (req.headers['x-test-user'] === 'real') {
        req.user = { id: '507f1f77bcf86cd799439011', roles: ['USER'], anon: false };
        // The archived-log handler also asks the workflow service whether the
        // caller may see the run (WP-04). This caller may: an administrator or
        // operator of the run's client. `cdnWorkflowFiles.test.ts` covers the
        // decision itself with the real service.
        req.context = {
          getService: () => ({ getWorkflowInstanceLogAccess: async () => ({ permitted: true, definitionId: null as string | null }) }),
        };
      } else if (req.headers['x-test-user'] === 'other') {
        // Signed in, but may not see the run.
        req.user = { id: '507f1f77bcf86cd799439012', roles: ['USER'], anon: false };
        req.context = {
          getService: () => ({ getWorkflowInstanceLogAccess: async () => ({ permitted: false, definitionId: null as string | null }) }),
        };
      } else {
        req.user = { id: -1, roles: ['ANON'], anon: true, hasRole: () => false };
      }
      next();
    },
  },
}));

// The router is required inside beforeEach (after APP_DATA_ROOT is set), because
// `express.static(process.env.APP_DATA_ROOT)` captures the root at module load.

const removeTree = (target: string): void => {
  if (!fs.existsSync(target)) return;
  for (const name of fs.readdirSync(target)) {
    const child = path.join(target, name);
    if (fs.lstatSync(child).isDirectory()) removeTree(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(target);
};

describe('CDNRouter archive exposure (B1)', () => {
  let dataRoot: string;
  let server: http.Server;
  let host: string;
  let port: number;

  /** A bucket laid out exactly as WorkflowArchiveService writes it. */
  const BUCKET = '/workflows/archive/core/ProcessAITicket/1.4.8/2026-10';

  /**
   * Raw GET with a LITERAL path.
   *
   * Deliberately does not go through `new URL(...)`: `URL` normalises `.`/`..`
   * and would rewrite exactly the encodings this suite has to test. The literal
   * path reaches Express byte-for-byte, as a hostile client's would.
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
    // Fresh module registry so the router binds THIS test's data root.
    jest.resetModules();
    clearArchivePathCache();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-cdnb1-'));

    // The payload documents the review found exposed, including a synthetic secret.
    const instances = `${JSON.stringify({
      _id: 'abc',
      data: { inputs: { apiKey: 'sk-secret' } },
    })}\n`;
    fs.mkdirSync(path.join(dataRoot, BUCKET, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, BUCKET, 'instances.ndjson.gz'), zlib.gzipSync(instances));
    fs.writeFileSync(
      path.join(dataRoot, BUCKET, 'manifest.json'),
      JSON.stringify({ bucket: '2026-10', instances: { abc: { p: 1, l: 1, s: 1 } } }),
    );
    fs.writeFileSync(
      path.join(dataRoot, BUCKET, 'logs', 'abc.log.gz'),
      zlib.gzipSync('run log line\n'),
    );
    fs.writeFileSync(
      path.join(dataRoot, 'workflows', 'archive', 'manifest.index.json'),
      JSON.stringify({ schemaVersion: 1, buckets: {} }),
    );

    // In the shipped configs APP_DATA_ROOT and REACTORY_DATA are the SAME directory;
    // that equality is what put the archive under the static root, so the test must
    // reproduce it. (`REACTORY_DATA` from .env would otherwise still point at the
    // real data dir and the temp bucket would be outside the archive root.)
    delete process.env.REACTORY_DATA;
    process.env.APP_DATA_ROOT = dataRoot;

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const router = require('../routes/CDNRouter').default;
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
    clearArchivePathCache();
    server.close(() => {
      removeTree(dataRoot);
      done();
    });
  });

  it('REFUSES the instance payload, the manifests and the log without credentials', async () => {
    // The three probes from the review.
    const instances = await get(`${BUCKET}/instances.ndjson.gz`);
    const manifest = await get(`${BUCKET}/manifest.json`);
    const index = await get('/workflows/archive/manifest.index.json');
    const log = await get(`${BUCKET}/logs/abc.log.gz`);

    // Payload artefacts: no route at all.
    for (const response of [instances, manifest, index]) {
      expect(response.status).toBe(404);
      expect(response.body).not.toContain('sk-secret');
      expect(response.body).not.toContain('"instances"');
    }
    // Logs: the handler exists but demands a real identity.
    expect(log.status).toBe(401);
    expect(log.body).not.toContain('run log line');

    // And nothing anywhere in the archive subtree returns 200 unauthenticated.
    expect([instances.status, manifest.status, index.status, log.status]).not.toContain(200);
  });

  it('still serves a log to an AUTHENTICATED caller, decoded as text', async () => {
    const log = await get(`${BUCKET}/logs/abc.log.gz`, { 'x-test-user': 'real' });

    expect(log.status).toBe(200);
    expect(log.contentType).toContain('text/plain');
    // Decoded, not gzip bytes — the whole reason the handler exists.
    expect(log.body).toBe('run log line\n');
  });

  it('does not serve a log to an authenticated caller who may not see the run', async () => {
    const log = await get(`${BUCKET}/logs/abc.log.gz`, { 'x-test-user': 'other' });

    expect(log.status).toBe(404);
    expect(log.body).not.toContain('run log line');
  });

  it('does not serve an authenticated caller the payload artefacts either', async () => {
    // Being signed in must not turn the NDJSON back into a download.
    const instances = await get(`${BUCKET}/instances.ndjson.gz`, { 'x-test-user': 'real' });
    const manifest = await get(`${BUCKET}/manifest.json`, { 'x-test-user': 'real' });

    expect(instances.status).toBe(404);
    expect(manifest.status).toBe(404);
    expect(instances.body).not.toContain('sk-secret');
  });

  // ── B1 round 2: the deny must decide on the FILE, not the URL string ─────
  //
  // `express.static` percent-decodes, joins and normalises before it touches the
  // disk. A check on the raw `req.path` therefore misses every spelling that
  // differs before decoding and is identical after it — and each of those was
  // served as a static file. These are raw requests so nothing client-side
  // normalises them first.
  const PAYLOAD_LEAK_VARIANTS = [
    ['plain',                     `${BUCKET}/instances.ndjson.gz`],
    ['percent-encoded "a"',       '/workflows/%61rchive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
    ['percent-encoded "e"',       '/workflows/archiv%65/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
    ['percent-encoded "w"',       '/%77orkflows/archive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
    ['double slash',              '/workflows//archive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
    ['dot segment',               '/workflows/./archive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
    ['case variant',              '/Workflows/Archive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
    ['encoded manifest',          '/workflows/%61rchive/core/ProcessAITicket/1.4.8/2026-10/manifest.json'],
    ['encoded log',               '/workflows/%61rchive/core/ProcessAITicket/1.4.8/2026-10/logs/abc.log.gz'],
    ['encoded + dot',             '/workflows/%61rchive/./core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
    ['traversal into archive',    '/themes/../workflows/archive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
    ['encoded traversal',         '/themes/%2e%2e/workflows/archive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz'],
  ] as const;

  it.each(PAYLOAD_LEAK_VARIANTS)(
    'refuses the payload via %s, unauthenticated',
    async (_label, requestPath) => {
      const response = await get(requestPath);

      // Never 200, never the payload bytes.
      expect(response.status).not.toBe(200);
      expect(response.body).not.toContain('sk-secret');
    },
  );

  it.each([
    ['encoded log path', '/workflows/%61rchive/core/ProcessAITicket/1.4.8/2026-10/logs/abc.log.gz'],
    ['case-variant log',  '/Workflows/Archive/core/ProcessAITicket/1.4.8/2026-10/logs/abc.log.gz'],
    ['dot-segment log',   '/workflows/./archive/core/ProcessAITicket/1.4.8/2026-10/logs/abc.log.gz'],
  ] as const)('refuses the LOG via %s when unauthenticated', async (_label, requestPath) => {
    const response = await get(requestPath);

    // A log must be 401 (known, needs a user) — never a 200 carrying gzip bytes.
    expect(response.status).not.toBe(200);
    expect(response.body).not.toContain('run log line');
  });

  it('still serves the encoded log path to an authenticated caller', async () => {
    const response = await get(
      '/workflows/%61rchive/core/ProcessAITicket/1.4.8/2026-10/logs/abc.log.gz',
      { 'x-test-user': 'real' },
    );

    expect(response.status).toBe(200);
    expect(response.contentType).toContain('text/plain');
    expect(response.body).toBe('run log line\n');
  });

  it('400s a malformed percent escape rather than passing it to static', async () => {
    const response = await get('/workflows/archive/%ZZ/instances.ndjson.gz');
    expect(response.status).toBe(400);
    expect(response.body).not.toContain('sk-secret');
  });

  it('leaves every other CDN path serving normally', async () => {
    fs.mkdirSync(path.join(dataRoot, 'themes'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'themes', 'dark.css'), 'body{}');

    const css = await get('/themes/dark.css');
    expect(css.status).toBe(200);
    expect(css.body).toBe('body{}');
  });
});

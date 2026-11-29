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
  let baseUrl: string;

  /** A bucket laid out exactly as WorkflowArchiveService writes it. */
  const BUCKET = '/workflows/archive/core/ProcessAITicket/1.4.8/2026-10';

  const get = (
    requestPath: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string; contentType?: string }> =>
    new Promise((resolve, reject) => {
      const url = new URL(`${baseUrl}${requestPath}`);
      const req = http.request(
        { hostname: url.hostname, port: url.port, path: url.pathname, method: 'GET', headers },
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

    process.env.APP_DATA_ROOT = dataRoot;

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const router = require('../routes/CDNRouter').default;
    const app = express();
    app.use('/cdn', router);
    server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}/cdn`;
      done();
    });
  });

  afterEach((done) => {
    delete process.env.APP_DATA_ROOT;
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

  it('does not serve an authenticated caller the payload artefacts either', async () => {
    // Being signed in must not turn the NDJSON back into a download.
    const instances = await get(`${BUCKET}/instances.ndjson.gz`, { 'x-test-user': 'real' });
    const manifest = await get(`${BUCKET}/manifest.json`, { 'x-test-user': 'real' });

    expect(instances.status).toBe(404);
    expect(manifest.status).toBe(404);
    expect(instances.body).not.toContain('sk-secret');
  });

  it('leaves every other CDN path serving normally', async () => {
    fs.mkdirSync(path.join(dataRoot, 'themes'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'themes', 'dark.css'), 'body{}');

    const css = await get('/themes/dark.css');
    expect(css.status).toBe(200);
    expect(css.body).toBe('body{}');
  });
});

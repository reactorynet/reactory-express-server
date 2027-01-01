/**
 * B8 — where a run's log resolves to, and what the CDN does with it.
 *
 * These live here rather than in the resolver's own suite because
 * `WorkflowResolver` pulls in modules a worktree may not have
 * (`reactory-telemetry`, generated client configs). The decision and the gzip
 * decoding are the parts that can silently rot, so they are tested directly —
 * the resolver is now a thin wrapper around them.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import {
  bucketNameForCutoff,
  resolveArchivedLogSegmentPath,
  resolveArchiveRoot,
  resolveBucketDir,
  resolveCatalogRoot,
  resolveLiveLogPath,
} from '../archivePaths';
import { clearArchiveLookupCaches } from '../archiveIo';
import { resolveInstanceLogTarget } from '../logResolution';
import {
  clearArchivePathCache,
  denyArchivedStatic,
  isArchivePath,
  isArchivedPayloadPath,
  isArchivedWorkflowLogPath,
  isAuthenticatedUser,
  resolveArchiveDecision,
  serveArchivedWorkflowLog,
  archivedLogInstanceId,
} from '../../../../../express/routes/serveArchivedWorkflowLog';

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const DEFINITION_ID = 'core.DemoWorkflow@1.0.0';
const CUTOFF = new Date('2026-10-02T00:00:00.000Z');
const BUCKET = bucketNameForCutoff(CUTOFF);

const removeTree = (target: string): void => {
  if (!fs.existsSync(target)) return;
  for (const name of fs.readdirSync(target)) {
    const child = path.join(target, name);
    if (fs.statSync(child).isDirectory()) removeTree(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(target);
};

describe('resolveInstanceLogTarget (B8)', () => {
  let dataRoot: string;
  let archiveRoot: string;

  const writeLiveLog = (id: string) => {
    const file = resolveLiveLogPath(resolveCatalogRoot(dataRoot), DEFINITION_ID, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `live log ${id}\n`, 'utf8');
    return file;
  };

  const writeArchivedLog = (id: string, bucket = BUCKET) => {
    const bucketDir = resolveBucketDir(archiveRoot, DEFINITION_ID, bucket);
    const file = resolveArchivedLogSegmentPath(bucketDir, id, 0);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from(`archived log ${id}\n`)));
    // A bucket manifest is what the lookup consults before touching logs/.
    fs.writeFileSync(
      path.join(bucketDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        bucket,
        definitionId: DEFINITION_ID,
        instances: { [id]: { p: 1, l: 1, s: 1 } },
      }),
      'utf8',
    );
    return file;
  };

  beforeEach(() => {
    clearArchiveLookupCaches();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-logtarget-'));
    archiveRoot = resolveArchiveRoot(dataRoot);
  });

  afterEach(() => {
    clearArchiveLookupCaches();
    removeTree(dataRoot);
  });

  it('prefers the live log while it still exists', async () => {
    const live = writeLiveLog('run-1');

    const target = await resolveInstanceLogTarget({
      dataRoot,
      instanceId: 'run-1',
      definitionId: DEFINITION_ID,
    });

    expect(target.status).toBe('live');
    expect(target.path).toBe(live);
  });

  it('falls back to the ARCHIVE when the run is still in Mongo but its live log is gone', async () => {
    const archived = writeArchivedLog('run-2');

    const target = await resolveInstanceLogTarget({
      dataRoot,
      instanceId: 'run-2',
      definitionId: DEFINITION_ID,
    });

    expect(target.status).toBe('archived');
    expect(target.path).toBe(archived);
  });

  it('finds the archive even when the instance row is gone (no definition id)', async () => {
    const archived = writeArchivedLog('run-3');

    const target = await resolveInstanceLogTarget({
      dataRoot,
      instanceId: 'run-3',
      definitionId: null,
    });

    expect(target.status).toBe('archived');
    expect(target.path).toBe(archived);
  });

  it('reports "missing" only when there is no log anywhere', async () => {
    const target = await resolveInstanceLogTarget({
      dataRoot,
      instanceId: 'never-ran',
      definitionId: DEFINITION_ID,
    });

    expect(target.status).toBe('missing');
    expect(target.path).toBeNull();
  });

  it('does not create a logs/ directory as a side effect of looking', async () => {
    await resolveInstanceLogTarget({
      dataRoot,
      instanceId: 'never-ran',
      definitionId: DEFINITION_ID,
    });

    const logDir = path.dirname(
      resolveLiveLogPath(resolveCatalogRoot(dataRoot), DEFINITION_ID, 'never-ran'),
    );
    expect(fs.existsSync(logDir)).toBe(false);
  });
});

// ── N3: the MOUNT ORDER must put the decoder ahead of express.static ────────
//
// serveArchivedWorkflowLog is tested above, but the wiring is what decides
// whether it runs at all: if express.static is ever moved in front of it, a
// `.log.gz` is served as application/gzip with Content-Encoding stripped and the
// log viewer gets mojibake again. The router cannot be booted in this worktree
// (it pulls in passport strategies), so this asserts the ORDER in the source —
// a deliberate, narrow guard against exactly that reorder.
describe('CDNRouter wiring (N3)', () => {
  const routerSource = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', '..', '..', 'express', 'routes', 'CDNRouter.ts'),
    'utf8',
  );

  it('runs the archived-log decoder before the APP_DATA_ROOT static handler', () => {
    const decoderAt = routerSource.indexOf('serveArchivedWorkflowLog,');
    // The CDN chain's static handler is the one that serves workflows/archive/;
    // the earlier express.static(rootFolder) is the desktop /profiles override and
    // a different mount, so it is not the comparison that matters.
    const staticAt = routerSource.indexOf('express.static(process.env.APP_DATA_ROOT)');

    expect(decoderAt).toBeGreaterThan(-1);
    expect(staticAt).toBeGreaterThan(-1);
    // The middleware must be mounted BEFORE static, or static wins and serves
    // application/gzip with Content-Encoding stripped.
    expect(decoderAt).toBeLessThan(staticAt);
  });

  // Search INSIDE the router.use('/', …) block: the identifier also appears in the
  // import at the top of the file, which is not a mount.
  const mountBlock = routerSource.slice(routerSource.indexOf("router.use('/',"));
  const at = (needle: string): number => mountBlock.indexOf(needle);

  it('mounts it on the authenticated CDN chain, after passport', () => {
    const passportAt = routerSource.indexOf("passport.authenticate(['jwt', 'anonymous']");
    const decoderAt = at('serveArchivedWorkflowLog,');

    expect(passportAt).toBeGreaterThan(-1);
    expect(decoderAt).toBeGreaterThan(-1);
    // Archived logs are only ever fetched with a credential; do not serve them
    // from an unauthenticated branch.
    expect(at("passport.authenticate(['jwt', 'anonymous']")).toBeLessThan(decoderAt);
    expect(at('denyArchivedStatic,')).toBeGreaterThan(decoderAt);
  });

  // CodeQL requires that a handler doing filesystem work is rate limited. The
  // limiter also has to be scoped, or it would throttle every other CDN asset.
  it('rate-limits the archived-log handler, scoped to archive paths only', () => {
    expect(routerSource).toContain("from 'express-rate-limit'");
    expect(routerSource).toContain('archivedLogLimiter');

    const limiterAt = at('archivedLogLimiter,');
    const decoderAt = at('serveArchivedWorkflowLog,');

    expect(limiterAt).toBeGreaterThan(-1);
    expect(decoderAt).toBeGreaterThan(-1);
    // The limiter must be registered BEFORE the handler it protects.
    expect(limiterAt).toBeLessThan(decoderAt);

    // Scoped: non-archive CDN traffic must not be throttled by a log limit.
    expect(routerSource).toMatch(/skip:\s*\(req[^)]*\)\s*=>\s*!isArchivedLogRequest/);
  });

  // B1: the deny MUST be mounted ahead of express.static, or the archive is
  // published as static assets again.
  it('mounts the archive deny BEFORE express.static', () => {
    const denyAt = at('denyArchivedStatic,');
    const staticAt = at('express.static(process.env.APP_DATA_ROOT)');

    expect(denyAt).toBeGreaterThan(-1);
    expect(staticAt).toBeGreaterThan(-1);
    expect(denyAt).toBeLessThan(staticAt);
  });
});

describe('serveArchivedWorkflowLog (F3)', () => {
  let dataRoot: string;

  /** Minimal express-ish double: records what the handler sent. */
  const makeResponse = () => {
    const state: { status: number; body: any; headers: Record<string, string> } = {
      status: 200,
      body: null,
      headers: {},
    };
    const res: any = {
      status(code: number) {
        state.status = code;
        return res;
      },
      setHeader(name: string, value: string) {
        state.headers[name.toLowerCase()] = value;
      },
      removeHeader(name: string) {
        delete state.headers[name.toLowerCase()];
      },
      send(body: any) {
        state.body = body;
        return res;
      },
    };
    return { res, state };
  };

  /** A real, authenticated identity (not the anonymous strategy's guest). */
  const AUTHENTICATED = { id: 42, roles: ['USER'], anon: false };
  /** Exactly what ReactoryAnonStrategy returns. */
  const ANONYMOUS = { id: -1, roles: ['ANON'], anon: true, hasRole: () => false };

  /**
   * Invoke the handler with an arbitrary req shape (used to omit `user`).
   *
   * Resolves when the handler actually FINISHES — on `res.send()` or `next()` —
   * rather than after a fixed delay. The handler responds from the
   * `fs.readFile` + `zlib.gunzip` callbacks, so a `setTimeout(50)` poll raced
   * them: on a loaded CI runner the timer fired first and the assertions ran
   * against the double's untouched default state (`status: 200`, `headers: {}`,
   * `body: null`). That reported a missing `content-type` as a failure, and it
   * could equally have let a `not.toContain(...)` body check pass vacuously.
   *
   * The guard keeps a handler that never responds from hanging: it fails the
   * test loudly, one second before Jest's own timeout, instead of resolving
   * with state that proves nothing.
   */
  const invoke = (req: any): Promise<{ state: any; nextCalled: boolean }> =>
    new Promise((resolve, reject) => {
      const { res, state } = makeResponse();
      let nextCalled = false;
      let settled = false;
      let guard: NodeJS.Timeout;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve({ state, nextCalled });
      };

      guard = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('serveArchivedWorkflowLog neither responded nor called next() in 4s'));
      }, 4000);

      const send = res.send;
      res.send = (body: any) => {
        const result = send(body);
        finish();
        return result;
      };

      serveArchivedWorkflowLog(req, res, () => {
        nextCalled = true;
        finish();
      });
    });

  /**
   * A request context whose workflow service answers whether the caller may see
   * the run (WP-04). `cdnWorkflowFiles.test.ts` covers that decision with the
   * real service; here it is a stand-in.
   */
  const contextAllowing = (permitted: boolean, seen: string[] = []) => ({
    getService: () => ({
      getWorkflowInstanceLogAccess: async (instanceId: string) => {
        seen.push(instanceId);
        return { permitted, definitionId: null as string | null };
      },
    }),
  });

  /**
   * Authenticated, and allowed to see the run, by default. Pass `user`
   * explicitly to model a guest.
   */
  const run = (requestPath: string, user: any = AUTHENTICATED, context: any = contextAllowing(true)) =>
    invoke({ path: requestPath, user, context });

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-cdn-'));
    // Both roots point at the temp dir: that equality is what places the archive
    // under the static root, which is the case being guarded.
    delete process.env.REACTORY_DATA;
    process.env.APP_DATA_ROOT = dataRoot;
    clearArchivePathCache();
  });

  afterEach(() => {
    delete process.env.APP_DATA_ROOT;
    delete process.env.REACTORY_DATA;
    clearArchivePathCache();
    removeTree(dataRoot);
  });

  it('only claims archived workflow logs', () => {
    expect(isArchivedWorkflowLogPath('/workflows/archive/core/A/1.0.0/2026-10/a.log.gz')).toBe(true);
    expect(isArchivedWorkflowLogPath('/workflows/catalog/core/A/1.0.0/logs/a.log')).toBe(false);
    expect(isArchivedWorkflowLogPath('/workflows/archive/core/A/1.0.0/2026-10/manifest.json')).toBe(false);
  });

  // Path safety: the request path is attacker-influenced, so traversal must be
  // REJECTED (400), not normalised into a file that merely happens to be inside
  // the root. Each segment has to pass an allowlist that cannot express `..`.
  it('REJECTS a traversal attempt outright', () => {
    // `..` is collapsed by the resolver, so these land OUTSIDE the archive (or
    // outside the root) and are not archive requests at all — never payload/log.
    for (const attempt of [
      '/workflows/archive/../../etc/passwd',
      '/workflows/archive/a/../../../etc/passwd',
      '/workflows/archive/%2e%2e/%2e%2e/etc/passwd',
    ]) {
      expect(resolveArchiveDecision(attempt).kind).not.toBe('log');
      expect(resolveArchiveDecision(attempt).kind).not.toBe('payload');
    }

    // A malformed escape is a bad request, not something to resolve.
    expect(resolveArchiveDecision('/workflows/archive/%ZZ/a.log.gz').kind).toBe('bad-path');
  });

  it('resolves a legitimate archived log path to the real file', () => {
    const relative = '/workflows/archive/core/DemoWorkflow/1.0.0/2026-10/logs/run-1.log.gz';
    const file = path.join(dataRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');

    const decision = resolveArchiveDecision(relative);
    expect(decision.kind).toBe('log');
    // Resolved through realpath, so it is the canonical on-disk location.
    expect(fs.realpathSync(decision.file as string)).toBe(fs.realpathSync(file));

    // An empty path is not malformed — it is simply not the archive (express
    // resolves it to the root and 404s or serves the index as it always did).
    expect(resolveArchiveDecision('').kind).toBe('not-archive');
  });

  it('classifies a non-log archive artefact as a payload, existing or not', () => {
    expect(
      resolveArchiveDecision('/workflows/archive/core/A/1.0.0/2026-10/instances.ndjson.gz').kind,
    ).toBe('payload');
    expect(
      resolveArchiveDecision('/workflows/archive/core/A/1.0.0/2026-10/manifest.json').kind,
    ).toBe('payload');
    expect(resolveArchiveDecision('/workflows/archive/manifest.index.json').kind).toBe('payload');

    // A path outside the archive is not our business.
    expect(resolveArchiveDecision('/themes/dark.css').kind).toBe('not-archive');
  });

  it('serves an archived log as DECODED text, not gzip bytes', async () => {
    const relative = '/workflows/archive/core/DemoWorkflow/1.0.0/2026-10/logs/run-1.log.gz';
    const file = path.join(dataRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from('line one\nline two\n')));

    const { state, nextCalled } = await run(relative);

    expect(nextCalled).toBe(false);
    expect(state.status).toBe(200);
    expect(state.headers['content-type']).toContain('text/plain');
    // The whole point: `fetch(url).then(r => r.text())` gets the log, not mojibake.
    expect(Buffer.isBuffer(state.body)).toBe(true);
    expect(state.body.toString('utf8')).toBe('line one\nline two\n');
    expect(state.headers['content-encoding']).toBeUndefined();
  });

  it('404s a pruned archived log instead of sending garbage', async () => {
    const { state } = await run('/workflows/archive/core/DemoWorkflow/1.0.0/2026-10/logs/gone.log.gz');
    expect(state.status).toBe(404);
  });

  it('500s an unreadable (corrupt) gzip instead of sending garbage', async () => {
    const relative = '/workflows/archive/core/DemoWorkflow/1.0.0/2026-10/logs/corrupt.log.gz';
    const file = path.join(dataRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'not gzip');

    const { state } = await run(relative);

    expect(state.status).toBe(500);
  });

  it('400s when there is no data root to resolve against', async () => {
    const savedApp = process.env.APP_DATA_ROOT;
    const savedReactory = process.env.REACTORY_DATA;
    delete process.env.APP_DATA_ROOT;
    delete process.env.REACTORY_DATA;

    try {
      const { state } = await run('/workflows/archive/core/A/1.0.0/2026-10/logs/x.log.gz');
      expect(state.status).toBe(400);
    } finally {
      if (savedApp !== undefined) process.env.APP_DATA_ROOT = savedApp;
      if (savedReactory !== undefined) process.env.REACTORY_DATA = savedReactory;
    }
  });

  it('500s when the archived log exists but cannot be read', async () => {
    // A DIRECTORY at the .log.gz path: existsSync is true, readFile fails.
    const relative = '/workflows/archive/core/DemoWorkflow/1.0.0/2026-10/logs/dirlike.log.gz';
    fs.mkdirSync(path.join(dataRoot, relative), { recursive: true });

    const { state } = await run(relative);
    expect(state.status).toBe(500);
  });

  it('passes every other CDN path straight through', async () => {
    const { nextCalled } = await run('/themes/dark.css');
    expect(nextCalled).toBe(true);
  });

  // ── B1: the archive must not be readable by an unauthenticated caller ────
  it('401s an ANONYMOUS caller for an archived log', async () => {
    const relative = '/workflows/archive/core/DemoWorkflow/1.0.0/2026-10/logs/run-1.log.gz';
    const file = path.join(dataRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from('secret log\n')));

    // No `user` property at all, a null user, and the anonymous guest.
    const attempts = [
      invoke({ path: relative }),
      invoke({ path: relative, user: null }),
      invoke({ path: relative, user: ANONYMOUS }),
      // The guest with the flag stripped but id -1 intact.
      invoke({ path: relative, user: { id: -1, roles: ['USER'] } }),
    ];

    for (const attempt of attempts) {
      // eslint-disable-next-line no-await-in-loop
      const { state, nextCalled } = await attempt;
      expect(state.status).toBe(401);
      expect(nextCalled).toBe(false);
      // The log content must never have been sent.
      expect(state.body).not.toContain('secret log');
    }
  });

  it('serves the SAME log to an authenticated caller', async () => {
    const relative = '/workflows/archive/core/DemoWorkflow/1.0.0/2026-10/logs/run-2.log.gz';
    const file = path.join(dataRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from('authenticated log\n')));

    const { state } = await run(relative, AUTHENTICATED);
    expect(state.status).toBe(200);
    expect(state.body.toString('utf8')).toBe('authenticated log\n');
  });

  it('404s an authenticated caller who may not see the run, without reading the log', async () => {
    const relative = '/workflows/archive/core/DemoWorkflow/1.0.0/2026-10/logs/run-3.log.gz';
    const file = path.join(dataRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from('not yours\n')));

    const seen: string[] = [];
    const { state } = await run(relative, AUTHENTICATED, contextAllowing(false, seen));
    expect(seen).toEqual(['run-3']);
    expect(state.status).toBe(404);
    expect(String(state.body)).not.toContain('not yours');

    // No context to ask: refused the same way.
    const { state: noContext } = await invoke({ path: relative, user: AUTHENTICATED });
    expect(noContext.status).toBe(404);
  });

  it('asks about the run a rotated archived segment belongs to', () => {
    expect(archivedLogInstanceId('/a/logs/run-4.log.gz')).toBe('run-4');
    expect(archivedLogInstanceId('/a/logs/run-4.2.log.gz')).toBe('run-4');
    expect(archivedLogInstanceId('/a/logs/6745a1b2c3d4e5f6a7b8c9d0.LOG.GZ')).toBe('6745a1b2c3d4e5f6a7b8c9d0');
  });

  it('treats the anonymous user as unauthenticated even without the anon flag', () => {
    expect(isAuthenticatedUser(AUTHENTICATED)).toBe(true);
    expect(isAuthenticatedUser(ANONYMOUS)).toBe(false);
    // id -1 alone is enough to refuse: the flag could be lost in a shim.
    expect(isAuthenticatedUser({ id: -1, roles: ['USER'] })).toBe(false);
    expect(isAuthenticatedUser(undefined)).toBe(false);
    expect(isAuthenticatedUser(null)).toBe(false);
    expect(isAuthenticatedUser({})).toBe(false);
  });

  // ── B1: the payloads have no web route at all ───────────────────────────
  it('404s the whole archive subtree from express.static', () => {
    const payloads = [
      '/workflows/archive/core/ProcessAITicket/1.4.8/2026-10/instances.ndjson.gz',
      '/workflows/archive/core/ProcessAITicket/1.4.8/2026-10/instances.002.ndjson.gz',
      '/workflows/archive/core/ProcessAITicket/1.4.8/2026-10/manifest.json',
      '/workflows/archive/manifest.index.json',
      // A log is NOT served statically either — only through the authed handler.
      '/workflows/archive/core/A/1.0.0/2026-10/logs/a.log.gz',
    ];

    for (const requestPath of payloads) {
      const { res, state } = makeResponse();
      let nextCalled = false;
      denyArchivedStatic({ path: requestPath }, res, () => {
        nextCalled = true;
      });
      expect(state.status).toBe(404);
      expect(nextCalled).toBe(false);
    }

    // Anything outside the archive still passes through to static.
    const { res, state } = makeResponse();
    let passed = false;
    denyArchivedStatic({ path: '/themes/dark.css' }, res, () => {
      passed = true;
    });
    expect(passed).toBe(true);

    // A sibling path that merely starts with the same characters is not archive.
    let siblingPassed = false;
    denyArchivedStatic({ path: '/workflows/archive-notes/x.txt' }, makeResponse().res, () => {
      siblingPassed = true;
    });
    expect(siblingPassed).toBe(true);
  });

  it('classifies archive paths, logs and payloads correctly', () => {
    expect(isArchivePath('/workflows/archive')).toBe(true);
    expect(isArchivePath('/workflows/archive/')).toBe(true);
    expect(isArchivePath('/workflows/archive/core/A/1.0.0/2026-10/manifest.json')).toBe(true);
    expect(isArchivePath('/workflows/catalog/core/A/1.0.0/logs/a.log')).toBe(false);
    expect(isArchivePath('/workflows/archive-notes/x.txt')).toBe(false);

    const logPath = '/workflows/archive/core/A/1.0.0/2026-10/logs/a.log.gz';
    const payloadPath = '/workflows/archive/core/A/1.0.0/2026-10/instances.ndjson.gz';

    expect(isArchivedWorkflowLogPath(logPath)).toBe(true);
    expect(isArchivedPayloadPath(logPath)).toBe(false);
    // Every non-log artefact is a payload — deny-by-default for new artefact types.
    expect(isArchivedPayloadPath(payloadPath)).toBe(true);
    expect(isArchivedPayloadPath('/workflows/archive/core/A/1.0.0/2026-10/manifest.json')).toBe(true);
    expect(isArchivedPayloadPath('/themes/dark.css')).toBe(false);
  });
});

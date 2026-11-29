/**
 * Edge/error-path coverage for the archive's filesystem layer (RC4).
 *
 * The archive deletes what it has verified, so the branches that matter are the
 * FAILURE branches: a lock that cannot be taken, a manifest.json that cannot be
 * parsed, an index that is missing, a stream that errors mid-write. Those are
 * exactly where a silent archive failure would hide, so they are exercised here
 * rather than left to the happy-path suite.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import {
  acquireFileLock,
  clearArchiveLookupCaches,
  directoryExists,
  findArchivedLogFile,
  findArchivedLogFileAnywhere,
  gzipFile,
  isLockStale,
  listSubdirectoryNames,
  LOCK_STALE_AFTER_MS,
  LOCK_WRITE_GRACE_MS,
  NEGATIVE_CACHE_MAX,
  pathExists,
  readJsonFile,
  releaseFileLock,
  removeFileIfPresent,
  sha256File,
  verifyNdjsonGz,
  writeJsonAtomic,
  writeNdjsonGz,
} from '../archiveIo';
import {
  bucketNameForCutoff,
  parseWorkflowDefinitionId,
  partFileName,
  resolveArchivedLogPath,
  resolveArchivedLogSegmentPath,
  resolveBucketDir,
  resolveDefinitionLogDir,
  resolveLiveLogPath,
  resolveRunLockPath,
  sanitisePathSegment,
  UNKNOWN_SEGMENT,
} from '../archivePaths';
import { resolveInstanceLogTarget, toCdnRelativePath } from '../logResolution';

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const DEFINITION_ID = 'core.DemoWorkflow@1.0.0';

const removeTree = (target: string): void => {
  if (!fs.existsSync(target)) return;
  for (const name of fs.readdirSync(target)) {
    const child = path.join(target, name);
    // lstat: a dangling symlink has no stat target, and the test creates one.
    if (fs.lstatSync(child).isDirectory()) removeTree(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(target);
};

describe('archiveIo edge cases', () => {
  let dir: string;

  beforeEach(() => {
    clearArchiveLookupCaches();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-io-edge-'));
  });

  afterEach(() => {
    clearArchiveLookupCaches();
    removeTree(dir);
  });

  it('pathExists / listSubdirectoryNames tolerate a missing directory', async () => {
    const missing = path.join(dir, 'nope');
    await expect(pathExists(missing)).resolves.toBe(false);
    await expect(pathExists(dir)).resolves.toBe(true);
    expect(listSubdirectoryNames(missing)).toEqual([]);
  });

  it('sha256File rejects a path it cannot stream', async () => {
    // A directory: createReadStream emits EISDIR. The hash must not resolve.
    await expect(sha256File(dir)).rejects.toBeTruthy();
  });

  it('gzipFile rejects a missing source and does not leave a partial file', async () => {
    const destination = path.join(dir, 'out', 'x.log.gz');
    await expect(
      gzipFile(path.join(dir, 'does-not-exist.log'), destination),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('readJsonFile returns the fallback for a missing file and throws on garbage', async () => {
    expect(await readJsonFile(path.join(dir, 'absent.json'), { ok: true })).toEqual({ ok: true });

    const malformed = path.join(dir, 'malformed.json');
    fs.writeFileSync(malformed, '{ not json');
    await expect(readJsonFile(malformed, null)).rejects.toBeInstanceOf(SyntaxError);

    // An empty file is "absent", not "corrupt".
    const empty = path.join(dir, 'empty.json');
    fs.writeFileSync(empty, '   \n');
    expect(await readJsonFile(empty, 'fallback')).toBe('fallback');
  });

  it('removeFileIfPresent is idempotent but rethrows a real error', async () => {
    await expect(removeFileIfPresent(path.join(dir, 'never-existed'))).resolves.toBeUndefined();

    // A directory is not "already gone": unlink yields EISDIR/EPERM, which must
    // surface rather than be swallowed.
    const asDir = path.join(dir, 'a-directory');
    fs.mkdirSync(asDir);
    await expect(removeFileIfPresent(asDir)).rejects.toBeTruthy();
  });

  it('writeJsonAtomic replaces atomically and leaves no temp files', async () => {
    const file = path.join(dir, 'nested', 'manifest.json');
    await writeJsonAtomic(file, { a: 1 });
    await writeJsonAtomic(file, { a: 2 });

    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ a: 2 });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['manifest.json']);
  });

  // ── RC5: a write that fails must FAIL, not hang ──────────────────────────
  it('writeNdjsonGz rejects when the destination cannot be written (never hangs)', async () => {
    // Writing over an existing DIRECTORY makes createWriteStream emit EISDIR.
    // Before RC5 the backpressure wait had no rejection path, so this hung until
    // the workflow timeout.
    const asDirectory = path.join(dir, 'target-is-a-dir');
    fs.mkdirSync(asDirectory);

    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('HUNG: writeNdjsonGz never settled')), 5000);
    });

    try {
      await expect(Promise.race([writeNdjsonGz([{ _id: 'a' }], asDirectory), hung])).rejects.toBeTruthy();
    } finally {
      // Do not leave a live timer behind: jest --detectOpenHandles would report it.
      if (timer) clearTimeout(timer);
    }
  });

  it('writeNdjsonGz rejects when it cannot even create the parent directory', async () => {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');

    await expect(
      writeNdjsonGz([{ _id: 'a' }], path.join(blocker, 'part.ndjson.gz')),
    ).rejects.toBeTruthy();
  });

  it('verifyNdjsonGz reports a missing part instead of throwing', async () => {
    const missing = path.join(dir, 'gone.ndjson.gz');
    const result = await verifyNdjsonGz(missing, ['a']);

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/decompress/i);
  });

  it('verifyNdjsonGz rejects a line with no _id', async () => {
    const file = path.join(dir, 'no-id.ndjson.gz');
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from('{"name":"x"}\n')));

    const result = await verifyNdjsonGz(file, ['x']);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no _id/);
  });

  // ── F6: lookup cost control ──────────────────────────────────────────────
  it('finds a bucket without manifest.index.json (bounded walk fallback)', async () => {
    const bucketDir = resolveBucketDir(dir, DEFINITION_ID, '2026-10');
    fs.mkdirSync(path.join(bucketDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'logs', 'walked.log.gz'), 'x');
    // Deliberately no manifest.index.json and no manifest.json.

    const found = await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'walked' });
    expect(found).toBe(path.join(bucketDir, 'logs', 'walked.log.gz'));
  });

  it('answers from the bucket manifest without probing logs/', async () => {
    const bucketDir = resolveBucketDir(dir, DEFINITION_ID, '2026-10');
    fs.mkdirSync(bucketDir, { recursive: true });
    fs.writeFileSync(
      path.join(bucketDir, 'manifest.json'),
      JSON.stringify({ instances: { listed: { p: 1, l: 0, s: 0 } } }),
    );

    // Listed with l:0 — the answer is "no log" even though nothing is on disk.
    expect(await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'listed' })).toBeNull();
  });

  it('tolerates a malformed bucket manifest (treated as no information)', async () => {
    const bucketDir = resolveBucketDir(dir, DEFINITION_ID, '2026-10');
    fs.mkdirSync(path.join(bucketDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'manifest.json'), '{ broken');
    fs.writeFileSync(path.join(bucketDir, 'logs', 'real.log.gz'), 'x');

    // Falls back to the filesystem rather than throwing at the caller.
    expect(await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'real' })).toBe(
      path.join(bucketDir, 'logs', 'real.log.gz'),
    );
  });

  it('scoped lookup ignores other definitions and other buckets', async () => {
    const bucketDir = resolveBucketDir(dir, DEFINITION_ID, '2026-09');
    fs.mkdirSync(path.join(bucketDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'logs', 'scoped.log.gz'), 'x');

    expect(
      await findArchivedLogFile({ archiveRoot: dir, definitionId: DEFINITION_ID, instanceId: 'scoped' }),
    ).toBe(path.join(bucketDir, 'logs', 'scoped.log.gz'));

    expect(
      await findArchivedLogFile({
        archiveRoot: dir,
        definitionId: 'core.Other@1.0.0',
        instanceId: 'scoped',
      }),
    ).toBeNull();
  });

  it('evicts the negative cache rather than growing without bound', async () => {
    // Every miss costs one answer; the cache must stay capped.
    for (let i = 0; i < NEGATIVE_CACHE_MAX + 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect(await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: `miss-${i}` })).toBeNull();
    }

    // Still answering correctly after eviction.
    expect(await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'miss-0' })).toBeNull();
  });

  // ── BL1 lock primitives ──────────────────────────────────────────────────
  it('acquireFileLock is exclusive and records its holder', () => {
    const lockPath = path.join(dir, '.archive.lock');

    const first = acquireFileLock(lockPath, { note: 'first' });
    expect(first.acquired).toBe(true);

    const second = acquireFileLock(lockPath, { note: 'second' });
    expect(second.acquired).toBe(false);
    expect(second.holder).toMatchObject({ pid: process.pid, host: os.hostname(), note: 'first' });

    releaseFileLock(lockPath);
    // Releasing twice is safe.
    expect(() => releaseFileLock(lockPath)).not.toThrow();
    expect(acquireFileLock(lockPath).acquired).toBe(true);
    releaseFileLock(lockPath);
  });

  it('recovers a lock whose holder pid is gone, and reports it', () => {
    const lockPath = path.join(dir, '.archive.lock');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 2 ** 30, host: os.hostname(), startedAt: new Date().toISOString() }),
    );

    const result = acquireFileLock(lockPath);
    expect(result.acquired).toBe(true);
    expect(result.recoveredStale).toBe(true);
    releaseFileLock(lockPath);
  });

  // An unreadable lock is either crash debris OR a holder mid-write, and the two
  // are told apart by AGE. Both halves are asserted: a young one is respected, an
  // old one is recovered. Refusing to recover would wedge retention; recovering a
  // young one would break the mutual exclusion that guards a Mongo delete.
  it('treats a YOUNG unreadable lock as held, and an OLD one as debris', () => {
    const lockPath = path.join(dir, '.archive.lock');

    // Young garbage: must NOT be stolen.
    fs.writeFileSync(lockPath, 'not json at all');
    const young = fs.statSync(lockPath).mtimeMs + 100;
    expect(acquireFileLock(lockPath, {}, { now: () => young }).acquired).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);

    // Age it past the grace window: now it is debris and may be recovered.
    const old = fs.statSync(lockPath).mtimeMs + LOCK_WRITE_GRACE_MS + 1000;
    const recovered = acquireFileLock(lockPath, {}, { now: () => old });
    expect(recovered.acquired).toBe(true);
    expect(recovered.recoveredStale).toBe(true);

    releaseFileLock(lockPath);
  });

  it('isLockStale distinguishes live, aged and malformed holders', () => {
    const now = Date.parse('2026-11-01T00:00:00.000Z');
    const opts = { staleAfterMs: LOCK_STALE_AFTER_MS, now };

    expect(isLockStale({ pid: process.pid, host: os.hostname(), startedAt: new Date(now).toISOString() }, 'x', opts)).toBe(false);
    expect(isLockStale({ pid: 2 ** 30, host: os.hostname(), startedAt: new Date(now).toISOString() }, 'x', opts)).toBe(true);
    expect(isLockStale({ pid: 1, host: 'other', startedAt: 'not-a-date' }, 'x', opts)).toBe(true);
    expect(isLockStale({ pid: 1, host: 'other', startedAt: new Date(now - LOCK_STALE_AFTER_MS - 1).toISOString() }, 'x', opts)).toBe(true);
    expect(isLockStale(null, 'x', opts)).toBe(true);
  });

  it('directoryExists distinguishes a file, a directory and a missing path', async () => {
    const file = path.join(dir, 'a-file');
    fs.writeFileSync(file, 'x');

    await expect(directoryExists(dir)).resolves.toBe(true);
    await expect(directoryExists(file)).resolves.toBe(false);
    await expect(directoryExists(path.join(dir, 'absent'))).resolves.toBe(false);
  });

  it('listSubdirectoryNames ignores files and entries it cannot stat', () => {
    fs.mkdirSync(path.join(dir, 'real-subdir'));
    fs.writeFileSync(path.join(dir, 'real-file'), 'x');
    // A dangling symlink: readdir lists it, stat throws.
    try {
      fs.symlinkSync(path.join(dir, 'gone-target'), path.join(dir, 'broken-link'));
    } catch {
      // Symlinks may be unavailable (e.g. restricted CI); the filter still runs.
    }

    expect(listSubdirectoryNames(dir)).toEqual(['real-subdir']);
  });

  it('honours backpressure on a large batch without losing a line', async () => {
    // >16KB per record so gzip.write() returns false and the drain wait runs.
    const records = Array.from({ length: 200 }, (_, i) => ({
      _id: `id-${i}`,
      blob: 'x'.repeat(64 * 1024),
    }));

    const file = path.join(dir, 'big.ndjson.gz');
    const written = await writeNdjsonGz(records, file);

    expect(written.lines).toBe(200);
    const verified = await verifyNdjsonGz(file, records.map((r) => r._id));
    expect(verified.ok).toBe(true);
    expect(verified.lines).toBe(200);
  });

  it('verifyNdjsonGz reports a line that is not JSON', async () => {
    const file = path.join(dir, 'bad-line.ndjson.gz');
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from('{"_id":"a"}\nnot json\n')));

    const result = await verifyNdjsonGz(file, ['a', 'b']);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not valid JSON/);
  });

  it('answers a repeated miss from the negative cache', async () => {
    const first = await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'repeat' });
    const second = await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'repeat' });
    expect(first).toBeNull();
    expect(second).toBeNull();
  });

  it('ignores a corrupt manifest.index.json and walks instead', async () => {
    const bucketDir = resolveBucketDir(dir, DEFINITION_ID, '2026-10');
    fs.mkdirSync(path.join(bucketDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'logs', 'indexcorrupt.log.gz'), 'x');
    fs.writeFileSync(path.join(dir, 'manifest.index.json'), '{ not json');

    expect(
      await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'indexcorrupt' }),
    ).toBe(path.join(bucketDir, 'logs', 'indexcorrupt.log.gz'));
  });

  it('reuses a cached bucket manifest for a repeated hit', async () => {
    const bucketDir = resolveBucketDir(dir, DEFINITION_ID, '2026-10');
    fs.mkdirSync(path.join(bucketDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'logs', 'cached.log.gz'), 'x');
    fs.writeFileSync(
      path.join(bucketDir, 'manifest.json'),
      JSON.stringify({ instances: { cached: { p: 1, l: 1, s: 1 } } }),
    );

    const first = await findArchivedLogFile({ archiveRoot: dir, definitionId: DEFINITION_ID, instanceId: 'cached' });
    const second = await findArchivedLogFile({ archiveRoot: dir, definitionId: DEFINITION_ID, instanceId: 'cached' });

    expect(first).toBe(second);
    expect(first).toBe(path.join(bucketDir, 'logs', 'cached.log.gz'));
  });

  // ── BL1 follow-up: the create-then-write race ────────────────────────────
  //
  // `openSync('wx')` + `writeSync` leaves the lock EMPTY for an instant. A second
  // process reading it there used to call it stale, unlink it and take the lock —
  // two holders on the lock that guards a Mongo delete.
  it('never exposes an empty lock, so a racing reader cannot steal it', () => {
    const lockPath = path.join(dir, '.archive.lock');

    const first = acquireFileLock(lockPath, { note: 'holder-A' });
    expect(first.acquired).toBe(true);

    // The file is complete the moment it exists: a reader immediately after the
    // create sees the holder record, not an empty file.
    const raw = fs.readFileSync(lockPath, 'utf8');
    expect(raw.trim().length).toBeGreaterThan(0);
    expect(JSON.parse(raw)).toMatchObject({ pid: process.pid, note: 'holder-A' });

    // And a racing acquisition still refuses.
    expect(acquireFileLock(lockPath, { note: 'holder-B' }).acquired).toBe(false);

    releaseFileLock(lockPath);
  });

  it('does not delete an EMPTY lock that is younger than the write grace', () => {
    const lockPath = path.join(dir, '.archive.lock');
    // Simulate a holder caught between create and write.
    fs.writeFileSync(lockPath, '');
    const now = fs.statSync(lockPath).mtimeMs + 100; // 100ms old

    // Not stale → the acquisition must refuse rather than unlink it.
    expect(isLockStale(null, lockPath, { staleAfterMs: LOCK_STALE_AFTER_MS, now })).toBe(false);
    const result = acquireFileLock(lockPath, {}, { now: () => now });
    expect(result.acquired).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);

    releaseFileLock(lockPath);
  });

  it('DOES recover an empty lock older than the write grace (crash debris)', () => {
    const lockPath = path.join(dir, '.archive.lock');
    fs.writeFileSync(lockPath, '');
    const now = fs.statSync(lockPath).mtimeMs + LOCK_WRITE_GRACE_MS + 1000;

    expect(isLockStale(null, lockPath, { staleAfterMs: LOCK_STALE_AFTER_MS, now })).toBe(true);

    const result = acquireFileLock(lockPath, { note: 'recovered' }, { now: () => now });
    expect(result.acquired).toBe(true);
    releaseFileLock(lockPath);
  });

  it('does not leak a temp file next to the lock', () => {
    const lockPath = path.join(dir, '.archive.lock');
    acquireFileLock(lockPath, { note: 'x' });
    releaseFileLock(lockPath);

    // Only the lock (now released) ever existed; no `.tmp` litter.
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('uses a run lock path at the archive root', () => {
    expect(resolveRunLockPath('/data/workflows/archive')).toBe(
      path.join('/data/workflows/archive', '.archive.lock'),
    );
  });
});

describe('archivePaths edge cases', () => {
  it('names parts at the boundaries', () => {
    expect(partFileName(0)).toBe('instances.ndjson.gz');
    expect(partFileName(1)).toBe('instances.ndjson.gz');
    expect(partFileName(2)).toBe('instances.002.ndjson.gz');
    expect(partFileName(12)).toBe('instances.012.ndjson.gz');
    expect(partFileName(999)).toBe('instances.999.ndjson.gz');
    // Past the width the number simply grows; it must not truncate.
    expect(partFileName(1000)).toBe('instances.1000.ndjson.gz');
  });

  it('falls back to the unknown segment for unparseable definition ids', () => {
    for (const value of ['', '   ', '@1.0.0', 'core.', '.Name@2.0.0']) {
      const parts = parseWorkflowDefinitionId(value);
      expect(parts.nameSpace).toBe(UNKNOWN_SEGMENT);
      expect(parts.name).toBe(UNKNOWN_SEGMENT);
      expect(parts.version).toBeTruthy();
    }
  });

  it('defaults an empty version after a trailing @', () => {
    expect(parseWorkflowDefinitionId('core.Name@')).toEqual({
      nameSpace: 'core',
      name: 'Name',
      version: '1.0.0',
    });
  });

  it('keeps the namespace before the FIRST dot and the version after the LAST @', () => {
    expect(parseWorkflowDefinitionId('kb.Some.Name@1.2.3')).toEqual({
      nameSpace: 'kb',
      name: 'Some.Name',
      version: '1.2.3',
    });
  });

  it('sanitises unsafe characters in a path segment', () => {
    expect(sanitisePathSegment('a/b:c d')).toBe('a_b_c_d');
    expect(sanitisePathSegment('safe.Name-1_0')).toBe('safe.Name-1_0');
  });

  it('builds the live and archived log paths from the same definition id', () => {
    const catalogRoot = path.join('/data', 'workflows', 'catalog');
    expect(resolveDefinitionLogDir(catalogRoot, DEFINITION_ID)).toBe(
      path.join(catalogRoot, 'core', 'DemoWorkflow', '1.0.0', 'logs'),
    );
    expect(resolveLiveLogPath(catalogRoot, DEFINITION_ID, 'run-1')).toBe(
      path.join(catalogRoot, 'core', 'DemoWorkflow', '1.0.0', 'logs', 'run-1.log'),
    );

    const bucketDir = resolveBucketDir('/data/archive', DEFINITION_ID, '2026-10');
    expect(resolveArchivedLogSegmentPath(bucketDir, 'run-1', 0)).toBe(
      path.join(bucketDir, 'logs', 'run-1.log.gz'),
    );
    expect(resolveArchivedLogSegmentPath(bucketDir, 'run-1', 2)).toBe(
      path.join(bucketDir, 'logs', 'run-1.2.log.gz'),
    );
    // The segment-0 helper must agree with the explicit call.
    expect(resolveArchivedLogPath(bucketDir, 'run-1')).toBe(
      resolveArchivedLogSegmentPath(bucketDir, 'run-1', 0),
    );
  });

  it('names buckets from the cutoff in UTC', () => {
    expect(bucketNameForCutoff(new Date('2026-01-01T00:00:00.000Z'))).toBe('2026-01');
    expect(bucketNameForCutoff(new Date('2026-12-31T23:59:59.000Z'))).toBe('2026-12');
  });
});

describe('logResolution: URL assembly (N3)', () => {
  let dataRoot: string;

  beforeEach(() => {
    clearArchiveLookupCaches();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-url-'));
  });

  afterEach(() => {
    clearArchiveLookupCaches();
    removeTree(dataRoot);
  });

  it('returns a POSIX path relative to the served root', () => {
    const archiveRoot = path.join(dataRoot, 'workflows', 'archive');
    const file = path.join(archiveRoot, 'core', 'A', '1.0.0', '2026-10', 'logs', 'run.log.gz');

    expect(toCdnRelativePath(dataRoot, file)).toBe(
      'workflows/archive/core/A/1.0.0/2026-10/logs/run.log.gz',
    );
  });

  it('refuses a file outside the served root (a URL for it would 404)', () => {
    const outside = path.join(path.dirname(dataRoot), 'elsewhere', 'run.log.gz');
    expect(toCdnRelativePath(dataRoot, outside)).toBeNull();
  });

  it('returns null for degenerate inputs', () => {
    expect(toCdnRelativePath('', '/x/y.log.gz')).toBeNull();
    expect(toCdnRelativePath(dataRoot, '')).toBeNull();
    // The root itself is not a file to serve.
    expect(toCdnRelativePath(dataRoot, dataRoot)).toBeNull();
  });

  it('surfaces the bucket on an archived answer (N2)', async () => {
    const bucketDir = resolveBucketDir(
      path.join(dataRoot, 'workflows', 'archive'),
      DEFINITION_ID,
      '2026-10',
    );
    fs.mkdirSync(path.join(bucketDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'logs', 'run-9.log.gz'), 'x');

    const target = await resolveInstanceLogTarget({
      dataRoot,
      instanceId: 'run-9',
      definitionId: DEFINITION_ID,
    });

    expect(target.status).toBe('archived');
    expect(target.bucket).toBe('2026-10');
  });

  it('reports missing for an empty instance id', async () => {
    const target = await resolveInstanceLogTarget({ dataRoot, instanceId: '' });
    expect(target).toEqual({ status: 'missing', path: null });
  });

  it('builds a URL-shaped path the CDN route will accept', () => {
    const archived = path.join(
      dataRoot, 'workflows', 'archive', 'core', 'A', '1.0.0', '2026-10', 'logs', 'run.log.gz',
    );
    const relative = toCdnRelativePath(dataRoot, archived);

    // What the resolver mints: `${CDN_ROOT}/${relPath}?...`. It must be a
    // /workflows/archive path and must not start with '..'.
    expect(relative).toBeTruthy();
    expect(relative as string).not.toMatch(/^\.\./);
    expect(`/cdn/${relative}`).toMatch(/^\/cdn\/workflows\/archive\/.+\.log\.gz$/);
  });

  it('resolves the bucket for a run whose definition is unknown', async () => {
    const bucketDir = resolveBucketDir(
      path.join(dataRoot, 'workflows', 'archive'),
      DEFINITION_ID,
      '2026-11',
    );
    fs.mkdirSync(path.join(bucketDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(bucketDir, 'logs', 'orphan.log.gz'), 'x');

    const target = await resolveInstanceLogTarget({
      dataRoot,
      instanceId: 'orphan',
      definitionId: null,
    });

    expect(target).toMatchObject({ status: 'archived', bucket: '2026-11' });
  });
});

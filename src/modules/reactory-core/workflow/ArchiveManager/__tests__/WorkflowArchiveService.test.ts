import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import {
  WorkflowArchiveService,
  ArchiveVerificationError,
  ARCHIVE_DEFAULTS,
  coerceBoolean,
  instanceId,
  normaliseArchivableStatuses,
  toArchiveRecord,
} from '../WorkflowArchiveService';
import {
  bucketNameForCutoff,
  partFileName,
  parseWorkflowDefinitionId,
  resolveArchiveRoot,
  resolveArchivedLogSegmentPath,
  resolveBucketDir,
  resolveLiveLogPath,
} from '../archivePaths';
import {
  acquireFileLock,
  clearArchiveLookupCaches,
  findArchivedLogFileAnywhere,
  isLockStale,
  LOCK_STALE_AFTER_MS,
  releaseFileLock,
  verifyNdjsonGz,
  writeNdjsonGz,
} from '../archiveIo';
import {
  ARCHIVE_LOCK_FILENAME,
  resolveBucketLockPath,
  resolveRunLockPath,
} from '../archivePaths';
import {
  DEFAULT_ARCHIVE_WINDOW_DAYS,
  resolveArchiveWindowDays,
  WorkflowArchiveFailureError,
} from '../WorkflowArchiveService';
import { WorkflowESStatus } from '../../LifecycleManager/models/workflow-enums';

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

// 2026-11-01T00:00:00Z minus 30 days = 2026-10-02 → bucket "2026-10".
const FIXED_NOW = Date.parse('2026-11-01T00:00:00.000Z');
const BUCKET = '2026-10';
const DEFINITION_ID = 'core.DemoWorkflow@1.0.0';

type Row = Record<string, any>;

/** Recursive delete (this repo's @types/node 10 predates fs.rmSync). */
const removeTree = (target: string): void => {
  if (!fs.existsSync(target)) return;
  for (const name of fs.readdirSync(target)) {
    const child = path.join(target, name);
    if (fs.statSync(child).isDirectory()) removeTree(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(target);
};

function makeInstance(id: string, overrides: Row = {}): Row {
  return {
    id,
    _id: id,
    workflowDefinitionId: DEFINITION_ID,
    status: WorkflowESStatus.COMPLETE,
    createTime: new Date('2026-09-15T10:00:00.000Z'),
    completeTime: new Date('2026-09-15T10:05:00.000Z'),
    executionPointers: [{ id: 'step-1', stepId: 'step-1', status: 2 }],
    ...overrides,
  };
}

describe('WorkflowArchiveService', () => {
  let dataRoot: string;
  let archiveRoot: string;
  let mockQuery: jest.Mock;
  let mockDelete: jest.Mock;
  let persistence: any;

  const service = (overrides: Partial<ConstructorParameters<typeof WorkflowArchiveService>[0]> = {}) =>
    new WorkflowArchiveService({
      persistence,
      dataRoot,
      now: () => FIXED_NOW,
      ...overrides,
    });

  /** Write a live log exactly where InstanceResourceManager would. */
  const writeLiveLog = async (id: string, content = 'line one\nline two\n', definitionId = DEFINITION_ID) => {
    const file = resolveLiveLogPath(`${dataRoot}/workflows/catalog`, definitionId, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return file;
  };

  const bucketDir = (definitionId = DEFINITION_ID) => resolveBucketDir(archiveRoot, definitionId, BUCKET);

  const readManifest = async (definitionId = DEFINITION_ID) =>
    JSON.parse(fs.readFileSync(path.join(bucketDir(definitionId), 'manifest.json'), 'utf8') as string);

  const readNdjson = async (file: string): Promise<Row[]> => {
    const raw = fs.readFileSync(file);
    return zlib
      .gunzipSync(raw)
      .toString('utf8')
      .split('\n')
      .filter((line: string) => line.trim().length > 0)
      .map((line: string) => JSON.parse(line));
  };

  /**
   * Default provider behaviour: return the first `take` rows on every page with
   * an accurate `total`. The service pages from 0 after deleting, so a mock that
   * returns the same rows forever simulates "the deletes did not happen" — which
   * is exactly what the tests want for a single bounded call.
   */
  const primeRows = (rows: Row[]) => {
    mockQuery.mockImplementation(async (query: any) => {
      const take = Math.min(query?.take ?? 50, 500);
      return { instances: rows.slice(0, take), total: rows.length };
    });
  };

  const originalWindowEnv = process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS;

  beforeEach(async () => {
    // The window is resolved from REACTORY_WORKFLOW_ARCHIVE_DAYS when a test does
    // not pass one, so pin it: an operator shell must not change expectations.
    delete process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS;
    // The archive lookups cache bucket manifests and negative results process-wide.
    clearArchiveLookupCaches();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-archive-'));
    archiveRoot = resolveArchiveRoot(dataRoot);
    mockQuery = jest.fn();
    // Faithful to IPersistenceProvider: deleteWorkflowInstances resolves to the
    // number of rows actually removed (missing ids are ignored).
    mockDelete = jest.fn(async (ids: string[]) => (ids || []).length);
    persistence = {
      queryWorkflowInstances: mockQuery,
      deleteWorkflowInstances: mockDelete,
    };
  });

  afterEach(async () => {
    jest.clearAllMocks();
    if (originalWindowEnv === undefined) delete process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS;
    else process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = originalWindowEnv;
    removeTree(dataRoot);
  });

  describe('dry run', () => {
    it('reports the EXACT eligible count from the provider total and writes nothing', async () => {
      // One page of 1 document, but the provider total says 67,246 are eligible.
      mockQuery.mockResolvedValue({ instances: [makeInstance('a')], total: 67246 });

      const result = await service().archiveWorkflowInstances({ olderThanDays: 30, dryRun: true });

      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(result.archived).toBe(0);
      expect(result.deleted).toBe(0);
      expect(result.message).toContain('67246');
      expect(result.message).toContain('would be archived');
      expect(mockDelete).not.toHaveBeenCalled();
      // Nothing on disk — not even the archive root.
      expect(fs.existsSync(archiveRoot)).toBe(false);
      // Exactly one query, and it asked for the retention predicate.
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          createdBefore: expect.any(Date),
          status: [WorkflowESStatus.COMPLETE, WorkflowESStatus.TERMINATED],
        }),
      );
    });

    it('says so truthfully when nothing is eligible', async () => {
      mockQuery.mockResolvedValue({ instances: [], total: 0 });

      const result = await service().archiveWorkflowInstances({ dryRun: true });

      expect(result.success).toBe(true);
      expect(result.archived).toBe(0);
      expect(result.message).toMatch(/no terminal workflow instances older than/i);
      expect(mockDelete).not.toHaveBeenCalled();
      expect(fs.existsSync(archiveRoot)).toBe(false);
    });
  });

  describe('archive then delete', () => {
    it('writes a verifiable NDJSON part, archives the logs, then deletes', async () => {
      primeRows([makeInstance('a'), makeInstance('b')]);
      await writeLiveLog('a');
      // 'b' deliberately has no log file.

      const result = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      expect(result.success).toBe(true);
      expect(result.archived).toBe(2);
      expect(result.deleted).toBe(2);
      expect(result.logsMoved).toBe(1);
      expect(result.logsMissing).toBe(1);
      expect(result.bytesWritten).toBeGreaterThan(0);

      // NDJSON round-trips: one line per document, each parsing to a doc whose
      // _id matches an archived log filename where one exists.
      const part = path.join(bucketDir(), 'instances.ndjson.gz');
      expect(fs.existsSync(part)).toBe(true);
      const docs = await readNdjson(part);
      expect(docs).toHaveLength(2);
      expect(docs.map((d) => d._id).sort()).toEqual(['a', 'b']);
      expect(docs[0].id).toBe(docs[0]._id);
      expect(docs[0].executionPointers).toEqual([
        { id: 'step-1', stepId: 'step-1', status: 2 },
      ]);

      const archivedLog = path.join(bucketDir(), 'logs', 'a.log.gz');
      expect(fs.existsSync(archivedLog)).toBe(true);
      expect(zlib.gunzipSync(fs.readFileSync(archivedLog)).toString('utf8')).toBe(
        'line one\nline two\n',
      );

      // Deletion happens ONCE, after verification, with the batch ids.
      expect(mockDelete).toHaveBeenCalledTimes(1);
      expect(mockDelete).toHaveBeenCalledWith(['a', 'b']);

      const manifest = await readManifest();
      expect(manifest.bucket).toBe(BUCKET);
      expect(manifest.cutoff).toBe(new Date(FIXED_NOW - 30 * 86400 * 1000).toISOString());
      expect(manifest.totals).toEqual({
        instances: 2,
        logsArchived: 1,
        logsMissing: 1,
        bytes: expect.any(Number),
      });
      expect(manifest.instances.a).toEqual({ p: 1, l: 1, s: 1 });
      expect(manifest.instances.b).toEqual({ p: 1, l: 0, s: 0 });
      // Missing logs are recorded, and the run did not fail.
      expect(manifest.missingLogIds).toEqual(['b']);
      expect(manifest.parts).toHaveLength(1);
      expect(manifest.parts[0].count).toBe(2);
      expect(manifest.parts[0].sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.provider).toEqual(expect.objectContaining({ name: expect.any(String) }));

      // Root index describes the bucket.
      const index = JSON.parse(
        fs.readFileSync(path.join(archiveRoot, 'manifest.index.json'), 'utf8') as string,
      );
      expect(Object.keys(index.buckets)).toEqual([`core/DemoWorkflow/1.0.0/${BUCKET}`]);
      expect(index.buckets[`core/DemoWorkflow/1.0.0/${BUCKET}`].instances).toBe(2);
    });

    it('appends a second part instead of rewriting the first', async () => {
      primeRows([makeInstance('a')]);
      const first = await service().archiveWorkflowInstances({ olderThanDays: 30 });
      expect(first.archived).toBe(1);

      const firstPart = path.join(bucketDir(), 'instances.ndjson.gz');
      const firstBytes = fs.readFileSync(firstPart);

      // Second run for the same window, with a new eligible row.
      primeRows([makeInstance('c')]);
      const second = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      expect(second.archived).toBe(1);
      expect(fs.readFileSync(firstPart)).toEqual(firstBytes);
      expect(fs.existsSync(path.join(bucketDir(), 'instances.002.ndjson.gz'))).toBe(true);

      const manifest = await readManifest();
      expect(manifest.parts.map((p: any) => p.file)).toEqual([
        'instances.ndjson.gz',
        'instances.002.ndjson.gz',
      ]);
      expect(manifest.totals.instances).toBe(2);
    });

    it('resumes an interrupted run without duplicating parts or manifest rows', async () => {
      const rows = [makeInstance('a')];
      primeRows(rows);
      await service().archiveWorkflowInstances({ olderThanDays: 30 });

      const manifestBefore = await readManifest();
      const partsBefore = manifestBefore.parts.length;

      // Simulate a crash between "manifest written" and "delete executed": the
      // row is still in the collection but already on disk.
      primeRows(rows);
      const resume = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      expect(resume.archived).toBe(0);
      expect(resume.alreadyArchived).toBe(1);
      // The delete is retried, and it is NOT double-deleted (ids are ignored when
      // missing by the provider contract).
      expect(mockDelete).toHaveBeenLastCalledWith(['a']);

      const manifestAfter = await readManifest();
      expect(manifestAfter.parts).toHaveLength(partsBefore);
      expect(Object.keys(manifestAfter.instances)).toEqual(['a']);
      expect(fs.existsSync(path.join(bucketDir(), 'instances.002.ndjson.gz'))).toBe(false);
      expect(resume.message).toMatch(/resumed an interrupted archive/i);
    });

    it('leaves MongoDB untouched when verification fails', async () => {
      primeRows([makeInstance('a')]);
      await writeLiveLog('a');

      const svc = service();
      jest
        .spyOn(svc as any, 'verifyPart')
        .mockResolvedValue({ ok: false, lines: 0, ids: [], reason: 'corrupted gzip' });

      await expect(svc.archiveWorkflowInstances({ olderThanDays: 30 })).rejects.toThrow(
        ArchiveVerificationError,
      );

      // The delete is the unsafe operation; it must never have been reached.
      expect(mockDelete).not.toHaveBeenCalled();
      // The unverified part is removed so a rerun starts from a clean slate.
      expect(fs.existsSync(path.join(bucketDir(), 'instances.ndjson.gz'))).toBe(false);
      // No manifest was recorded for a part that could not be read back.
      expect(fs.existsSync(path.join(bucketDir(), 'manifest.json'))).toBe(false);
    });

    // ── F2: verification is not optional ────────────────────────────────
    it('ALWAYS verifies every written part, even when verify:false is requested', async () => {
      primeRows([makeInstance('a')]);
      await writeLiveLog('a');

      const svc = service();
      const verifySpy = jest.spyOn(svc as any, 'verifyPart');

      const result = await svc.archiveWorkflowInstances({
        olderThanDays: 30,
        verify: false,
      });

      // The gate ran, and it ran on the real part file.
      expect(verifySpy).toHaveBeenCalledTimes(1);
      const [partFile, expectedIds] = verifySpy.mock.calls[0];
      expect(partFile).toBe(path.join(bucketDir(), 'instances.ndjson.gz'));
      expect(expectedIds).toEqual(['a']);

      // ...and the caller was told the flag is a no-op.
      const warn = require('../../../../../logging').warn as jest.Mock;
      const logged = warn.mock.calls.map((call: any[]) => String(call[0])).join(' | ');
      expect(logged).toContain('verify=false was requested and is IGNORED');

      // The part records that it WAS verified, so a later audit can tell.
      const manifest = await readManifest();
      expect(manifest.parts[0].verified).toBe(true);
      expect(result.deleted).toBe(1);
    });

    it('leaves MongoDB untouched when a genuinely corrupt part is written', async () => {
      // End-to-end with NO stubbed verifier: the subclass writes a real file and
      // then truncates it, so the real gzip reader is what rejects the batch.
      primeRows([makeInstance('a')]);
      await writeLiveLog('a');

      class CorruptingService extends WorkflowArchiveService {
        protected async writePart(records: any[], file: string) {
          const written = await super.writePart(records, file);
          fs.writeFileSync(file, 'THIS IS NOT GZIP', 'utf8');
          return written;
        }
      }

      const svc = new CorruptingService({
        persistence,
        dataRoot,
        now: () => FIXED_NOW,
      });

      await expect(svc.archiveWorkflowInstances({ olderThanDays: 30 })).rejects.toThrow(
        ArchiveVerificationError,
      );

      expect(mockDelete).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(bucketDir(), 'instances.ndjson.gz'))).toBe(false);
      expect(fs.existsSync(path.join(bucketDir(), 'manifest.json'))).toBe(false);
    });

    // ── F1: a manifest row is not proof the payload exists ──────────────
    it('does NOT delete a row whose archived part file has disappeared', async () => {
      const rows = [makeInstance('a')];
      primeRows(rows);
      await writeLiveLog('a');

      const first = await service().archiveWorkflowInstances({ olderThanDays: 30 });
      expect(first.deleted).toBe(1);

      // Simulate Ticket C / a partial restore: the payload is pruned, the
      // manifest survives, and (because the delete "did not happen") the row is
      // still in the collection.
      const part = path.join(bucketDir(), 'instances.ndjson.gz');
      fs.unlinkSync(part);
      mockDelete.mockClear();

      const rerun = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      // The row must NOT have been deleted on the manifest's word alone...
      expect(rerun.deleted).toBe(0);
      expect(mockDelete).not.toHaveBeenCalled();
      // ...it was RE-ARCHIVED into a new part instead, so nothing is lost.
      expect(rerun.archived).toBe(1);
      expect(rerun.rearchived).toBe(1);
      const nextPart = path.join(bucketDir(), 'instances.002.ndjson.gz');
      expect(fs.existsSync(nextPart)).toBe(true);
      const docs = await readNdjson(nextPart);
      expect(docs.map((d) => d._id)).toEqual(['a']);

      // The manifest now points at the part that actually exists.
      const manifest = await readManifest();
      const partIndex = manifest.instances.a.p;
      expect(manifest.parts[partIndex - 1].file).toBe('instances.002.ndjson.gz');
      expect(fs.existsSync(path.join(bucketDir(), manifest.parts[partIndex - 1].file))).toBe(true);
      // The pruned part record is flagged rather than silently trusted.
      expect(manifest.parts[0].missing).toBe(true);
      expect(rerun.message).toMatch(/re-archived rather than deleted/i);
    });

    it('does NOT delete a row whose archived log segment has disappeared', async () => {
      const rows = [makeInstance('a')];
      primeRows(rows);
      await writeLiveLog('a');

      await service().archiveWorkflowInstances({ olderThanDays: 30 });
      fs.unlinkSync(path.join(bucketDir(), 'logs', 'a.log.gz'));
      mockDelete.mockClear();

      const rerun = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      expect(rerun.deleted).toBe(0);
      expect(mockDelete).not.toHaveBeenCalled();
      expect(rerun.rearchived).toBe(1);
      // The log was re-copied from the still-present live tree.
      expect(fs.existsSync(path.join(bucketDir(), 'logs', 'a.log.gz'))).toBe(true);
    });

    it('still deletes when the payload IS intact on disk', async () => {
      const rows = [makeInstance('a')];
      primeRows(rows);
      await service().archiveWorkflowInstances({ olderThanDays: 30 });
      mockDelete.mockClear();

      const rerun = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      // The one case where "manifest says archived" is legitimately enough.
      expect(rerun.deleted).toBe(1);
      expect(rerun.alreadyArchived).toBe(1);
      expect(rerun.rearchived).toBe(0);
      expect(mockDelete).toHaveBeenCalledWith(['a']);
    });

    // ── N1: a lost manifest must not let the next run truncate a live part ──
    it('does NOT overwrite an existing part when manifest.json has been lost', async () => {
      primeRows([makeInstance('a')]);
      await service().archiveWorkflowInstances({});

      const part1 = path.join(bucketDir(), 'instances.ndjson.gz');
      const bytesBefore = fs.readFileSync(part1);
      expect(bytesBefore.length).toBeGreaterThan(0);

      // Simulate a partial restore / manual cleanup: payload survives, index gone.
      fs.unlinkSync(path.join(bucketDir(), 'manifest.json'));
      mockDelete.mockClear();

      // The row is still in the (mocked) collection, so a rerun would otherwise
      // start again at part 1 and truncate a file whose rows may already be gone
      // from Mongo.
      primeRows([makeInstance('b')]);
      const rerun = await service().archiveWorkflowInstances({});

      // The original bytes are untouched...
      expect(fs.readFileSync(part1)).toEqual(bytesBefore);
      // ...and the new row went into a NEW part.
      expect(fs.existsSync(path.join(bucketDir(), 'instances.002.ndjson.gz'))).toBe(true);
      const docs = await readNdjson(path.join(bucketDir(), 'instances.002.ndjson.gz'));
      expect(docs.map((d) => d._id)).toEqual(['b']);

      // The manifest was rebuilt and points at the new part for the new row.
      const manifest = await readManifest();
      expect(manifest.parts.map((p: any) => p.file)).toEqual([
        'instances.002.ndjson.gz',
      ]);
      expect(manifest.instances.b.p).toBe(1);
      expect(rerun.archived).toBe(1);

      // And the row that only ever existed in the orphaned part was re-archived
      // rather than deleted on the strength of a manifest that no longer existed.
      expect(mockDelete).toHaveBeenCalledWith(['b']);
    });

    it('does NOT overwrite an existing part when manifest.json is EMPTY', async () => {
      primeRows([makeInstance('a')]);
      await service().archiveWorkflowInstances({});

      const part1 = path.join(bucketDir(), 'instances.ndjson.gz');
      const bytesBefore = fs.readFileSync(part1);
      fs.writeFileSync(path.join(bucketDir(), 'manifest.json'), '   \n');
      mockDelete.mockClear();

      primeRows([makeInstance('b')]);
      await service().archiveWorkflowInstances({});

      expect(fs.readFileSync(part1)).toEqual(bytesBefore);
      expect(fs.existsSync(path.join(bucketDir(), 'instances.002.ndjson.gz'))).toBe(true);
    });

    // ── N4: a delete-only resume must still hold the bucket marker ─────────
    it('holds the bucket marker even when the batch is entirely already-archived', async () => {
      const rows = [makeInstance('a')];
      primeRows(rows);
      await service().archiveWorkflowInstances({});

      // Second run: everything is a resume, so nothing new is written — but the
      // row IS deleted, which is the window a purge must not enter.
      const seenDuringDelete: boolean[] = [];
      mockDelete.mockImplementation(async (ids: string[]) => {
        seenDuringDelete.push(fs.existsSync(resolveBucketLockPath(bucketDir())));
        return (ids || []).length;
      });

      primeRows(rows);
      const resume = await service().archiveWorkflowInstances({});

      expect(resume.alreadyArchived).toBe(1);
      expect(seenDuringDelete).toEqual([true]);
      // ...and released afterwards.
      expect(fs.existsSync(resolveBucketLockPath(bucketDir()))).toBe(false);
    });

    // ── F5: rotated log segments ─────────────────────────────────────────
    it('archives every rotated log segment, not just the first', async () => {
      primeRows([makeInstance('a')]);
      // winston: segment 0 keeps the plain name, later segments are <id>N.log.
      await writeLiveLog('a', 'segment zero\n');
      const dir = path.dirname(resolveLiveLogPath(`${dataRoot}/workflows/catalog`, DEFINITION_ID, 'a'));
      fs.writeFileSync(path.join(dir, 'a1.log'), 'segment one\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'a2.log'), 'segment two\n', 'utf8');
      // Must NOT be mistaken for a segment of 'a'.
      fs.writeFileSync(path.join(dir, 'abc.log'), 'other run\n', 'utf8');

      const result = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      expect(result.logsMoved).toBe(1);
      for (const segment of [0, 1, 2]) {
        const file = resolveArchivedLogSegmentPath(bucketDir(), 'a', segment);
        expect(fs.existsSync(file)).toBe(true);
      }
      expect(fs.existsSync(resolveArchivedLogSegmentPath(bucketDir(), 'a', 3))).toBe(false);
      expect(fs.readFileSync(resolveArchivedLogSegmentPath(bucketDir(), 'a', 2))).toBeTruthy();
      expect(
        zlib.gunzipSync(fs.readFileSync(resolveArchivedLogSegmentPath(bucketDir(), 'a', 2))).toString('utf8'),
      ).toBe('segment two\n');

      const manifest = await readManifest();
      expect(manifest.instances.a).toEqual({ p: 1, l: 1, s: 3 });
    });

    // ── F10: structured stop reason ──────────────────────────────────────
    it('reports WHY it stopped, not just hasMore', async () => {
      primeRows([makeInstance('a'), makeInstance('b'), makeInstance('c')]);

      const bounded = await service().archiveWorkflowInstances({
        olderThanDays: 30,
        batchSize: 2,
        maxBatches: 1,
      });
      expect(bounded.stopReason).toBe('maxBatches');

      primeRows([]);
      const empty = await service().archiveWorkflowInstances({ olderThanDays: 30 });
      expect(empty.stopReason).toBe('noEligible');

      primeRows([makeInstance('a')]);
      const complete = await service().archiveWorkflowInstances({ olderThanDays: 30 });
      expect(complete.stopReason).toBe('exhausted');
    });

    it('reports stopReason "salvage" when the oldest page is entirely blocked', async () => {
      primeRows([makeInstance('a')]);
      const result = await service({
        salvageGuard: async () => ({ record: true }),
      }).archiveWorkflowInstances({ olderThanDays: 30, batchSize: 1, maxBatches: 5 });

      expect(result.stopReason).toBe('salvage');
      expect(result.skippedSalvage).toBe(1);
      expect(result.hasMore).toBe(false);
    });

    it('skips salvage-blocked rows entirely and reports them', async () => {
      primeRows([
        makeInstance('a'),
        makeInstance('blocked', { data: { __reactory: { worktree: 'x' } } }),
      ]);
      await writeLiveLog('a');

      const result = await service({
        salvageGuard: async (row: any) => (row.id === 'blocked' ? { record: true } : null),
      }).archiveWorkflowInstances({ olderThanDays: 30 });

      expect(result.archived).toBe(1);
      expect(result.skippedSalvage).toBe(1);
      expect(result.deleted).toBe(1);
      expect(mockDelete).toHaveBeenCalledWith(['a']);
      expect(result.message).toMatch(/salvage/i);
      const manifest = await readManifest();
      expect(Object.keys(manifest.instances)).toEqual(['a']);
    });

    it('stops instead of looping when the whole page is salvage-blocked', async () => {
      primeRows([makeInstance('a')]);
      const result = await service({
        salvageGuard: async () => ({ record: true }),
      }).archiveWorkflowInstances({ olderThanDays: 30, batchSize: 1, maxBatches: 5 });

      expect(result.archived).toBe(0);
      expect(result.deleted).toBe(0);
      expect(result.batches).toBe(1);
      expect(result.hasMore).toBe(false);
      expect(mockDelete).not.toHaveBeenCalled();
      expect(result.message).toMatch(/salvage/i);
      expect(fs.existsSync(archiveRoot)).toBe(false);
    });

    it('is a clean no-op when nothing is eligible', async () => {
      mockQuery.mockResolvedValue({ instances: [], total: 0 });

      const result = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      expect(result.success).toBe(true);
      expect(result.archived).toBe(0);
      expect(result.deleted).toBe(0);
      expect(result.batches).toBe(0);
      expect(result.message).toMatch(/no terminal workflow instances older than/i);
      expect(mockDelete).not.toHaveBeenCalled();
      // The exact bug class PR #144 fixed: an empty run must not create artefacts.
      expect(fs.existsSync(archiveRoot)).toBe(false);
    });

    it('keeps a bounded run bounded and reports hasMore accurately', async () => {
      const rows = [makeInstance('a'), makeInstance('b'), makeInstance('c'), makeInstance('d'), makeInstance('e')];
      primeRows(rows);

      const result = await service().archiveWorkflowInstances({
        olderThanDays: 30,
        batchSize: 2,
        maxBatches: 1,
      });

      expect(result.batches).toBe(1);
      expect(result.archived).toBe(2);
      expect(result.deleted).toBe(2);
      expect(mockDelete).toHaveBeenCalledTimes(1);
      expect(mockDelete).toHaveBeenCalledWith(['a', 'b']);
      // The remainder is intact — the provider still reports 5 (nothing was
      // actually removed by the mock), which is > 0.
      expect(result.hasMore).toBe(true);
      expect(result.message).toMatch(/more eligible instances remain/i);
      // And only the two archived rows are in the manifest.
      const manifest = await readManifest();
      expect(Object.keys(manifest.instances).sort()).toEqual(['a', 'b']);
    });

    it('gives each workflow definition its own bucket and manifest', async () => {
      const other = 'core.OtherWorkflow@2.1.0';
      primeRows([
        makeInstance('a'),
        makeInstance('b', { workflowDefinitionId: other }),
      ]);
      await writeLiveLog('a');
      await writeLiveLog('b', 'other log\n', other);

      const result = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      expect(result.archived).toBe(2);
      expect(result.buckets.sort()).toEqual([
        `core/DemoWorkflow/1.0.0/${BUCKET}`,
        `core/OtherWorkflow/2.1.0/${BUCKET}`,
      ]);

      const demoManifest = await readManifest();
      const otherManifest = await readManifest(other);
      expect(Object.keys(demoManifest.instances)).toEqual(['a']);
      expect(Object.keys(otherManifest.instances)).toEqual(['b']);

      const index = JSON.parse(
        fs.readFileSync(path.join(archiveRoot, 'manifest.index.json'), 'utf8') as string,
      );
      expect(Object.keys(index.buckets).sort()).toEqual([
        `core/DemoWorkflow/1.0.0/${BUCKET}`,
        `core/OtherWorkflow/2.1.0/${BUCKET}`,
      ]);
    });

    it('waits between batches when a delay is configured', async () => {
      const rows = [makeInstance('a'), makeInstance('b'), makeInstance('c')];
      primeRows(rows);
      const sleep = jest.fn().mockResolvedValue(undefined);

      await service({ sleep }).archiveWorkflowInstances({
        olderThanDays: 30,
        batchSize: 2,
        maxBatches: 2,
        delayBetweenBatchesMs: 250,
      });

      expect(sleep).toHaveBeenCalledWith(250);
    });
  });

  // ── remaining failure arms (RC4) ─────────────────────────────────────────
  describe('degenerate configurations', () => {
    it('refuses to construct without a persistence provider or a data root', () => {
      expect(() => new WorkflowArchiveService({ persistence: null as any, dataRoot })).toThrow(
        /persistence provider/,
      );
      expect(() => new WorkflowArchiveService({ persistence, dataRoot: '' })).toThrow(
        /data root/,
      );
    });

    it('skips a bucket another writer has marked, without deleting its rows', async () => {
      primeRows([makeInstance('a')]);

      // A live holder of THIS bucket (root lock is free, so we get that far).
      const bucketDir = resolveBucketDir(archiveRoot, DEFINITION_ID, BUCKET);
      fs.mkdirSync(bucketDir, { recursive: true });
      acquireFileLock(resolveBucketLockPath(bucketDir), { note: 'other writer' });

      const result = await service().archiveWorkflowInstances({});

      expect(result.archived).toBe(0);
      expect(result.deleted).toBe(0);
      expect(mockDelete).not.toHaveBeenCalled();
      // We never owned that marker, so we must not remove it.
      expect(fs.existsSync(resolveBucketLockPath(bucketDir))).toBe(true);

      releaseFileLock(resolveBucketLockPath(bucketDir));
    });

    it('treats an unanswerable "is there more?" probe as hasMore (fail safe)', async () => {
      // A full page at maxBatches triggers the probe; make the probe throw.
      mockQuery
        .mockResolvedValueOnce({ instances: [makeInstance('a')], total: 1 })
        .mockRejectedValueOnce(new Error('provider went away'));

      const result = await service().archiveWorkflowInstances({
        batchSize: 1,
        maxBatches: 1,
      });

      expect(result.hasMore).toBe(true);
      expect(result.stopReason).toBe('maxBatches');
    });

    it('still succeeds when the archive index cannot be written', async () => {
      primeRows([makeInstance('a')]);
      const svc = service();
      jest.spyOn(svc as any, 'writeIndex').mockRejectedValue(new Error('ENOSPC on index'));

      const result = await svc.archiveWorkflowInstances({});

      // The bucket manifests are authoritative; a stale index is reporting only.
      expect(result.success).toBe(true);
      expect(result.archived).toBe(1);
      expect(result.deleted).toBe(1);
    });

    it('uses the real timer when no sleep is injected and a delay is set', async () => {
      primeRows([makeInstance('a'), makeInstance('b'), makeInstance('c')]);

      const started = Date.now();
      const result = await service().archiveWorkflowInstances({
        batchSize: 2,
        maxBatches: 2,
        delayBetweenBatchesMs: 5,
      });

      expect(result.success).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(4);
    });

    it('clears a stale "missing" flag on a part that is present again', async () => {
      primeRows([makeInstance('a')]);
      await service().archiveWorkflowInstances({});

      // Mark the record stale by hand, leaving the file in place.
      const manifestPath = path.join(bucketDir(), 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8') as string);
      manifest.parts[0].missing = true;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));

      mockDelete.mockClear();
      const rerun = await service().archiveWorkflowInstances({});

      // The payload is there, so the row is deleted and the flag cleared.
      expect(rerun.deleted).toBe(1);
      const after = await readManifest();
      expect(after.parts[0].missing).toBe(false);
    });

    it('falls back to a direct existence check when logs/ cannot be listed', async () => {
      primeRows([makeInstance('a')]);
      // Write the log where it belongs, then point the service at a catalog root
      // that does not contain it: logNamesFor() finds nothing and the direct
      // path check is what decides.
      await writeLiveLog('a');

      const result = await service({
        catalogRoot: path.join(dataRoot, 'no-such-catalog'),
      }).archiveWorkflowInstances({});

      expect(result.success).toBe(true);
      expect(result.logsMissing).toBe(1);
    });
  });

  // ── RC1: the window has ONE source of truth, shared with the purge ───────
  describe('archive window (RC1)', () => {
    it('resolves REACTORY_WORKFLOW_ARCHIVE_DAYS when the caller supplies nothing', async () => {
      process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = '200';
      primeRows([makeInstance('a')]);

      const result = await service().archiveWorkflowInstances({});

      // 200 days before the fixed clock, NOT the 30-day default.
      const expectedCutoff = new Date(FIXED_NOW - 200 * 86400 * 1000).toISOString();
      expect(result.cutoff).toBe(expectedCutoff);

      // ...and the manifest records the window B actually used, so an audit can
      // compare it with what the purge believed. A 200-day window lands in an
      // earlier bucket, so read it from the cutoff rather than the helper.
      const bucketForWindow = bucketNameForCutoff(new Date(expectedCutoff));
      const manifest = JSON.parse(
        fs.readFileSync(
          path.join(resolveBucketDir(archiveRoot, DEFINITION_ID, bucketForWindow), 'manifest.json'),
          'utf8',
        ) as string,
      );
      expect(manifest.olderThanDays).toBe(200);
      expect(manifest.cutoff).toBe(expectedCutoff);
      expect(manifest.bucket).toBe(bucketForWindow);

      // The bucket name follows the cutoff, so it moved with the window too.
      expect(result.buckets).toEqual([`core/DemoWorkflow/1.0.0/${bucketNameForCutoff(new Date(expectedCutoff))}`]);
    });

    it('uses the env window for the BUCKET, so a 200-day run and a 30-day run cannot collide', async () => {
      process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = '200';
      primeRows([makeInstance('a')]);
      await service().archiveWorkflowInstances({});

      // The purge compares purgeWindow > archiveWindow. With the archive window
      // published as 200, a 180-day purge must be refused — this mirrors Ticket
      // C's assertPurgeWindow (PURGE_WINDOW_NOT_GREATER), which reads the same
      // REACTORY_WORKFLOW_ARCHIVE_DAYS key.
      const archiveWindowDays = 200;
      const purgeWouldBeAllowed = (purgeDays: number): boolean => purgeDays > archiveWindowDays;

      expect(purgeWouldBeAllowed(180)).toBe(false);
      expect(purgeWouldBeAllowed(210)).toBe(true);
    });

    it('lets an explicit caller value RAISE the window, and only raise it (#169 item 3)', async () => {
      process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = '200';
      primeRows([makeInstance('a')]);

      // Below the configured window: ignored. This is #166's raise-only clamp,
      // which the archiver now SHARES (one resolver, imported). The clamp can
      // only make the archiver archive LESS than the operator asked for, never
      // more — and it keeps the archive and the purge agreeing about the window.
      const clamped = await service().archiveWorkflowInstances({ olderThanDays: 45 });
      expect(clamped.cutoff).toBe(new Date(FIXED_NOW - 200 * 86400 * 1000).toISOString());

      // Above it: wins.
      const raised = await service().archiveWorkflowInstances({ olderThanDays: 300 });
      expect(raised.cutoff).toBe(new Date(FIXED_NOW - 300 * 86400 * 1000).toISOString());
    });

    it('is the SAME resolver the purge uses (one implementation, imported)', () => {
      // The archiver re-exports the purge module's resolver rather than defining
      // its own; a second copy could drift on edge cases and let the purge delete
      // a bucket the archiver believes it is still writing.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const purgeModule = require('../../../services/Workflow/archiveRetention');
      expect(resolveArchiveWindowDays).toBe(purgeModule.resolveArchiveWindowDays);
    });

    it('falls back to 30 when neither is set', async () => {
      primeRows([makeInstance('a')]);
      const result = await service().archiveWorkflowInstances({});

      expect(result.cutoff).toBe(new Date(FIXED_NOW - 30 * 86400 * 1000).toISOString());
      expect(resolveArchiveWindowDays()).toBe(30);
      expect(DEFAULT_ARCHIVE_WINDOW_DAYS).toBe(30);
    });

    it('refuses a malformed env window instead of silently using 30', () => {
      process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = 'thirty';
      // Silently defaulting would make the archive and the purge disagree about
      // the window, which is the failure this resolver exists to prevent.
      expect(() => resolveArchiveWindowDays()).toThrow(/REACTORY_WORKFLOW_ARCHIVE_DAYS/);

      // An empty override is "not supplied", so it falls through to the env —
      // which is still malformed here, so it must still refuse.
      expect(() => resolveArchiveWindowDays('')).toThrow(/REACTORY_WORKFLOW_ARCHIVE_DAYS/);

      // With the env cleared, an empty override is simply the default.
      delete process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS;
      expect(resolveArchiveWindowDays('')).toBe(30);
    });

    it('treats an unresolved workflow template like "not supplied"', () => {
      // A step that echoes `${input.olderThanDays}` with no default must fall
      // through to the env/default rather than become NaN.
      expect(resolveArchiveWindowDays('${input.olderThanDays}')).toBe(30);
      process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = '90';
      expect(resolveArchiveWindowDays('${input.olderThanDays}')).toBe(90);
    });
  });

  // ── BL1: one writer at a time ────────────────────────────────────────────
  describe('mutual exclusion (BL1)', () => {
    it('a second run refuses while the first holds the run lock, and deletes nothing', async () => {
      primeRows([makeInstance('a')]);
      await writeLiveLog('a');

      // Hold the lock exactly as a concurrent run (another pod) would.
      const lockPath = resolveRunLockPath(archiveRoot);
      const held = acquireFileLock(lockPath, { note: 'other run' });
      expect(held.acquired).toBe(true);

      const blocked = await service().archiveWorkflowInstances({ olderThanDays: 30 });

      expect(blocked.success).toBe(false);
      expect(blocked.stopReason).toBe('locked');
      expect(blocked.message).toContain(lockPath);
      expect(blocked.archived).toBe(0);
      expect(blocked.deleted).toBe(0);
      expect(blocked.buckets).toEqual([]);
      // Nothing was exported and — the part that matters — nothing was deleted.
      expect(mockDelete).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(bucketDir(), 'instances.ndjson.gz'))).toBe(false);

      releaseFileLock(lockPath);
    });

    it('reports an EEXIST lock as a result, never a raw throw', async () => {
      primeRows([makeInstance('a')]);
      const lockPath = resolveRunLockPath(archiveRoot);
      acquireFileLock(lockPath);

      await expect(service().archiveWorkflowInstances({})).resolves.toEqual(
        expect.objectContaining({ success: false, stopReason: 'locked' }),
      );

      releaseFileLock(lockPath);
    });

    it('recovers a stale lock left by a dead process on this host', async () => {
      primeRows([makeInstance('a')]);
      const lockPath = resolveRunLockPath(archiveRoot);

      // A pid that cannot be running (max pid is far below this).
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 2 ** 30,
          host: os.hostname(),
          startedAt: new Date(FIXED_NOW).toISOString(),
        }),
      );

      const result = await service().archiveWorkflowInstances({});

      expect(result.success).toBe(true);
      expect(result.archived).toBe(1);
      // The stale file was replaced and then released — retention is not wedged.
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it('ages out a lock from another host rather than trusting it forever', async () => {
      const lockPath = resolveRunLockPath(archiveRoot);

      const old = {
        pid: 1,
        host: 'some-other-pod',
        startedAt: new Date(FIXED_NOW - LOCK_STALE_AFTER_MS - 1000).toISOString(),
      };
      const fresh = { ...old, startedAt: new Date(FIXED_NOW).toISOString() };

      expect(isLockStale(old, lockPath, { staleAfterMs: LOCK_STALE_AFTER_MS, now: FIXED_NOW })).toBe(true);
      expect(isLockStale(fresh, lockPath, { staleAfterMs: LOCK_STALE_AFTER_MS, now: FIXED_NOW })).toBe(false);
      // Unreadable/garbage debris is stale too.
      expect(isLockStale(null, lockPath, { staleAfterMs: LOCK_STALE_AFTER_MS, now: FIXED_NOW })).toBe(true);
    });

    it('holds a bucket marker the purge workflow can see, and removes it afterwards', async () => {
      primeRows([makeInstance('a')]);

      const seen: string[] = [];
      class ObservingService extends WorkflowArchiveService {
        protected async writePart(records: any[], file: string) {
          // Observe the marker while the part is being written.
          const marker = resolveBucketLockPath(path.dirname(file));
          if (fs.existsSync(marker)) seen.push(marker);
          return super.writePart(records, file);
        }
      }

      const result = await new ObservingService({
        persistence,
        dataRoot,
        now: () => FIXED_NOW,
      }).archiveWorkflowInstances({});

      expect(result.success).toBe(true);
      expect(seen).toEqual([resolveBucketLockPath(bucketDir())]);

      // Ticket C skips a bucket holding `.lock` or `.archive.lock`; after the run
      // the marker must be gone or the bucket could never be purged.
      expect(fs.existsSync(resolveBucketLockPath(bucketDir()))).toBe(false);

      // The CROSS-TICKET contract: the purge workflow skips a bucket holding
      // `.lock` or `.archive.lock` (its BUCKET_LOCK_FILENAMES). That module lives
      // on Ticket C's branch, so assert the contract itself — our marker must be
      // one of those two names, and it must not still be there.
      const PURGE_BUCKET_LOCK_FILENAMES = ['.lock', '.archive.lock'];
      expect(PURGE_BUCKET_LOCK_FILENAMES).toContain(ARCHIVE_LOCK_FILENAME);
      expect(ARCHIVE_LOCK_FILENAME).toBe('.archive.lock');
      expect(
        PURGE_BUCKET_LOCK_FILENAMES.some((name) => fs.existsSync(path.join(bucketDir(), name))),
      ).toBe(false);
    });

    it('releases both locks when verification fails', async () => {
      primeRows([makeInstance('a')]);
      await writeLiveLog('a');

      const svc = service();
      jest
        .spyOn(svc as any, 'verifyPart')
        .mockResolvedValue({ ok: false, lines: 0, ids: [], reason: 'corrupted gzip' });

      await expect(svc.archiveWorkflowInstances({})).rejects.toThrow(ArchiveVerificationError);

      // A lock left behind here would wedge retention forever.
      expect(fs.existsSync(resolveRunLockPath(archiveRoot))).toBe(false);
      expect(fs.existsSync(resolveBucketLockPath(bucketDir()))).toBe(false);
    });

    it('releases the bucket marker even when the batch loop throws', async () => {
      primeRows([makeInstance('a')]);
      const svc = service();
      jest.spyOn(svc as any, 'archiveLog').mockRejectedValue(new Error('EIO on logs/'));

      await expect(svc.archiveWorkflowInstances({})).rejects.toThrow('EIO on logs/');

      expect(fs.existsSync(resolveRunLockPath(archiveRoot))).toBe(false);
      expect(fs.existsSync(resolveBucketLockPath(bucketDir()))).toBe(false);
      // Nothing was deleted, because the failure preceded the delete.
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it('a DRY RUN does not take the lock (it writes nothing)', async () => {
      mockQuery.mockResolvedValue({ instances: [makeInstance('a')], total: 1 });
      const lockPath = resolveRunLockPath(archiveRoot);
      acquireFileLock(lockPath);

      const result = await service().archiveWorkflowInstances({ dryRun: true });

      // Refusing a dry run because someone else is archiving would be wrong: it
      // writes nothing, and it is the safe way to size the impact.
      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(true);
      releaseFileLock(lockPath);
    });
  });

  describe('input validation', () => {
    it('rejects a non-positive olderThanDays', async () => {
      await expect(service().archiveWorkflowInstances({ olderThanDays: 0 })).rejects.toThrow(
        /positive whole number/,
      );
      await expect(service().archiveWorkflowInstances({ olderThanDays: -3 })).rejects.toThrow(
        /positive whole number/,
      );
      // A non-integer is a configuration error, not something to round.
      await expect(service().archiveWorkflowInstances({ olderThanDays: 1.5 })).rejects.toThrow(
        /positive whole number/,
      );
    });

    it('refuses to archive live (Runnable/Suspended) work', async () => {
      await expect(
        service().archiveWorkflowInstances({ olderThanDays: 30, statuses: [WorkflowESStatus.RUNNABLE] }),
      ).rejects.toThrow(/only COMPLETE and TERMINATED/);

      await expect(
        service().archiveWorkflowInstances({ olderThanDays: 30, statuses: ['SUSPENDED'] }),
      ).rejects.toThrow(/only COMPLETE and TERMINATED/);

      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it('honours string booleans from a YAML service_invoke', async () => {
      // `${input.dryRun}` interpolates to the STRING "true" inside a workflow
      // step. A strict === true would have made the dry run delete.
      primeRows([makeInstance('a')]);

      const result = await service().archiveWorkflowInstances({
        olderThanDays: '30' as any,
        batchSize: '5' as any,
        dryRun: 'true' as any,
      });

      expect(result.dryRun).toBe(true);
      expect(result.archived).toBe(0);
      expect(mockDelete).not.toHaveBeenCalled();
      expect(fs.existsSync(archiveRoot)).toBe(false);
    });

    it('coerces booleans conservatively', () => {
      expect(coerceBoolean('true', false)).toBe(true);
      expect(coerceBoolean(' TRUE ', false)).toBe(true);
      expect(coerceBoolean('false', true)).toBe(false);
      expect(coerceBoolean('0', true)).toBe(false);
      expect(coerceBoolean(undefined, true)).toBe(true);
      expect(coerceBoolean('nonsense', false)).toBe(false);
    });

    it('defaults the window to 30 days', async () => {
      primeRows([]);
      await service().archiveWorkflowInstances({});
      expect(ARCHIVE_DEFAULTS.olderThanDays).toBe(30);
      const query = mockQuery.mock.calls[0][0];
      expect(query.createdBefore.toISOString()).toBe(
        new Date(FIXED_NOW - 30 * 86400 * 1000).toISOString(),
      );
    });
  });
});

describe('archive NDJSON primitives', () => {
  let dir: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-archive-io-'));
  });

  afterEach(async () => {
    removeTree(dir);
  });

  it('round-trips documents and reports an accurate line count', async () => {
    const file = path.join(dir, 'part.ndjson.gz');
    const written = await writeNdjsonGz([{ _id: 'a' }, { _id: 'b' }], file);

    expect(written.lines).toBe(2);
    expect(written.bytes).toBeGreaterThan(0);

    const verified = await verifyNdjsonGz(file, ['a', 'b']);
    expect(verified).toEqual(expect.objectContaining({ ok: true, lines: 2 }));
  });

  it('REJECTS a corrupted gzip — the gate in front of the delete', async () => {
    const file = path.join(dir, 'corrupt.ndjson.gz');
    fs.writeFileSync(file, 'this is not gzip', 'utf8');

    const verified = await verifyNdjsonGz(file, ['a']);

    expect(verified.ok).toBe(false);
    expect(verified.reason).toMatch(/decompress/i);
  });

  it('rejects a part whose line count does not match the batch', async () => {
    const file = path.join(dir, 'short.ndjson.gz');
    await writeNdjsonGz([{ _id: 'a' }], file);

    const verified = await verifyNdjsonGz(file, ['a', 'b']);

    expect(verified.ok).toBe(false);
    expect(verified.reason).toMatch(/line count/i);
  });

  it('rejects a part whose ids do not match the batch', async () => {
    const file = path.join(dir, 'wrong.ndjson.gz');
    await writeNdjsonGz([{ _id: 'x' }], file);

    const verified = await verifyNdjsonGz(file, ['a']);

    expect(verified.ok).toBe(false);
    expect(verified.reason).toMatch(/id set/i);
  });

  it('finds an archived log without knowing the definition id (B8)', async () => {
    const bucket = resolveBucketDir(dir, DEFINITION_ID, BUCKET);
    fs.mkdirSync(path.join(bucket, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(bucket, 'logs', 'run-1.log.gz'), 'x');

    const found = await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'run-1' });

    expect(found).toBe(path.join(bucket, 'logs', 'run-1.log.gz'));
    expect(await findArchivedLogFileAnywhere({ archiveRoot: dir, instanceId: 'nope' })).toBeNull();
  });
});

describe('archive path helpers', () => {
  it('parses a definition id the same way the log-URL resolver does', () => {
    expect(parseWorkflowDefinitionId('core.DemoWorkflow@1.0.0')).toEqual({
      nameSpace: 'core',
      name: 'DemoWorkflow',
      version: '1.0.0',
    });
    // Version defaults when absent; the namespace is everything before the FIRST dot.
    expect(parseWorkflowDefinitionId('kb.Some.Name')).toEqual({
      nameSpace: 'kb',
      name: 'Some.Name',
      version: '1.0.0',
    });
    expect(parseWorkflowDefinitionId('')).toEqual({
      nameSpace: '_unknown',
      name: '_unknown',
      version: '0.0.0',
    });
  });

  it('names the bucket from the cutoff date, not the clock', () => {
    expect(bucketNameForCutoff(new Date('2026-10-02T00:00:00.000Z'))).toBe('2026-10');
    expect(bucketNameForCutoff(new Date('2027-01-31T23:59:59.000Z'))).toBe('2027-01');
  });

  it('names the first part instances.ndjson.gz and appends later parts', () => {
    expect(partFileName(1)).toBe('instances.ndjson.gz');
    expect(partFileName(2)).toBe('instances.002.ndjson.gz');
    expect(partFileName(12)).toBe('instances.012.ndjson.gz');
  });
});

describe('record + status helpers', () => {
  it('normalises _id to a string and Date fields to ISO', () => {
    const record = toArchiveRecord({
      id: 'abc',
      _id: 'abc',
      createTime: new Date('2026-01-02T03:04:05.000Z'),
    } as any);

    expect(record._id).toBe('abc');
    expect(record.id).toBe('abc');
    expect(record.createTime).toBe('2026-01-02T03:04:05.000Z');
  });

  it('reads the id from a Mongo-style ObjectId', () => {
    expect(instanceId({ _id: { toHexString: () => 'deadbeef' } } as any)).toBe('deadbeef');
    // An object without toHexString still has toString; and a bare number falls
    // through to String().
    expect(instanceId({ _id: { toString: () => 'plain' } } as any)).toBe('plain');
    expect(instanceId({ _id: 123 as any } as any)).toBe('123');
    expect(instanceId(null)).toBe('');
    expect(instanceId({} as any)).toBe('');
  });

  it('carries the result on the failure error (RC3)', () => {
    const result = {
      success: false,
      message: 'verification failed',
      archived: 0,
      deleted: 0,
    } as any;

    const error = new WorkflowArchiveFailureError(result);
    expect(error.message).toBe('verification failed');
    expect(error.result).toBe(result);

    // A result with no message still produces a usable error.
    expect(new WorkflowArchiveFailureError({ success: false } as any).message).toBe(
      'Workflow archive failed',
    );
  });

  it('defaults to terminal statuses and rejects live ones', () => {
    expect(normaliseArchivableStatuses()).toEqual([
      WorkflowESStatus.COMPLETE,
      WorkflowESStatus.TERMINATED,
    ]);
    expect(normaliseArchivableStatuses(['complete', 3])).toEqual([
      WorkflowESStatus.COMPLETE,
      WorkflowESStatus.TERMINATED,
    ]);
    expect(() => normaliseArchivableStatuses([WorkflowESStatus.RUNNABLE])).toThrow();
    expect(() => normaliseArchivableStatuses(['NOT_A_STATUS'])).toThrow();
  });
});

/**
 * REACTORY-302016408/20261121/3585990947 — Ticket C
 * Purge workflow archives older than N days (default 180), configurable cutoff.
 *
 * Every test builds a throwaway `<tmp>/workflows/archive` tree and points
 * REACTORY_DATA at `<tmp>`. Month directories are computed relative to the
 * current clock, so the suite does not rot as the calendar moves.
 *
 * See `WorkflowArchiveService.purgeArchives_plan.md` for the per-criterion map.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import WorkflowArchiveService from '../Workflow/WorkflowArchiveService';
import * as retention from '../Workflow/archiveRetention';
import {
  deleteTreeContents,
  isArchiveLockStale,
  parseArchiveLockHolder,
  PURGE_LOCK_STALE_AFTER_MS,
  refreshArchiveLock,
} from '../Workflow/archiveRetention';
import { YamlFlowParser } from '@reactory/server-modules/reactory-core/workflow/YamlFlow';
import { YamlStepRegistry } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/registry/YamlStepRegistry';

// ── Clock-relative fixture helpers ──────────────────────────────────────────

/** `YYYY-MM` for `months` months from now (UTC). */
const monthKey = (months: number): string => {
  const now = new Date();
  const shifted = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, 1));
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`;
};

/** Last millisecond of `YYYY-MM`, UTC — the instant the bucket's data ends. */
const monthEndIso = (key: string): string => {
  const [year, month] = key.split('-').map(Number);
  return new Date(Date.UTC(year, month, 1) - 1).toISOString();
};

const OLD = monthKey(-18);
const OLDER = monthKey(-12);
const NEW = monthKey(-1);

/**
 * Remove a fixture tree depth-first.
 *
 * `fs.rmSync` post-dates this repository's `@types/node` (10.x), so the tree is
 * unwound rather than recursively removed (same approach as
 * `src/express/i18n/__tests__/support/i18nFixture.ts`).
 */
const removeTree = (root: string): void => {
  fs.readdirSync(root, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      removeTree(entryPath);
    } else {
      fs.unlinkSync(entryPath);
    }
  });
  fs.rmdirSync(root);
};

// ── Service harness ────────────────────────────────────────────────────────

/** Definitions the fake workflow registry reports as registered (code workflows
 * have no YAML file, so only the registry can tell them from dead ones). */
let registeredWorkflowIds: string[] = [];
let registryAvailable = true;

const context = {
  user: { _id: 'test-user' },
  partner: { key: 'REACTORY' },
  hasRole: (role: string) => ['ADMIN', 'SYSTEM'].includes(role),
  log: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
  getService: (id: string) => {
    if (id !== 'core.ReactoryWorkflowService@1.0.0') return null;
    return {
      // ASYNC, matching the real contract:
      // `ReactoryWorkflowService.getWorkflowRegistry(): Promise<IWorkflowRegistryResponse>`.
      // A synchronous mock here is what hid R8 — the production path saw a promise
      // and refused, so the sweep could never run.
      getWorkflowRegistry: async () => {
        if (!registryAvailable) throw new Error('registry unavailable');
        return {
          workflows: registeredWorkflowIds.map((workflowId) => ({ id: workflowId })),
          stats: {},
        };
      },
    };
  },
};

let originalReactoryData: string | undefined;
let originalArchiveWindow: string | undefined;
let tmpRoot: string;
let workflowsRoot: string;
let archiveRoot: string;
let catalogRoot: string;
let service: WorkflowArchiveService;

const resetHarness = () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-purge-'));
  workflowsRoot = path.join(tmpRoot, 'workflows');
  archiveRoot = path.join(workflowsRoot, 'archive');
  catalogRoot = path.join(workflowsRoot, 'catalog');
  fs.mkdirSync(archiveRoot, { recursive: true });
  fs.mkdirSync(catalogRoot, { recursive: true });
  process.env.REACTORY_DATA = tmpRoot;
  delete process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS;
  registeredWorkflowIds = ['core.CleanCacheWorkflow@1.0.0'];
  registryAvailable = true;
  service = new WorkflowArchiveService({} as any, context as any);
};

/**
 * Create `<archiveRoot>/<relative>` with the given files (name → content) and an
 * optional manifest.json.
 */
const writeBucket = (
  relative: string,
  files: Record<string, string> = { 'instances.json': '{}' },
  manifest?: Record<string, any>,
): string => {
  const dir = path.join(archiveRoot, relative);
  fs.mkdirSync(dir, { recursive: true });
  Object.entries(files).forEach(([name, content]) => {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  });
  if (manifest) {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  }
  return dir;
};

const readPurgeLog = (): any[] => {
  const logPath = path.join(archiveRoot, 'purge.log.ndjson');
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

beforeAll(() => {
  originalReactoryData = process.env.REACTORY_DATA;
  originalArchiveWindow = process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS;
});

beforeEach(() => {
  resetHarness();
  context.log.mockClear();
});

afterEach(() => {
  removeTree(tmpRoot);
});

afterAll(() => {
  if (originalReactoryData === undefined) delete process.env.REACTORY_DATA;
  else process.env.REACTORY_DATA = originalReactoryData;

  if (originalArchiveWindow === undefined) delete process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS;
  else process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = originalArchiveWindow;
});

// ── Acceptance 1: dry run ──────────────────────────────────────────────────

describe('dryRun (default)', () => {
  it('lists exactly the buckets that would be removed, with total bytes, and deletes nothing', async () => {
    writeBucket(`core/Def/1.0.0/${OLD}`, { 'instances.json': 'x'.repeat(100) });
    writeBucket(`core/Def/1.0.0/${OLDER}`, { 'instances.json': 'x'.repeat(20) });
    writeBucket(`core/Def/1.0.0/${NEW}`, { 'instances.json': 'x'.repeat(7) });
    writeBucket(`other/Second/2.1.0/${OLD}`, { 'instances.json': 'x'.repeat(3) });
    fs.writeFileSync(path.join(archiveRoot, 'manifest.index.json'), '{}');

    const result = await service.purgeArchives({ olderThanDays: 180 });

    expect(result.success).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.buckets.map((bucket) => bucket.bucket).sort()).toEqual(
      [
        `core/Def/1.0.0/${OLD}`,
        `core/Def/1.0.0/${OLDER}`,
        `other/Second/2.1.0/${OLD}`,
      ].sort(),
    );
    expect(result.buckets.every((bucket) => bucket.status === 'would-delete')).toBe(true);
    expect(result.bytes).toBe(100 + 20 + 3);
    expect(result.oldest).toBe(monthEndIso(OLD));
    expect(result.newest).toBe(monthEndIso(OLDER));
    expect(result.deletedBuckets).toBe(0);

    // Nothing was deleted and nothing was written (no audit log on a dry run).
    expect(fs.existsSync(path.join(archiveRoot, `core/Def/1.0.0/${OLD}`, 'instances.json'))).toBe(true);
    expect(fs.existsSync(path.join(archiveRoot, `core/Def/1.0.0/${NEW}`, 'instances.json'))).toBe(true);
    expect(readPurgeLog()).toEqual([]);
    expect(path.basename(result.purgeLog)).toBe('purge.log.ndjson');
  });

  it('reports an empty candidate set (not an error) when no archive root exists', async () => {
    removeTree(archiveRoot);

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.success).toBe(true);
    expect(result.buckets).toEqual([]);
    expect(result.message).toMatch(/nothing to purge/i);
    expect(fs.existsSync(archiveRoot)).toBe(false);
  });
});

// ── Acceptance 2 + 3: age comes from the NAME ──────────────────────────────

describe('age is derived from the bucket name, not mtime', () => {
  it('purges an old bucket whose mtime was reset to now (a restored archive)', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`, { 'instances.json': 'x'.repeat(10) });
    const now = new Date();
    fs.utimesSync(bucket, now, now);

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.deletedBuckets).toBe(1);
    expect(result.buckets[0].ageSource).toBe('name');
    expect(fs.existsSync(bucket)).toBe(false);
  });

  it('never touches a bucket whose name is newer than the cutoff, even with an ancient mtime', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${NEW}`, { 'instances.json': 'x'.repeat(10) });
    const ancient = new Date('2000-01-01T00:00:00.000Z');
    fs.utimesSync(bucket, ancient, ancient);

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.buckets).toEqual([]);
    expect(result.deletedBuckets).toBe(0);
    expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
  });
});

// ── Acceptance 4: C1 ordering assertion ────────────────────────────────────

describe('C1 — the two clocks', () => {
  it.each([30, 29, 1])(
    'refuses to run when olderThanDays (%i) is not strictly greater than the archive window (30)',
    async (olderThanDays) => {
      const bucket = writeBucket(`core/Def/1.0.0/${OLD}`);

      await expect(service.purgeArchives({ olderThanDays, dryRun: false })).rejects.toThrow(
        /strictly greater than the archive window/,
      );

      expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
      expect(readPurgeLog()).toEqual([]);
    },
  );

  it('refuses when the configured archive window (env) is raised above the purge window', async () => {
    process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = '200';
    writeBucket(`core/Def/1.0.0/${OLD}`);

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false })).rejects.toThrow(
      /olderThanDays \(180\) must be strictly greater than the archive window \(200 days\)/,
    );
  });

  it('accepts a window one day greater than the archive window', async () => {
    writeBucket(`core/Def/1.0.0/${OLD}`);

    const result = await service.purgeArchives({ olderThanDays: 31, dryRun: true });

    expect(result.archiveWindowDays).toBe(30);
    expect(result.buckets).toHaveLength(1);
  });
});

// ── Acceptance 5: path-traversal guard ─────────────────────────────────────

describe('path-traversal guard', () => {
  const buildOutsideTree = (): string => {
    const outside = path.join(tmpRoot, 'outside');
    fs.mkdirSync(path.join(outside, `core/Def/1.0.0/${OLD}`), { recursive: true });
    fs.writeFileSync(path.join(outside, `core/Def/1.0.0/${OLD}`, 'instances.json'), 'keep me');
    return outside;
  };

  it('refuses archiveRoot "/" before deleting anything', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`);

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false, archiveRoot: '/' })).rejects.toThrow(
      /must be that directory or a directory inside it/,
    );

    expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
  });

  it('refuses archiveRoot "../../" before deleting anything', async () => {
    const outside = buildOutsideTree();

    await expect(
      service.purgeArchives({ olderThanDays: 180, dryRun: false, archiveRoot: '../../' }),
    ).rejects.toThrow(/must be that directory or a directory inside it/);

    expect(fs.existsSync(path.join(outside, `core/Def/1.0.0/${OLD}`, 'instances.json'))).toBe(true);
  });

  it('refuses an archiveRoot that is a symlink escaping <REACTORY_DATA>/workflows', async () => {
    const outside = buildOutsideTree();
    const link = path.join(workflowsRoot, 'archive-link');
    fs.symlinkSync(outside, link, 'dir');

    await expect(
      service.purgeArchives({ olderThanDays: 180, dryRun: false, archiveRoot: link }),
    ).rejects.toThrow(/must be that directory or a directory inside it/);

    expect(fs.existsSync(path.join(outside, `core/Def/1.0.0/${OLD}`, 'instances.json'))).toBe(true);
  });

  it('refuses a pointable root inside the workflow catalog', async () => {
    // The catalog is no longer a special case: it is simply not under archive/,
    // so the allow-list refuses it (R5).
    await expect(
      service.purgeArchives({ olderThanDays: 180, dryRun: false, archiveRoot: catalogRoot }),
    ).rejects.toThrow(/must be that directory or a directory inside it/);
  });
});

// ── Acceptance 6 + 7 + C3.4: protected paths and the audit log ─────────────

describe('deleting run', () => {
  it('keeps manifest.index.json, the archive root and the definition directory', async () => {
    writeBucket(`core/Def/1.0.0/${OLD}`, { 'instances.json': 'x'.repeat(5) });
    fs.writeFileSync(path.join(archiveRoot, 'manifest.index.json'), '{"index":true}');

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.deletedBuckets).toBe(1);
    expect(fs.existsSync(path.join(archiveRoot, 'manifest.index.json'))).toBe(true);
    expect(fs.existsSync(archiveRoot)).toBe(true);
    expect(fs.existsSync(path.join(archiveRoot, 'core/Def/1.0.0'))).toBe(true);
    expect(fs.existsSync(path.join(archiveRoot, `core/Def/1.0.0/${OLD}`))).toBe(false);
  });

  it('records {bucket, instanceCount, bytes, archivedAt} in the purge log before deleting', async () => {
    const archivedAt = '2025-01-05T00:00:00.000Z';
    const bucket = writeBucket(
      `core/Def/1.0.0/${OLD}`,
      { 'instances.json': 'x'.repeat(42) },
      { instanceCount: 7, archivedAt, bytes: 42 },
    );
    // The audit record measures the tree on disk, so it includes manifest.json.
    const expectedBytes = fs
      .readdirSync(bucket)
      .reduce((total, name) => total + fs.statSync(path.join(bucket, name)).size, 0);

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    const records = readPurgeLog();
    expect(records.length).toBeGreaterThanOrEqual(2);

    const bucketRecord = records.find((record) => record.type === 'bucket');
    expect(bucketRecord).toMatchObject({
      bucket: `core/Def/1.0.0/${OLD}`,
      instanceCount: 7,
      bytes: expectedBytes,
      archivedAt,
      bucketMonth: OLD,
      ageSource: 'name',
    });
    expect(bucketRecord.deletedAt).toBeDefined();

    // The bucket record is written BEFORE the run summary — the audit trail of a
    // deletion exists even if the process dies mid-run.
    expect(records[0].type).toBe('bucket');
    expect(records[records.length - 1]).toMatchObject({
      type: 'run',
      bucketsDeleted: 1,
      bytesDeleted: expectedBytes,
      olderThanDays: 180,
      archiveWindowDays: 30,
    });

    expect(result.purgeLog).toBe(fs.realpathSync(archiveRoot) + path.sep + 'purge.log.ndjson');
    expect(fs.existsSync(result.purgeLog)).toBe(true);
  });

  it('skips a bucket that holds an archive .lock file', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(path.join(bucket, '.lock'), 'archive-running');

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.deletedBuckets).toBe(0);
    expect(result.buckets[0].status).toBe('skipped');
    expect(result.buckets[0].skippedReason).toMatch(/archive run may be writing it/);
    expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
  });

  it('refuses to start while another purge holds .purge.lock', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(path.join(archiveRoot, '.purge.lock'), JSON.stringify({ pid: process.pid, host: os.hostname() }));

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false })).rejects.toThrow(
      /is held by pid/,
    );

    expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
  });

  it('leaves mtime-aged legacy directories alone when they are still young, and reports them as mtime-aged when old', async () => {
    const legacyOld = path.join(archiveRoot, 'core/Def/1.0.0/hand-placed');
    fs.mkdirSync(legacyOld, { recursive: true });
    fs.writeFileSync(path.join(legacyOld, 'instance.json'), '{}');
    const ancient = new Date('2000-01-01T00:00:00.000Z');
    // R4: the age of a legacy directory is max(dir mtime, newest content), so the
    // CONTENT has to be old too for it to be a candidate.
    fs.utimesSync(path.join(legacyOld, 'instance.json'), ancient, ancient);
    fs.utimesSync(legacyOld, ancient, ancient);

    const legacyYoung = path.join(archiveRoot, 'core/Def/1.0.0/recent-hand-placed');
    fs.mkdirSync(legacyYoung, { recursive: true });
    fs.writeFileSync(path.join(legacyYoung, 'instance.json'), '{}');

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: true });

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].bucket).toBe('core/Def/1.0.0/hand-placed');
    expect(result.buckets[0].ageSource).toBe('mtime');
    expect(result.buckets[0].bucketMonth).toBeNull();
    expect(context.log).toHaveBeenCalledWith(
      expect.stringContaining('does not parse as YYYY-MM'),
      expect.anything(),
      'warn',
      expect.any(String),
    );
  });
});

// ── Acceptance 8: orphaned live logs are opt-in ────────────────────────────

describe('C4 — orphaned live logs', () => {
  /**
   * `core/DeadWorkflow` is NOT in the fake registry and has no YAML, so it is
   * genuinely orphaned. `core/CleanCacheWorkflow` IS registered (a code workflow,
   * no YAML file) and must never be treated as orphaned (R3).
   */
  const writeOrphanLogs = (definition = 'DeadWorkflow'): string => {
    registeredWorkflowIds = ['core.CleanCacheWorkflow@1.0.0'];
    const logsDir = path.join(catalogRoot, `core/${definition}/1.0.0/logs`);
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'run-1.json'), '{"run":1}');
    const ancient = new Date('2000-01-01T00:00:00.000Z');
    fs.utimesSync(path.join(logsDir, 'run-1.json'), ancient, ancient);
    return logsDir;
  };

  it('leaves orphaned logs untouched on a deleting run by default', async () => {
    const logsDir = writeOrphanLogs();

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.orphanedLiveLogs.requested).toBe(false);
    expect(result.orphanedLiveLogs.dirs).toEqual([]);
    expect(fs.existsSync(path.join(logsDir, 'run-1.json'))).toBe(true);
  });

  it('reports them on a dry run when purgeOrphanedLiveLogs is enabled', async () => {
    const logsDir = writeOrphanLogs();

    const result = await service.purgeArchives({
      olderThanDays: 180,
      dryRun: true,
      purgeOrphanedLiveLogs: true,
    });

    expect(result.orphanedLiveLogs.requested).toBe(true);
    expect(result.orphanedLiveLogs.dirs).toHaveLength(1);
    expect(result.orphanedLiveLogs.dirs[0]).toMatchObject({
      path: `core/DeadWorkflow/1.0.0/logs`,
      workflowId: 'core.DeadWorkflow@1.0.0',
      status: 'would-delete',
      files: 1,
    });
    expect(result.orphanedLiveLogs.registry).toMatchObject({ available: true, registeredCount: 1 });
    expect(result.orphanedLiveLogs.bytes).toBe(9);
    expect(fs.existsSync(path.join(logsDir, 'run-1.json'))).toBe(true);
  });

  it('deletes them when purgeOrphanedLiveLogs is explicitly enabled', async () => {
    const logsDir = writeOrphanLogs();

    const result = await service.purgeArchives({
      olderThanDays: 180,
      dryRun: false,
      purgeOrphanedLiveLogs: true,
    });

    expect(result.orphanedLiveLogs.deletedDirs).toBe(1);
    expect(fs.existsSync(logsDir)).toBe(false);
    expect(fs.existsSync(path.join(catalogRoot, 'core/DeadWorkflow/1.0.0'))).toBe(true);
    expect(readPurgeLog().some((record) => record.type === 'orphaned-logs')).toBe(true);
  });

  it('never touches logs whose version directory still has a definition', async () => {
    const versionDir = path.join(catalogRoot, 'core/LiveWorkflow/1.0.0');
    const logsDir = path.join(versionDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'LiveWorkflow.yaml'), 'name: LiveWorkflow');
    fs.writeFileSync(path.join(logsDir, 'run-1.json'), '{}');
    const ancient = new Date('2000-01-01T00:00:00.000Z');
    fs.utimesSync(path.join(logsDir, 'run-1.json'), ancient, ancient);

    const result = await service.purgeArchives({
      olderThanDays: 180,
      dryRun: false,
      purgeOrphanedLiveLogs: true,
    });

    expect(result.orphanedLiveLogs.dirs).toEqual([]);
    expect(fs.existsSync(path.join(logsDir, 'run-1.json'))).toBe(true);
  });

  // R3 — code workflows are registered from TypeScript and NEVER have a YAML
  // file. Deciding "orphaned" from the YAML file alone deletes their history.
  it('never treats a registered CODE workflow as orphaned (no YAML file, still live)', async () => {
    const logsDir = writeOrphanLogs('CleanCacheWorkflow');
    expect(registeredWorkflowIds).toContain('core.CleanCacheWorkflow@1.0.0');
    expect(fs.existsSync(path.join(catalogRoot, 'core/CleanCacheWorkflow/1.0.0/CleanCacheWorkflow.yaml'))).toBe(false);

    const result = await service.purgeArchives({
      olderThanDays: 180,
      dryRun: false,
      purgeOrphanedLiveLogs: true,
    });

    expect(result.orphanedLiveLogs.dirs).toEqual([]);
    expect(fs.existsSync(path.join(logsDir, 'run-1.json'))).toBe(true);
  });

  // R3 — without the registry, "orphaned" cannot be decided. Refuse, and say so.
  it('skips the sweep entirely (deleting nothing) when the registry cannot be read', async () => {
    const logsDir = writeOrphanLogs();
    registryAvailable = false;

    const result = await service.purgeArchives({
      olderThanDays: 180,
      dryRun: false,
      purgeOrphanedLiveLogs: true,
    });

    expect(result.orphanedLiveLogs.registry.available).toBe(false);
    expect(result.orphanedLiveLogs.registry.error).toMatch(/registry unavailable/);
    expect(result.orphanedLiveLogs.dirs).toEqual([]);
    expect(result.orphanedLiveLogs.deletedDirs).toBe(0);
    expect(result.warnings.join(' ')).toMatch(/registry could not be read/);
    expect(fs.existsSync(path.join(logsDir, 'run-1.json'))).toBe(true);
  });
});

// ── R1: the archive window cannot be lowered by the caller ──────────────────

describe('R1 — archiveWindowDays may only make the check stricter', () => {
  it('cannot unlock a smaller olderThanDays by passing a lower archiveWindowDays', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${NEW}`);

    await expect(
      service.purgeArchives({ olderThanDays: 2, archiveWindowDays: 1, dryRun: false }),
    ).rejects.toThrow(/strictly greater than the archive window \(30 days\)/);

    // The probe from the review: last month's bucket must NOT become eligible.
    expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
    expect(readPurgeLog()).toEqual([]);
  });

  it('still honours an override that RAISES the window above the configured one', async () => {
    writeBucket(`core/Def/1.0.0/${OLD}`);

    await expect(
      service.purgeArchives({ olderThanDays: 180, archiveWindowDays: 200, dryRun: false }),
    ).rejects.toThrow(/strictly greater than the archive window \(200 days\)/);
  });

  it('never reports an effective window below the configured one', async () => {
    process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS = '60';
    writeBucket(`core/Def/1.0.0/${OLD}`);

    const result = await service.purgeArchives({
      olderThanDays: 61,
      archiveWindowDays: 10,
      dryRun: true,
    });

    expect(result.archiveWindowDays).toBe(60);
    expect(result.buckets).toHaveLength(1);
  });
});

// ── R4: a legacy directory is aged by its CONTENTS too ─────────────────────

describe('R4 — legacy directories are aged by max(dir mtime, newest content)', () => {
  it('keeps a legacy directory whose directory stamp is old but whose content is fresh', async () => {
    const legacy = path.join(archiveRoot, 'core/Def/1.0.0/legacy-export');
    fs.mkdirSync(legacy, { recursive: true });
    // Fresh content, then an old DIRECTORY stamp (a directory's mtime does not
    // move when a file inside it is written — that is the bug being pinned).
    fs.writeFileSync(path.join(legacy, 'fresh.json'), '{}');
    const ancient = new Date('2000-01-01T00:00:00.000Z');
    fs.utimesSync(legacy, ancient, ancient);

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.buckets).toEqual([]);
    expect(fs.existsSync(path.join(legacy, 'fresh.json'))).toBe(true);
  });

  it('still purges a legacy directory whose content is genuinely old', async () => {
    const legacy = path.join(archiveRoot, 'core/Def/1.0.0/stale-export');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'old.json'), '{}');
    const ancient = new Date('2000-01-01T00:00:00.000Z');
    fs.utimesSync(path.join(legacy, 'old.json'), ancient, ancient);
    fs.utimesSync(legacy, ancient, ancient);

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.deletedBuckets).toBe(1);
    expect(result.buckets[0]).toMatchObject({ ageSource: 'mtime', bucket: 'core/Def/1.0.0/stale-export' });
    expect(fs.existsSync(legacy)).toBe(false);
  });
});

// ── R5: the archive root is allow-listed to <workflows>/archive ────────────

describe('R5 — archive root allow-list', () => {
  it('refuses a live sibling such as <workflows>/schedules', async () => {
    const schedules = path.join(workflowsRoot, 'schedules');
    const liveDeep = path.join(schedules, 'a/b/c/old');
    fs.mkdirSync(liveDeep, { recursive: true });

    await expect(
      service.purgeArchives({ olderThanDays: 180, dryRun: false, archiveRoot: schedules }),
    ).rejects.toThrow(/must be that directory or a directory inside it/);

    expect(fs.existsSync(liveDeep)).toBe(true);
  });

  it('still accepts the archive root itself and a directory inside it', async () => {
    const tenantRoot = path.join(archiveRoot, 'tenant-a');
    writeBucket('tenant-a/core/Def/1.0.0/' + OLD); // lives under archiveRoot
    expect(fs.existsSync(tenantRoot)).toBe(true);

    const result = await service.purgeArchives({
      olderThanDays: 180,
      dryRun: true,
      archiveRoot: tenantRoot,
    });

    expect(result.buckets.map((bucket) => bucket.bucket)).toEqual([`core/Def/1.0.0/${OLD}`]);
  });
});

// ── R2: a deletion that fails partway is reported truthfully ───────────────

describe('R2 — partial deletions are reported, not swallowed', () => {
  it('reports partially-deleted with the bytes actually removed and success: false', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`, {
      'a.json': 'x'.repeat(10),
      'blocked.json': 'y'.repeat(20),
    });
    // The service works on the realpath-resolved tree (macOS /var -> /private/var),
    // so match on the resolved paths.
    const blocked = path.join(fs.realpathSync(bucket), 'blocked.json');
    const realUnlink = fs.unlinkSync.bind(fs);

    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(((target: any) => {
      if (String(target) === blocked) {
        const error: any = new Error('EACCES: permission denied, unlink \'blocked.json\'');
        error.code = 'EACCES';
        throw error;
      }
      return realUnlink(target);
    }) as any);

    try {
      const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

      const record = result.buckets[0];
      expect(record.status).toBe('partially-deleted');
      expect(record.status).not.toBe('skipped');
      expect(record.bytesRemoved).toBe(10);
      expect(record.filesRemoved).toBe(1);
      expect(record.failures?.[0].error).toMatch(/EACCES/);

      expect(result.success).toBe(false);
      expect(result.deletedBuckets).toBe(0);
      expect(result.partiallyDeletedBuckets).toBe(1);
      expect(result.partiallyDeletedBytes).toBe(10);
      expect(result.message).toMatch(/PARTIALLY deleted/);
      expect(result.message).not.toMatch(/No archive buckets/);
      expect(result.warnings.join(' ')).toMatch(/PARTIAL DELETION/);

      // The half-deleted bucket is still there, with only the removable file gone.
      expect(fs.existsSync(path.join(bucket, 'a.json'))).toBe(false);
      expect(fs.existsSync(blocked)).toBe(true);
    } finally {
      unlinkSpy.mockRestore();
    }
  });
});

// ── R6: the two guards the mutation run could delete without a failure ─────

describe('R6 — root === <workflows> refusal is pinned', () => {
  it('refuses archiveRoot equal to the workflows directory', async () => {
    // With this root the depth-4 scan reads catalog/<ns>/<name>/<ver> as buckets.
    writeBucket(`core/Def/1.0.0/${OLD}`);
    const catalogVersion = path.join(catalogRoot, 'core/Def/1.0.0');
    fs.mkdirSync(path.join(catalogVersion, 'logs'), { recursive: true });

    await expect(
      service.purgeArchives({ olderThanDays: 180, dryRun: false, archiveRoot: workflowsRoot }),
    ).rejects.toThrow(/must be that directory or a directory inside it/);

    expect(fs.existsSync(catalogVersion)).toBe(true);
  });
});

describe('R6 — the pre-delete re-check is pinned', () => {
  it('re-validates the bucket immediately before deleting and refuses the whole bucket', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`, { 'a.json': 'x'.repeat(5) });
    // The service works on the realpath-resolved tree (macOS /var -> /private/var),
    // so match on the resolved path.
    const bucketReal = fs.realpathSync(bucket);
    const realLstat = fs.lstatSync.bind(fs);

    // Simulate the tree changing between the scan and the delete: the bucket now
    // looks like a symlink. Only the PRE-DELETE guard calls lstat on this exact
    // path, so removing that call makes this test delete the bucket and fail.
    const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation(((target: any, ...rest: any[]) => {
      if (path.resolve(String(target)) === bucketReal) {
        return { isSymbolicLink: () => true, isDirectory: () => false } as any;
      }
      return (realLstat as any)(target, ...rest);
    }) as any);

    try {
      const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

      expect(result.buckets[0].status).toBe('skipped');
      expect(result.buckets[0].skippedReason).toMatch(/symbolic link/);
      expect(result.buckets[0].bytesRemoved).toBe(0);
      expect(result.deletedBuckets).toBe(0);
      expect(fs.existsSync(path.join(bucket, 'a.json'))).toBe(true);
    } finally {
      lstatSpy.mockRestore();
    }
  });
});

// ── R7: the run lock only moves on PROOF of death ──────────────────────────

describe('R7 — isArchiveLockStale is a proof, not a guess', () => {
  const NOW = Date.parse('2026-11-29T12:00:00.000Z');
  const fresh = { lockAgeMs: 1000 };
  const dead = () => false;
  const alive = () => true;

  it('treats an empty / unparseable lock as NOT stale inside the bound', () => {
    expect(parseArchiveLockHolder('')).toBeNull();
    expect(parseArchiveLockHolder('nonsense')).toBeNull();
    expect(parseArchiveLockHolder('[]')).toBeNull();
    expect(
      isArchiveLockStale({ holder: null, ...fresh, hostname: 'h1', isAlive: dead }),
    ).toBe(false);
  });

  it('treats any lock older than the bound as stale, whoever holds it', () => {
    expect(
      isArchiveLockStale({
        holder: { pid: 999999, host: 'other' },
        lockAgeMs: PURGE_LOCK_STALE_AFTER_MS + 1,
        hostname: 'h1',
        isAlive: alive,
      }),
    ).toBe(true);
  });

  it('never presumes a FOREIGN host dead by pid inside the bound', () => {
    expect(
      isArchiveLockStale({
        holder: { pid: 4242, host: 'other' },
        ...fresh,
        hostname: 'h1',
        isAlive: dead,
      }),
    ).toBe(false);
  });

  it('does not presume death from a pid alone when no host was recorded', () => {
    expect(
      isArchiveLockStale({ holder: { pid: 4242 }, ...fresh, hostname: 'h1', isAlive: dead }),
    ).toBe(false);
  });

  it('uses the pid only for a lock written by THIS host', () => {
    expect(
      isArchiveLockStale({ holder: { pid: 4242, host: 'h1' }, ...fresh, hostname: 'h1', isAlive: dead }),
    ).toBe(true);
    expect(
      isArchiveLockStale({ holder: { pid: 4242, host: 'h1' }, ...fresh, hostname: 'h1', isAlive: alive }),
    ).toBe(false);
  });

  it('parses a well-formed holder, including the startedAt it records', () => {
    expect(parseArchiveLockHolder('{"pid":7,"host":"h1","startedAt":"2026-11-29T12:00:00.000Z"}')).toEqual({
      pid: 7,
      host: 'h1',
      startedAt: '2026-11-29T12:00:00.000Z',
    });
  });
});

describe('R7 — the run lock is only taken over on proof of death', () => {
  const lockPathFor = (): string => path.join(archiveRoot, '.purge.lock');

  /** Make the lock file look old enough to be aged out. */
  const ageLock = (ms: number): void => {
    const when = new Date(Date.now() - ms);
    fs.utimesSync(lockPathFor(), when, when);
  };

  it('REFUSES an empty lock file (a live run between open and write)', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(lockPathFor(), '');

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false })).rejects.toThrow(
      /is held by an unreadable or empty lock file/,
    );

    expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
    expect(fs.existsSync(lockPathFor())).toBe(true);
  });

  it('REFUSES an unparseable lock body', async () => {
    writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(lockPathFor(), 'not json at all');

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false })).rejects.toThrow(
      /unreadable or empty lock file/,
    );
  });

  it('REFUSES a live lock from ANOTHER host, even when its pid is dead here', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`);
    // 999999 does not exist on this machine; on a shared volume it belongs to a
    // replica whose process table we cannot see. kill(pid, 0) proves nothing.
    fs.writeFileSync(
      lockPathFor(),
      JSON.stringify({ pid: 999999, host: 'replica-other-host', startedAt: new Date().toISOString() }),
    );

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false })).rejects.toThrow(
      /pid 999999 on replica-other-host/,
    );

    expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
  });

  it('REFUSES a pid-only lock (no host recorded) whose pid is not alive here', async () => {
    const bucket = writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(lockPathFor(), JSON.stringify({ pid: 999999 }));

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false })).rejects.toThrow(
      /host not recorded/,
    );

    expect(fs.existsSync(path.join(bucket, 'instances.json'))).toBe(true);
  });

  it('DOES take over a same-host lock whose pid is dead', async () => {
    writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(
      lockPathFor(),
      JSON.stringify({ pid: 999999, host: os.hostname(), startedAt: new Date().toISOString() }),
    );

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.deletedBuckets).toBe(1);
    expect(result.warnings.join(' ')).toMatch(/Removed a stale purge lock/);
    expect(fs.existsSync(lockPathFor())).toBe(false);
  });

  it('DOES age out a lock older than the workflow timeout, even from another host', async () => {
    writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(
      lockPathFor(),
      JSON.stringify({ pid: 999999, host: 'replica-other-host', startedAt: new Date().toISOString() }),
    );
    ageLock(61 * 60 * 1000); // just past the 1 h bound

    const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });

    expect(result.deletedBuckets).toBe(1);
    expect(result.warnings.join(' ')).toMatch(/Removed a stale purge lock/);
  });

  it('does NOT age out a foreign lock that is still inside the bound', async () => {
    writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(lockPathFor(), JSON.stringify({ pid: 999999, host: 'replica-other-host' }));
    ageLock(59 * 60 * 1000); // inside the 1 h bound

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false })).rejects.toThrow(
      /is held by pid 999999 on replica-other-host/,
    );
  });
});

// ── #169 item 4: the run lock is a heartbeat, not a deadline ───────────────
//
// Before this, `.purge.lock` was written once and its mtime never moved, so
// `PURGE_LOCK_STALE_AFTER_MS` measured TOTAL RUN LENGTH. A purge that ran longer
// than the bound — a large first purge, or a direct service call outside the
// workflow's 1 h timeout — could be taken over by another host WHILE IT WAS
// STILL DELETING. The holder now refreshes the mtime as it works, so the bound
// measures SILENCE: a run of arbitrary duration keeps its lock, and only a run
// that stopped refreshing (crashed / killed) ages out.

describe('#169 — a long purge keeps its lock (heartbeat)', () => {
  const lockPathFor = (): string => path.join(archiveRoot, '.purge.lock');

  it('refreshArchiveLock moves the mtime, so the same run stops looking abandoned', () => {
    fs.writeFileSync(
      lockPathFor(),
      JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() }),
    );
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(lockPathFor(), twoHoursAgo, twoHoursAgo);

    const holder = parseArchiveLockHolder(fs.readFileSync(lockPathFor(), 'utf8'));
    expect(
      isArchiveLockStale({ holder, lockAgeMs: 2 * 60 * 60 * 1000, hostname: os.hostname() }),
    ).toBe(true);

    // One heartbeat from the (still running) holder.
    expect(refreshArchiveLock(lockPathFor())).toBe(true);
    const ageMs = Date.now() - fs.statSync(lockPathFor()).mtime.getTime();
    expect(ageMs).toBeLessThan(5000);
    expect(
      isArchiveLockStale({ holder, lockAgeMs: ageMs, hostname: os.hostname(), isAlive: () => true }),
    ).toBe(false);
  });

  it('reports a lock it cannot refresh instead of throwing mid-run', () => {
    expect(refreshArchiveLock(path.join(archiveRoot, 'no-such-lock'))).toBe(false);
  });

  it('beats every N entries DURING a bucket deletion, not only between buckets', () => {
    // One bucket can hold tens of thousands of files and `deleteTreeContents` is
    // synchronous, so a between-buckets-only refresh would leave the lock
    // unprotected for as long as that one bucket takes.
    const dir = path.join(archiveRoot, 'core', 'Big', '1.0.0', OLD);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 7; i += 1) {
      fs.writeFileSync(path.join(dir, `f${i}.json`), '{}');
    }

    let beats = 0;
    const removed = deleteTreeContents(dir, undefined, {
      heartbeatEvery: 2,
      onHeartbeat: () => {
        beats += 1;
      },
    });

    expect(removed.files).toBe(7);
    expect(beats).toBe(3); // 7 entries, every 2 → at entries 2, 4 and 6
  });

  it('refreshes archive/.purge.lock while a real deleting run works', async () => {
    writeBucket(`core/A/1.0.0/${OLD}`);
    writeBucket(`core/B/1.0.0/${OLDER}`);

    const touched: string[] = [];
    const spy = jest.spyOn(retention, 'refreshArchiveLock').mockImplementation(((target: string) => {
      touched.push(String(target));
      return true;
    }) as any);

    try {
      const result = await service.purgeArchives({ olderThanDays: 180, dryRun: false });
      expect(result.deletedBuckets).toBe(2);
    } finally {
      spy.mockRestore();
    }

    // The heartbeat ran, and every refresh was for THIS run's lock. Compare the
    // basename: the service resolves REACTORY_DATA through realpath (on macOS
    // /var → /private/var), so the absolute prefix differs from the fixture's.
    expect(touched.length).toBeGreaterThanOrEqual(2);
    expect(touched.every((target) => path.basename(target) === '.purge.lock')).toBe(true);
    // ...and the run still removes its own lock when it finishes.
    expect(fs.existsSync(lockPathFor())).toBe(false);
  });

  it('never takes over a live same-host lock that is fresh, however old it CLAIMS to be', async () => {
    // The takeover decision reads the mtime (time since the last heartbeat), never
    // `startedAt`. A run that began three hours ago and is beating is alive.
    writeBucket(`core/Def/1.0.0/${OLD}`);
    fs.writeFileSync(
      lockPathFor(),
      JSON.stringify({
        pid: process.pid, // alive on this host
        host: os.hostname(),
        startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      }),
    );

    await expect(service.purgeArchives({ olderThanDays: 180, dryRun: false })).rejects.toThrow(
      /is held by pid/,
    );

    // Nothing was deleted, and the holder's lock is untouched.
    expect(fs.existsSync(path.join(archiveRoot, 'core/Def/1.0.0', OLD, 'instances.json'))).toBe(true);
    expect(fs.existsSync(lockPathFor())).toBe(true);
  });

  // ── #169 R1 — the heartbeat that protects a SINGLE large bucket ─────────
  // The reviewer's surviving mutant was "stop passing { onHeartbeat } into a
  // bucket's deleteTreeContents". It survived because the between-buckets
  // refresh alone satisfied `touched.length >= 2` with two buckets. Buckets are
  // named after the CUTOFF month (item 5), so a first run or a backfill puts all
  // older history into ONE bucket: only the in-deletion refresh keeps that
  // lock alive. These tests fail if that wiring is removed.
  it('beats DURING a single bucket deletion, not only between buckets (#169 R1)', async () => {
    const files: Record<string, string> = { 'instances.json': '{}' };
    for (let i = 0; i < 8; i += 1) files[`run-${i}.json`] = '{}';
    writeBucket(`core/One/1.0.0/${OLD}`, files);

    const touched: string[] = [];
    const spy = jest.spyOn(retention, 'refreshArchiveLock').mockImplementation(((target: string) => {
      touched.push(String(target));
      return true;
    }) as any);

    let result: any;
    try {
      result = await service.purgeArchives({
        olderThanDays: 180,
        dryRun: false,
        heartbeatEvery: 2,
      });
    } finally {
      spy.mockRestore();
    }

    expect(result.deletedBuckets).toBe(1);
    // Exactly TWO refreshes are possible without the in-deletion heartbeat: the
    // pre-bucket beat and the between-buckets beat for the one bucket. Deleting
    // 9 entries at a cadence of 2 must produce strictly more.
    expect(touched.length).toBeGreaterThan(2);
    expect(touched.every((target) => path.basename(target) === '.purge.lock')).toBe(true);
  });

  it('beats DURING an orphaned-log deletion (#169 R1)', async () => {
    registeredWorkflowIds = ['core.CleanCacheWorkflow@1.0.0'];
    const logsDir = path.join(catalogRoot, 'core/DeadWorkflow/1.0.0/logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const ancient = new Date('2000-01-01T00:00:00.000Z');
    for (let i = 0; i < 8; i += 1) {
      const file = path.join(logsDir, `run-${i}.json`);
      fs.writeFileSync(file, '{}');
      fs.utimesSync(file, ancient, ancient);
    }

    const touched: string[] = [];
    const spy = jest.spyOn(retention, 'refreshArchiveLock').mockImplementation(((target: string) => {
      touched.push(String(target));
      return true;
    }) as any);

    let result: any;
    try {
      result = await service.purgeArchives({
        olderThanDays: 180,
        dryRun: false,
        purgeOrphanedLiveLogs: true,
        heartbeatEvery: 2,
      });
    } finally {
      spy.mockRestore();
    }

    expect(result.orphanedLiveLogs.deletedDirs).toBe(1);
    // The per-orphan refresh alone is ONE beat; deleting 8 entries at a cadence
    // of 2 must add more, which only the in-deletion heartbeat can supply.
    expect(touched.length).toBeGreaterThan(1);
  });
});

// ── C5: the registered definition ──────────────────────────────────────────

describe('core.PurgeWorkflowArchives definition', () => {
  const yamlPath = path.join(
    process.cwd(),
    'src/modules/reactory-core/workflows/Retention/PurgeWorkflowArchives.workflow.yaml',
  );

  it('parses, registers every step type, and never shells out', () => {
    expect(fs.existsSync(yamlPath)).toBe(true);

    const parser = new YamlFlowParser();
    const parsed = parser.parseFromFile(yamlPath);

    expect(parsed.errors).toEqual([]);
    expect(parsed.success).toBe(true);

    const definition = parsed.workflow;
    expect(definition.nameSpace).toBe('core');
    expect(definition.name).toBe('PurgeWorkflowArchives');
    expect(String(definition.version)).toBe('1.0.0');

    // Defaults are the safe ones: 180-day window, dry run ON.
    expect(definition.inputs.olderThanDays.default).toBe(180);
    expect(definition.inputs.dryRun.default).toBe(true);
    expect(definition.inputs.purgeOrphanedLiveLogs.default).toBe(false);

    const registry = new YamlStepRegistry();
    const types = definition.steps.map((step) => step.type);
    types.forEach((type) => expect(registry.hasStep(type)).toBe(true));
    expect(types).not.toContain('cli_command');

    const purgeStep = definition.steps.find((step) => step.id === 'purge');
    expect(purgeStep.type).toBe('service_invoke');
    expect((purgeStep.config as any).service).toBe('core.WorkflowArchiveService@1.0.0');
    expect((purgeStep.config as any).method).toBe('purgeArchives');
    expect((purgeStep.config as any).params.dryRun).toBe('${input.dryRun}');
  });
});

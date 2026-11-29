# Workflow archive retention (Ticket C)

Implements REACTORY-302016408/20261121/3585990947 — *Purge workflow archives
older than N days (default 6 months), configurable cutoff*.

| Piece | Where |
|---|---|
| Service | `core.WorkflowArchiveService@1.0.0` — `services/Workflow/WorkflowArchiveService.ts` |
| Helpers / guards | `services/Workflow/archiveRetention.ts` |
| Workflow | `core.PurgeWorkflowArchives@1.0.0` — `workflows/Retention/PurgeWorkflowArchives.workflow.yaml` |
| Tests | `services/__tests__/WorkflowArchiveService.purgeArchives.test.ts` (+ `_plan.md`) |

Filesystem only. Nothing here reads or writes MongoDB.

## What a bucket is

The archive workflow writes:

```
<REACTORY_DATA>/workflows/archive/<namespace>/<name>/<version>/<YYYY-MM>/
    manifest.json
    <instance files>
```

`<YYYY-MM>` is the UTC month of the archive workflow's cutoff — the contents are
**at least** that old, and may be older (the first run sweeps all history into
one bucket). It is written once, by us. That only makes this purge more
conservative: a bucket named for a recent month is retained even when part of
its contents is older.

## Two clocks (C1)

| Mechanism | Window | Operates on | Default | Configured by |
|---|---|---|---|---|
| Archive workflow | 30 days | MongoDB → disk | 30 | `REACTORY_WORKFLOW_ARCHIVE_DAYS` |
| Purge workflow | 180 days | disk → deleted | 180 | `olderThanDays` input |

`assertPurgeWindow` refuses a run whose `olderThanDays` is **not strictly
greater** than the archive window. It throws before the archive root is even
resolved, so a typo cannot delete a month of archives:

```
Refusing to purge: olderThanDays (30) must be strictly greater than the archive
window (30 days). The purge deletes what the archive workflow wrote; a window at
or below the archive window would delete archives before the live data they
represent has been reclaimed. Use a larger olderThanDays (default 180) or fix
REACTORY_WORKFLOW_ARCHIVE_DAYS.
```

**The `archiveWindowDays` input may only RAISE the window.** The effective value
is `max(input, REACTORY_WORKFLOW_ARCHIVE_DAYS ?? 30)`. An input below the
configured value is ignored, because otherwise a caller could switch the
assertion off with the very parameter documented as "raising it can only make the
purge more careful" — `olderThanDays: 2, archiveWindowDays: 1` would have deleted
last month's bucket. The effective value is returned in
`result.archiveWindowDays`.

## Age comes from the bucket NAME (C2)

`mtime` changes on copy, rsync, restore-from-backup and on any tool that touches
the tree, so a restored archive would look brand new and be retained forever.

* A `YYYY-MM` bucket is old when **the whole month it holds** ends before the
  cutoff (`monthEndUtc < cutoff`). Using the month end rather than the month
  start keeps the newest bucket alive for the days it legitimately holds data.
* A directory whose name does not parse as `YYYY-MM` (legacy / hand-placed) falls
  back to `mtime` — specifically **`max(directory mtime, newest file mtime in the
  tree)`** — and the run logs a `warn` naming the directory, so the operator knows
  the age was guessed. The `max` matters: a directory's mtime does not move when a
  file *inside* it is rewritten, so a legacy directory holding an hour-old export
  would otherwise be aged from a stale directory stamp and deleted.
* All arithmetic is UTC. "6 months" is never computed in local time.

## Deletion procedure (C3)

For each bucket older than the cutoff:

1. `manifest.json` is read and `{bucket, instanceCount, bytes, archivedAt, ...}`
   is appended to `archive/purge.log.ndjson` **before** anything is deleted.
2. The bucket is walked (`deleteTreeContents`): files are unlinked, symlinks are
   unlinked (never followed), directories are removed bottom-up.
3. The bucket directory itself is removed last.

Never deleted: the archive root, the bucket's parent definition directory,
`manifest.index.json`, `purge.log.ndjson`, `.purge.lock`.

### Statuses

| Status | Meaning |
|---|---|
| `would-delete` | dry run; the bucket matches and nothing was touched |
| `deleted` | the bucket was removed completely |
| `partially-deleted` | the deletion **started and did not finish**; `bytesRemoved`/`filesRemoved` say what is gone, `failures` says what stopped it |
| `skipped` | a guard refused **before any byte was removed** |

A partial deletion sets `success: false` and adds a `PARTIAL DELETION` warning to
`result.warnings` and to the message. It is never reported as `skipped`, and a
run that partially deleted a bucket never says "No archive buckets … were found".

### Guards

| Guard | Refusal |
|---|---|
| `archiveRoot` not `<workflows>/archive` or below it | `PATH_GUARD` — this is an **allow-list**: it also refuses `<workflows>` itself (`/`, `../../` and symlink escapes fall out of the same check) and its live siblings `catalog`, `schedules`, `config` |
| bucket shallower than `<ns>/<name>/<ver>/<YYYY-MM>` | `BUCKET_GUARD` |
| bucket is a symlink / not a directory | `BUCKET_GUARD` |
| bucket resolves outside the root through a symlinked ancestor | `BUCKET_GUARD` |
| another purge holds `archive/.purge.lock` | `PURGE_LOCKED` |
| bucket holds `.lock` or `.archive.lock` | skipped (an archive run may be writing it) |

A deny-list could not express the root rule: `workflows/schedules` is neither
`workflows` nor `catalog`, and deleting it is exactly as destructive as deleting
the catalog. Archive buckets are written to one place, so that place is the only
legal root.

Bucket-level guards are re-checked immediately before deletion — the scan's
answer is never trusted on its own. Both the pre-delete re-check and the
`root === <workflows>` refusal are pinned by tests that fail if the guard is
removed.

### Locking (C6)

A deleting run takes `archive/.purge.lock` with `O_EXCL`. An existing lock is
**refused** unless this side can *prove* the holder is gone, and only two things
count as proof:

1. the lock file is older than `PURGE_LOCK_STALE_AFTER_MS` (1 h — the workflow's
   own `metadata.timeout`, so a legitimate run cannot outlive it), or
2. the lock names **this host** and its pid no longer exists.

Everything else refuses, including the two cases that must never be stolen:

* an **empty or unparseable** lock file — that is the window every live run
  passes through between `open('wx')` and `write()`, so taking it over lets two
  purges run over the same tree;
* a lock from **another host** (a replica sharing `REACTORY_DATA`) —
  `process.kill(pid, 0)` can only see this machine's process table, so a foreign
  pid proves nothing.

The lock body is `{pid, host, startedAt, olderThanDays}`. `host` is what makes (2)
sound; locks written before it existed are aged out instead. A takeover is
reported as a warning (`Removed a stale purge lock …`) and a refusal names the
holder (`is held by pid 999999 on replica-b`), so an operator can tell an overlap
from a crash. Tests cover the empty lock, an unparseable body, a foreign host with
a dead-looking pid, a pid-only legacy lock, a same-host dead pid (taken over) and
a lock aged past the bound (taken over).

**Heartbeat.** The age bound is measured from the lock FILE's mtime, and the run
refreshes that mtime after every bucket (and every orphaned-log directory). So the
age means *time since the holder last made progress*, not time since it started:
a purge that legitimately runs for hours keeps its lock, while a stalled one ages
out and can be recovered. Without this, a multi-GB first purge could outlive the
bound and be taken over by another host **mid-delete**.

The lock body is `{pid, host, startedAt, olderThanDays}`. `host` is what makes (2)
sound; locks written before it existed are aged out instead. A takeover is
reported as a warning (`Removed a stale purge lock …`) and a refusal names the
holder (`is held by pid 999999 on replica-b`), so an operator can tell an overlap
from a crash. Tests cover the empty lock, an unparseable body, a foreign host with
a dead-looking pid, a pid-only legacy lock, a same-host dead pid (taken over), a
lock aged past the bound (taken over), and the heartbeat itself (the lock is
touched once per bucket, and never on a dry run).

## `dryRun`

`dryRun` defaults to **true** and a dry run writes nothing at all: no lock file,
no audit record, no directory. It reports:

```ts
{
  buckets: [{ bucket, bytes, files, bucketMonth, ageSource, effectiveDate,
              ageDays, instanceCount, archivedAt, bytesRemoved, status }],
  bytes, oldest, newest,
  cutoff, olderThanDays, archiveWindowDays, archiveRoot,
  orphanedLiveLogs: { requested, dirs, bytes, registry },
  purgeLog, lock, warnings, durationMs, success, message
}
```

`bytes`, `oldest` and `newest` describe the buckets that are (or would be)
removed; a bucket skipped by a guard is listed with `status: 'skipped'` and a
reason, and is excluded from the totals.

## C4 — the orphaned live logs: **opt-in, off by default**

Decision recorded here as the ticket requires.

The tree also holds definition-scoped run logs under
`catalog/<ns>/<name>/<ver>/logs/`, and some of them belong to definitions that
are no longer registered — the largest single pile of reclaimable bytes.

**"Orphaned" is not "no YAML file".** Code workflows are registered from
TypeScript (`workflows.push(CleanCacheWorkflow.meta)`) and never have a YAML
file, so a YAML-only test flags every live code definition — including
`core.CleanCacheWorkflow`, which an earlier draft of this document wrongly gave as
the example of a dead one. A `logs` directory is a candidate only when **all** of
the following hold:

1. it is exactly `<catalog>/<ns>/<name>/<ver>/logs` (depth-checked);
2. `ns.name@ver` is **not registered** in the workflow registry
   (`core.ReactoryWorkflowService@1.0.0.getWorkflowRegistry()`), and

   > The registry read is **awaited**: `getWorkflowRegistry` is
   > `async … Promise<IWorkflowRegistryResponse>` on the real service. An earlier
   > revision only accepted a synchronous value, which meant production always
   > saw "a promise" and refused — the opt-in could never run. The test mock is
   > `async` for the same reason.
3. its version directory contains **no** `.yaml` / `.yml` file — both re-checked
   immediately before deletion, so a definition that reappears in between wins;
4. its **newest** log file is older than the cutoff;
5. it is not a symlink and does not resolve outside the catalog.

If the registry cannot be read, the sweep is **skipped entirely** (nothing
deleted) and the reason is reported in `warnings` and
`orphanedLiveLogs.registry.error`: orphan status cannot be decided without it.

It defaults to `false`: a live-but-temporarily-unregistered definition (during a
redeploy, or a definition being edited) would lose its logs. Enabling it is a
deliberate, separate decision — the workflow exposes it as its own input.

## C5 — why the workflow does not shell out

The ticket prefers a service over `cli_command rm -rf`, and that preference is
followed completely: `core.PurgeWorkflowArchives@1.0.0` is a thin driver
(`start → log → set_variable → service_invoke → log → end`). There is no
`cli_command`, no path interpolation and no `-rf` anywhere in the path from
workflow input to deletion. The service's own `deleteTreeContents` is the only
deletion primitive.

## C6 — scheduling

Not scheduled by this ticket. When it is:

* schedule it **less** often than the archive workflow (archive daily, purge
  monthly);
* the run-level `archive/.purge.lock` prevents two purges overlapping, and a
  bucket carrying `.lock` / `.archive.lock` is skipped, so a purge cannot race an
  archive writing the same bucket.

## Risks the operator owns

* **Irreversible.** There is no recycle bin. `dryRun: true` by default, the C1
  assertion and the root allow-list are load-bearing, not polish.
* **Backups.** If `reactory-data/backups/` includes the archive tree, purging
  locally does not free backup space, and a restore would resurrect purged
  buckets. Confirm retention policy with whoever owns backups before the first
  deleting run.
* **Clock skew.** Bucket names are UTC. Do not reason about "6 months" in local
  time.

## Running it

```bash
# Dry run (safe; the default):
bin/reactory workflow start core.PurgeWorkflowArchives@1.0.0 \
  --input='{"olderThanDays": 180}'

# Only to be run after the dry-run report has been reviewed:
bin/reactory workflow start core.PurgeWorkflowArchives@1.0.0 \
  --input='{"olderThanDays": 180, "dryRun": false}'
```

Audit trail: `<REACTORY_DATA>/workflows/archive/purge.log.ndjson` — one
`type: "bucket"` record per deletion (written before the bytes go), one
`type: "orphaned-logs"` record when that opt-in is used, and one `type: "run"`
summary per deleting run (which now also carries
`bucketsPartiallyDeleted`/`bytesPartiallyDeleted` and any `warnings`).

## Follow-ups once #167 (the archiver) lands

* **One window resolver, not two.** #167 and this PR each export their own
  `resolveArchiveWindowDays`/archive-window logic. After both merge, one should
  import the other (this module's version, which clamps with `max`).
* **One lock implementation, not two.** #167's
  `ArchiveManager/archiveIo.isLockStale` and this module's
  `isArchiveLockStale` implement the same host-aware rule. They agree today by
  construction; collapse them onto one exported helper.
* **Bucket naming.** #167 names a bucket after its cutoff; this doc now says so.
  If that ever changes to "the newest instance in the bucket", the age rule here
  (`monthEndUtc < cutoff`) needs the same change, and the conservative direction
  is to keep using the bucket name only when it is provably ≥ the contents' age.

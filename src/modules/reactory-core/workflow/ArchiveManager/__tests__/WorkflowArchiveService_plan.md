# Test plan — WorkflowArchiveService

Ticket: REACTORY-302016408/20261121/139462751 (Ticket B — archive workflow).
File under test: `src/modules/reactory-core/workflow/ArchiveManager/WorkflowArchiveService.ts`
(plus `archivePaths.ts` / `archiveIo.ts` helpers it composes).

## Why these tests exist

The feature deletes production history. The dangerous failure is not "the
archive wrote a wrong byte", it is "the row was deleted and the export never
happened". So the suite is built around the ORDER OF OPERATIONS contract in
`WorkflowArchiveService` (write → VERIFY → manifest → delete) and around the
acceptance criteria listed in the ticket. Every test asserts on the filesystem
AND on `deleteWorkflowInstances`, because a test that only asserts the return
value cannot distinguish "verified then deleted" from "deleted then hoped".

## Fixtures

- A real temporary `REACTORY_DATA` root (`fs.mkdtemp`), so the archive is
  exercised against the real tree layout
  `<root>/workflows/catalog/<ns>/<name>/<version>/logs/<id>.log`.
- A mock `IPersistenceProvider` exposing only what the service may use:
  `queryWorkflowInstances` and `deleteWorkflowInstances`.
- A fixed clock (`now`) so the cutoff → bucket name mapping is deterministic
  (`2026-11-01` minus 30 days = `2026-10`).

## Cases (→ acceptance criterion)

1. **Dry run reports the exact eligible count from the provider total; writes
   and deletes nothing.** Query returns `total: 67246` with one page; result
   reports 67246, `deleteWorkflowInstances` is never called, and the archive
   root does not exist.
2. **A batch round-trips.** NDJSON is written, gzipped, verified, logs are
   copied; decompressing the part yields exactly one line per document and each
   line parses to a document whose `_id` matches an archived log filename.
3. **A batch that fails verification leaves MongoDB untouched** (corrupted
   gzip). The verifier is replaced with a failing one; the run rejects with
   `ArchiveVerificationError`, `deleteWorkflowInstances` is never called, and the
   unverified part is removed so a rerun starts clean.
4. **A genuinely corrupt gzip is rejected by `verifyNdjsonGz`.** Direct test of
   the gate with a truncated/not-gzip file — no mocks.
5. **Re-running an interrupted archive is idempotent.** A second run that sees
   the same rows (the crash-between-write-and-delete window) adds no part, adds
   no duplicate manifest row, and only deletes.
6. **Missing log files are recorded, not fatal.** One instance has no log; the
   run succeeds, `logsMissing` is 1 and `manifest.missingLogIds` names the id.
7. **`hasMore` is accurate and a bounded run leaves the remainder intact.**
   `batchSize: 2`, `maxBatches: 1` over 5 rows archives/deletes exactly 2 and
   reports `hasMore: true` from the provider's remaining count.
8. **An empty eligible set is a clean no-op with a truthful message.** Success,
   zero counts, message says no instances were eligible, and nothing (not even
   `manifest.index.json`) is written.
9. **Live work is refused.** `statuses: [RUNNABLE]` throws; nothing is deleted.
10. **Salvage-blocked rows are neither archived nor deleted.** `skippedSalvage`
    is 1, only the other id is deleted, and the message names the hold-back.
11. **Each definition gets its own bucket + manifest**, and the root
    `manifest.index.json` lists both.
12. **A second part is appended, not rewritten** (`instances.002.ndjson.gz`),
    and a pre-existing `instances.ndjson.gz` is left byte-identical.
13. **Path helpers** — `parseWorkflowDefinitionId`, `bucketNameForCutoff`,
    `partFileName` — match the layout `InstanceResourceManager` writes.
14. **`findArchivedLogFileAnywhere`** locates a bucket log without a definition
    id (the B8 path for a run already deleted from the collection).

## Review round 2 additions

15. **F1 — a manifest row is not proof the payload exists.** `part` file deleted
    while `manifest.json` survives: the rerun must NOT delete (deleted === 0),
    must re-encode the row into `instances.002.ndjson.gz`, must repoint the
    manifest at it, and must flag the pruned part record `missing: true`. Mirrored
    for a deleted `<id>.log.gz` with `l: 1`. A control case asserts the one
    situation where the manifest IS sufficient (payload intact) still deletes.
16. **F2 — verification cannot be switched off.** With `verify: false` the run
    must still call `verifyPart` on the real part file, log that the flag is
    ignored, and record `verified: true` in the part record.
17. **F2 — end-to-end corruption.** A subclass truncates the written gzip; the
    real reader rejects it, the run throws, nothing is deleted, the part is
    removed and no manifest is written. (Replaces the earlier stub-only proof.)
18. **F5 — rotated segments.** `<id>.log`, `<id>1.log`, `<id>2.log` are all
    archived as `.log.gz`, `.1.log.gz`, `.2.log.gz`; a neighbouring `abc.log` is
    not mistaken for a segment of `id`; the manifest records `s: 3`.
19. **F10 — structured stop reason.** `maxBatches`, `noEligible`, `exhausted`,
    and `salvage` are each asserted, so a caller need not parse prose.

## Also covered in this folder

- `logResolution.test.ts` — the B8 decision (live / archived / missing) and the
  CDN gzip-decoding handler, because the resolver's own suite cannot run in a
  worktree without `reactory-telemetry` and generated client configs.
- `retentionOverlap.test.ts` — the B5 decision function.
- `ArchiveWorkflowRuns.definition.test.ts` — the shipped YAML parses, defaults
  every input, exposes no `verify` flag, and invokes the service (not a shell).

## Out of scope here

The GraphQL resolver wrapper (`WorkflowResolver.workflowInstanceLogFileUrl`) is
covered indirectly: case 14 proves the lookup it delegates to. The startup B5
guard is unit-tested separately in `retentionOverlap.test.ts` against the pure
decision function the runner uses.

## Follow-up #169 item 3 — one archive-window resolver

`resolveArchiveWindowDays` is no longer defined in this module: it is imported
and re-exported from `services/Workflow/archiveRetention.ts`, the same function
`core.PurgeWorkflowArchives@1.0.0` uses. That makes the archiver's window and the
purge's "two clocks" check literally the same decision.

Consequences pinned by tests:

* an explicit `olderThanDays` BELOW `REACTORY_WORKFLOW_ARCHIVE_DAYS` is ignored
  (raise-only clamp) — the archiver archives less, never more;
* an explicit value ABOVE it still wins;
* the re-exported function is the identical reference to the purge module's, so
  a future copy-paste of the parser fails the test rather than passing quietly;
* the invalid-window message now comes from `asPositiveIntegerParam`
  ("positive whole number of days"), which the input-validation test asserts.

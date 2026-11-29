# TDD plan — `core.WorkflowArchiveService.purgeArchives` (Ticket C)

Ticket: REACTORY-302016408/20261121/3585990947 — *Purge workflow archives older
than N days (default 6 months), configurable cutoff*. Round 2 incorporates the
review of PR #166 (R1–R6).

Fixture: every test builds a throwaway `<tmp>/workflows/archive` tree and points
`REACTORY_DATA` at `<tmp>`. Bucket month directories are computed relative to the
current clock (`now - 18 months`, `now - 1 month`) so the suite cannot rot as the
calendar moves.

## Acceptance criteria

| # | Test | Criterion |
|---|---|---|
| 1 | `dryRun` lists exactly the buckets that would be removed, with total bytes, deletes nothing | dry-run contract |
| 2 | an old bucket whose mtime was reset to now is still purged | age from the bucket NAME |
| 3 | a new-month bucket with an ancient mtime survives | age from the bucket NAME |
| 4 | refuses when `olderThanDays` is not strictly greater than the archive window | C1 |
| 5 | path-traversal: `/`, `../../`, symlink escape, catalog | C3 root guard |
| 6 | `manifest.index.json`, the archive root and the definition directory survive | C3.4 |
| 7 | the purge log records `{bucket, instanceCount, bytes, archivedAt}` before deleting | C3.1 audit |
| 8 | a bucket holding an archive `.lock` is skipped; `.purge.lock` refuses the run | C6 |
| 9 | orphaned live logs are untouched by default (and only swept when opted in) | C4 |
| 10 | legacy directories: fresh content keeps them, stale content purges them | C2 fallback |
| 11 | the definition parses, registers every step type, never shells out | C5 |

## Round 2 — the review's six findings

Each of these fails if the fix is reverted (verified by mutating the shipped code
and re-running the suite; the failing test is named in brackets).

| Finding | Test | Mutation that now fails |
|---|---|---|
| **R1** `archiveWindowDays` could lower the window | `cannot unlock a smaller olderThanDays by passing a lower archiveWindowDays`, `never reports an effective window below the configured one`, `still honours an override that RAISES the window` | override wins outright → 2 failures |
| **R2** a deletion that fails partway reported as `skipped`, summary said "none found" | `reports partially-deleted with the bytes actually removed and success: false` | partial branch disabled → 1 failure |
| **R3** "no YAML" flagged every registered CODE workflow as orphaned | `never treats a registered CODE workflow as orphaned (no YAML file, still live)`, `skips the sweep entirely … when the registry cannot be read` | registry check removed → 1 failure |
| **R4** legacy directories aged by their own mtime, not their contents | `keeps a legacy directory whose directory stamp is old but whose content is fresh`, `still purges a legacy directory whose content is genuinely old` | `max(dir mtime, newest content)` → dir mtime → 1 failure |
| **R5** any non-catalog directory under `workflows/` was accepted | `refuses a live sibling such as <workflows>/schedules`, `still accepts the archive root itself and a directory inside it` | deny-list root → 3 failures |
| **R6** two advertised guards had no test | `refuses archiveRoot equal to the workflows directory`, `re-validates the bucket immediately before deleting …` | remove root check → 1 failure; remove pre-delete re-check → 1 failure |

The two R6 tests simulate the tree changing between scan and delete by mocking
`fs.lstatSync` for one path only, so they fail by *deleting the bucket* when the
pre-delete re-check is removed — the behaviour, not the call, is asserted.

## Round 2 review (b27bcd2d) — R7 and R8

| Finding | Test | Mutation that now fails |
|---|---|---|
| **R7** the stale-lock takeover took an EMPTY lock (a live run between `open` and `write`) and a live lock from ANOTHER host (a replica sharing `REACTORY_DATA`) | pure: `treats an empty / unparseable lock as NOT stale inside the bound`, `never presumes a FOREIGN host dead by pid inside the bound`, `does not presume death from a pid alone when no host was recorded`, `uses the pid only for a lock written by THIS host`; end-to-end: `REFUSES an empty lock file`, `REFUSES an unparseable lock body`, `REFUSES a live lock from ANOTHER host …`, `REFUSES a pid-only lock …`, `DOES take over a same-host lock whose pid is dead`, `DOES age out a lock older than the workflow timeout`, `does NOT age out a foreign lock inside the bound` | round-2 rule restored → 8 failures; host check ignored → 5 failures |
| **R8** the registry read refused whenever `getWorkflowRegistry()` returned a promise, which the REAL service always does (it is `async`), so the opt-in sweep could never run in production | the context mock is now `async`, matching the real contract; `reports them on a dry run …`, `deletes them …` and the registered-code-workflow test now exercise the production shape | making the registry always unavailable → 2 failures |

The lock rule is now *proof* of death, not a guess: same-host + dead pid, or past the 1 h bound. Everything else refuses.

Non-goals (recorded so a reviewer does not look for them): restoring a purged
archive, off-host cold storage, and scheduling the workflow.

## Follow-up #169 (GH #169) — items 1, 3 and 4

| # | Criterion | Test | Mutation that now fails |
|---|---|---|---|
| 1 | `archiveWorkflowInstances` is role-guarded, and the SCHEDULED `core.ArchiveWorkflowRuns@1.0.0` path still runs retention | `services/Workflow/__tests__/ReactoryWorkflowService.test.ts` → `archiveWorkflowInstances authorisation (#169 item 1)`: refuses a no-role context; admits every role in `WORKFLOW_ARCHIVE_ROLES`; runs the REAL `archive` step parsed from the REAL YAML under a SYSTEM context; fails that step (deleting nothing) under a USER context | deleting `@roles(...)` → 2 failures; dropping `SYSTEM` from the list → 1 failure (the scheduled-path test) |
| 3 | exactly one `resolveArchiveWindowDays`; the archiver imports it; raise-only clamp kept | `workflow/ArchiveManager/__tests__/WorkflowArchiveService.test.ts` → `lets an explicit caller value RAISE the window, and only raise it (#169 item 3)` and `is the SAME resolver the purge uses (one implementation, imported)` | re-adding a local resolver → the identity test fails; letting the override win outright → the clamp test fails |
| 4 | `.purge.lock` cannot be stolen from a live run of arbitrary duration | `#169 — a long purge keeps its lock (heartbeat)`: mtime refresh un-stales a 2 h-old lock; `refreshArchiveLock` does not throw on a missing file; `deleteTreeContents` beats every N entries DURING a deletion; a real deleting run refreshes `.purge.lock`; a fresh lock naming a live same-host pid is refused however old its `startedAt` | removing the bucket/delete heartbeat → 1 failure (the service-level test) |

Fixture note: the service resolves `REACTORY_DATA` through `realpath`, so on
macOS the service's lock path is `/private/var/...` while the fixture's is
`/var/...`. The service-level assertion compares the lock file NAME, not the
absolute prefix.

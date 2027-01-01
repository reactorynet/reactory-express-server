# WP-04 — git read model test plan

Targets:

- `services/ReactoryWorkspaceService/git/runner.ts` — the allow-listed `execFile` runner
- `services/ReactoryWorkspaceService/git/read.ts` — status, branches, remotes, cache
- `services/ReactoryWorkspaceService/index.ts` — `readWithGit`, `gitInfo`, `gitBranches`
- `resolvers/ReactoryWorkspace/ReactoryWorkspaceResolver.ts` — the two git queries

Spec: `2026-12-31-workspace-definition-and-git-plan.md` §4.1, §4.3, decisions Q1
(per repository root, nested repos get their own badge) and D2 (remotes as web
URLs only).

## Behaviours to pin down

| # | Behaviour | Why |
|---|---|---|
| 1 | only the read subcommands run; every other subcommand and flag is refused before a process exists | git mutations are not this package's job, and `--exec` / `-c` run programs |
| 2 | a name on the command line must match git's ref-name rules — no leading `-`, no `..`, `@{`, `:(`, no whitespace | the spec's positional rule, applied to every argument |
| 3 | the spawn is `execFile('git', argv)` with `SAFE_CONFIG`, a `-C`, a timeout, a `maxBuffer`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0` | the platform's git security posture (`gitActivity.ts`) |
| 4 | `GIT_UNAVAILABLE` when `git` is not on the host, distinct from "not a repository" | the client shows a different message for each |
| 5 | `repositoryRoot` is `rev-parse --show-toplevel`, and null outside a work tree | Q1: git state belongs to a repository root |
| 6 | a plain directory containing two repositories reports null itself, and each child reports its own root and branch | Q1 nested-repo badge |
| 7 | status: branch, detached, ahead, behind, short head, dirty, changed count | acceptance criterion 1 |
| 8 | branches: current, local, remote-tracking, per-branch remote, tip sha and date, `origin/HEAD` skipped | acceptance criterion 2 |
| 9 | a remote carrying a token appears as `webUrl` only; the raw address is present only when it holds no userinfo | acceptance criterion 4 / D2 |
| 10 | a second read inside the TTL runs no git; a failed read is not remembered | acceptance criterion 6 |
| 11 | `readWithGit` fills each folder's repository, leaves a non-repository null, rolls several up on the workspace | acceptance criterion 1 |
| 12 | `gitInfo(workspace, path)` resolves any directory inside a listed folder, and refuses a path outside the folders, a traversal, a missing folder and a non-repository | acceptance criteria 3 and 5 |
| 13 | `gitBranches(workspace, folder)` accepts the folder's label, its path or any directory inside it | the client has all three at hand |
| 14 | a folder the workspace lists but the user may not reach is never handed to git | confinement (WP-01 `pathScope`) |
| 15 | a missing git degrades the workspace read to `git: null` but answers `GIT_UNAVAILABLE` on the git queries | the workspace file has nothing to do with git |
| 16 | both git queries are declared in the SDL and bound to the resolver map with USER/ADMIN auth | the resolver test harvests the decorator map |
| 17 | a repository git cannot read (a damaged index, status exit 128) degrades only that folder on a workspace read; `gitInfo`/`gitBranches` answer a coded `GIT_UNAVAILABLE` instead of rejecting | acceptance criterion 5 — one bad repository must not fail the query the explorer opens on |
| 18 | a repository with nothing committed yet reports no head and a clean tree | `rev-parse --short HEAD` fails there and "none" is the true answer |
| 19 | a detached HEAD lists its local branch with no current branch | the SDL says `current` is null when HEAD is detached |
| 20 | the cache is capped: past its limit the oldest reading is read again | the 500-entry bound is a claim that should be exercised |

## Out of scope

Git mutations (WP-07), credential storage (Q3), and the client badge (WP-10).

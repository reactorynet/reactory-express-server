# WP-07 — git mutations test plan

Targets:

- `services/ReactoryWorkspaceService/git/runner.ts` — the write allow-list and `runGitWrite`
- `services/ReactoryWorkspaceService/git/write.ts` — pull, push, branch create / checkout / delete,
  the per-repository mutex, the repository guards, git-stderr → code
- `services/ReactoryWorkspaceService/git/credentials.ts` — the `GIT_ASKPASS` shim, wallet resolution,
  token scrubbing
- `services/ReactoryWorkspaceService/git/rateLimit.ts` — the per-user mutation window
- `services/ReactoryWorkspaceService/index.ts` — the five service methods, audit, `credentialRef`
- `resolvers/ReactoryWorkspace/ReactoryWorkspaceResolver.ts` — the five mutations
- `graph/types/System/Workspace.graphql` — `ReactoryGitOperationSuccess`, `ReactoryGitOpResult`, the mutations

Spec: `2026-12-31-workspace-definition-and-git-plan.md` §4.3, §6;
`2026-12-31-user-secret-wallet.md` §4.3. Decision D2: no SSH keys.

Every git process in these tests is a real one, against temporary repositories with a bare local
remote — except where the test is about the allow-list, where the runner is a spy and the assertion
is that nothing was spawned at all. The one remote that wants authentication is a local HTTP server
that answers 401, so the suite needs no network.

## Behaviours to pin down

| # | Behaviour | Why |
|---|---|---|
| 1 | push, pull, create branch (with and without checkout), checkout, delete local branch, delete remote branch all succeed and the repository state proves it | acceptance criterion 1 |
| 2 | push or pull with no credential against a remote that answers 401 → `AUTH_FAILED`, in under a second, no hang and no crash | acceptance criterion 2 |
| 3 | a credential is offered the way git asks for it: the shim answers the username and the password prompt, and the server sees the token in the Basic header | D2 — the token reaches git, not a file |
| 4 | non-fast-forward push → `NON_FAST_FORWARD`, remote and local head unchanged | acceptance criterion 3 |
| 5 | pull over local changes git will not overwrite → `DIRTY_WORKING_TREE`, the local edit untouched | acceptance criterion 3 |
| 6 | branch that already exists → `BRANCH_EXISTS`; checkout of a missing branch → `BRANCH_NOT_FOUND`; unmerged branch without `force` → `BRANCH_NOT_MERGED`; branch with no upstream → `NO_UPSTREAM` | git's own refusals, coded |
| 7 | the checked-out branch cannot be deleted — `BRANCH_CHECKED_OUT`, and no process is spawned | clearer than git's version-dependent message |
| 8 | a second mutation on the same repository, in the same tick → `OPERATION_IN_PROGRESS`; one through a subfolder locks the repository root too | acceptance criterion 4 — the mutex |
| 9 | `index.lock` → `OPERATION_IN_PROGRESS` with the lock left alone; `MERGE_HEAD` → `CONFLICT`; `rebase-merge` → `OPERATION_IN_PROGRESS` | acceptance criterion 4 — do not fight git for its locks |
| 10 | every bad name (`-x`, `a..b`, `a@{b`, `a:(b`, whitespace, `\`, `/abs`, `.hidden`) is refused as `INVALID_BRANCH_NAME` before any process exists — branch, remote and start point alike | acceptance criterion 5, §6.2 |
| 11 | the write allow-list refuses `--force`, `--force-with-lease`, `-f`, `--exec`, `--upload-pack`, `-c`, `--mirror`, `--all`, `branch -m`, `checkout -- <path>`, and any refspec (`+main:main`, `:main`) | §6.2 — nothing here can force a push or run a program |
| 12 | the write spawn carries `SAFE_WRITE_CONFIG` (`core.hooksPath=/dev/null`, `credential.helper=`), `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=''`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_ALLOW_PROTOCOL=file:https:http`, a pinned `GIT_SSH_COMMAND` with `-F /dev/null`, `GIT_OPTIONAL_LOCKS=1`, a 45 s timeout and a capped buffer | §6.3, §6.4, §6.8 |
| 13 | the token is never in argv, never in a file the call leaves behind (the shim and its folder are gone), never in `.git/config`, and is scrubbed out of an error message when git echoes the remote URL back | acceptance criterion 6, §6.6 |
| 14 | the shim file is owner-only and executable (0700), holds no secret, and is removed even when the git command throws | §6.6 — a shim that cannot be executed offers no credential, and a 0600 file cannot be exec'd |
| 15 | deleting a branch a remote does not have → `BRANCH_NOT_FOUND`, the remote's refs byte-identical, the local branch untouched | acceptance criterion 7 |
| 16 | the service answers with the repository as the operation left it (a fresh read, cache cleared), and never with the token | §4.3 — `ReactoryGitOperationSuccess.git` |
| 17 | the audit record carries user, partner, workspace, folder, subcommand, sanitised args, outcome, code and duration — and no token, no wallet key, no remote URL, and `<rejected>` in place of an argument that was not a name | §6.9 |
| 18 | a refusal is audited too, and a failed audit does not undo a mutation that happened | §6.9 |
| 19 | the wallet is called only when `credentialRef` is given, with the caller's own id; a wallet refusal is `AUTH_FAILED` | WP-05, §4.3 |
| 20 | the workspace, the folder and the repository are confined: a workspace outside the user's roots, a folder the workspace does not list, a folder outside the roots, a folder that is not a repository, and no signed-in user are all refused | §6.5, WP-01 `pathScope` |
| 21 | a user over the mutation limit gets `RATE_LIMITED`, the branch is not created, and the refusal is audited; another user has their own window | §6.10 |
| 22 | the repository root a mutation acts on is confined: `git rev-parse --show-toplevel` answers with an ANCESTOR of the folder, so the root must sit inside a folder the workspace lists — refused `NOT_A_GIT_REPO`, no write spawned, otherwise | ticket constraint "every repo root must be inside a workspace folder"; without it a listed plain folder reaches whatever repository holds it (on this platform `APP_DATA_ROOT`, which is a git repository and holds the hosted home) |
| 23 | the writer checks the same confinement itself when it is given the folder list (defence in depth), takes the root as it is when it is not, and allows a root that is the folder or a subdirectory of it | the check lives where the root is computed; one layer can be refactored away |
| 24 | an unclassified git refusal reports `GIT_UNAVAILABLE` but never says git is missing — the message says git refused the command, and the scrubbed stderr is in `details` | a client or operator reading the code must not go looking for a missing binary |
| 25 | pull `--rebase` is a real path: a diverged branch is `NON_FAST_FORWARD` under `--ff-only` and rebases under `--rebase`; a start point must be a name (a rev expression like `main~1` is refused) | the option the API promises, exercised |
| 26 | the writer's defensive arms: an empty `rev-parse` answer, an unreadable repository, a blank path, a path that does not exist, a detached HEAD, a linked worktree whose `.git` is a file, a `.git` it cannot follow, a long or non-string name, a `WorkspaceError` from the runner passing through, an unknown error rethrown | the root is `git`-derived, so every way git can surprise this module is a branch that matters |
| 27 | the five mutations are declared in the SDL with `@auth(roles: ["USER", "ADMIN"])`, bound to the resolver map, and pass their arguments (including `credentialRef`, which is a wallet key) straight to the service | resolver contract |

## Out of scope

- A real HTTPS remote with a real token (no network in the suite; the 401 server and the wallet mock
  cover the same code path).
- SSH remotes — not supported by decision D2, and refused before a process starts.
- `git worktree`, submodules, LFS and `rebase --interactive` — none of them is on the allow-list.

## Residual risk (recorded for the security review)

A repository's own `.gitattributes` can name a smudge/clean or merge filter whose command lives in
that repository's `.git/config`; `git checkout` and `git pull --rebase` run it. Nothing in the
allow-list prevents that, because the filter's name is chosen by the repository, not by this
service — it is the same thing a developer runs by typing `git checkout` in that checkout. A future
package could close it by resolving the filters named in the work tree's `.gitattributes` and
refusing a checkout that would use one, or by running checkouts with `-c filter.<name>.<op>=`.
**Open security-review item, owner: whoever owns the WP-07 follow-up — not a footnote.**

## The askpass shim's file mode (F4)

The shim is written 0700, not 0600. git has to *execute* it, and a 0600 file is refused with
`fatal: cannot exec '.../askpass.sh': Permission denied`, which silently disables credential
injection for every authenticated remote. 0700 sets no group or other bit — the file is owner-only
— and it contains no secret: the token is only in the environment of the git child that runs it.
Stated precisely: 0700 is the most restrictive mode a script that is going to be executed by a
token-carrying child can have; it is not "as private as 0600", it is the tightest mode that works.

**If `os.tmpdir()` is mounted `noexec`** (a hardened host), git cannot exec the shim and every
authenticated remote degrades to `AUTH_FAILED` with no other symptom. Recorded here so the symptom
is recognised; the fix is a configurable shim root (e.g. `REACTOR_GIT_ASKPASS_DIR`) inside a
`noexec`-free, server-owned directory — deliberately not added in this package, because a
caller-supplied directory would be exactly the path-from-the-client this design forbids.

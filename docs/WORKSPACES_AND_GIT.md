# Workspaces and git

A **Reactory workspace** is a folder tree the user can browse, edit and run git
in, from the file explorer. This page is the one a maintainer reads: what a
workspace is, where it lives, how git authentication works, the security model
of the git runner, the known limitations, and the recorded results of the
end-to-end matrix (WP-11).

Owner: `reactory-core`. Code: `src/modules/reactory-core/services/ReactoryWorkspaceService/`
(service, `workspaceFile`, `pathScope`, `workspaceItem`, `git/{read,write,runner,credentials,rateLimit}.ts`),
resolver `resolvers/ReactoryWorkspace/ReactoryWorkspaceResolver.ts`, schema
`graph/types/System/Workspace.graphql`.

---

## 1. What a workspace is

A **standard VS Code `.code-workspace` file** and nothing else. It lists
`folders`; Reactory stores no keys of its own in it (decision **D1**), so a
workspace Reactory creates or edits opens normally in VS Code, and a workspace a
user already has opens normally here.

```jsonc
{
  // comments, key order, settings and extensions all survive an edit
  "folders": [
    { "name": "Server", "path": "./server" },
    { "name": "Client", "path": "./client" }
  ],
  "settings": { "editor.tabSize": 2 }
}
```

- **Files are not listed in the workspace.** Only folders are. What is inside a
  folder is the file explorer's business (and the workspace-scoped file API's —
  `scope: "workspace"`).
- **Removing a folder from a workspace is metadata only** (decision **D5**).
  `ReactoryRemoveWorkspaceFolder` rewrites the file and touches nothing on disk.
  Creating and deleting what is inside a folder are the separate, explicit
  `ReactoryWorkspace{CreateFolder,CreateFile,RenameItem,DeleteItem}` mutations.
- **A folder's label is metadata as well.** `ReactoryRenameWorkspaceFolder`
  changes the `name` on one `folders` entry and rewrites only that array: the
  entry keeps its `path` and its place in the list, and nothing on disk is
  renamed (a rename on disk is `ReactoryWorkspaceRenameItem`, for items *inside*
  a folder). Removing and re-adding the folder would append it to the end, which
  is why the relabel mutation exists. A blank `name` clears the alias, so the
  folder falls back to its own basename.
- **Deleting a workspace** deletes the `.code-workspace` file and nothing else.
  A path that is not a `.code-workspace` file is refused.
- **No discovery, no "recent workspaces"** (decision **Q2**). A client asks for a
  workspace by path. `ReactoryWorkspaceDefaultRoot` suggests where a *new* one
  should be saved.

### The JSONC-preserving save rule (decision D3)

A workspace file belongs to the user and is usually committed to git, so a
parse/serialise round trip is not acceptable: it would drop comments, reorder
keys and reformat `settings`, turning a one-folder edit into a file-sized diff.

**The rule: a write replaces only the byte range of the `folders` array's value,
and refuses rather than rewrites when it is not sure.**

`workspaceFile.ts` scans the text as JSONC (strings, line comments, block
comments, trailing commas, BOM and CRLF included), locates the `folders` array,
replaces exactly that span, and then re-parses the result and checks it is the
document it intended. If any of that fails the edit is refused with
`WORKSPACE_INVALID` and the file is left untouched. Comments, indentation, line
endings, key order, `settings` and `extensions` therefore survive every edit —
pinned by `__tests__/workspaceFile.test.ts` and, end to end through the service
calls the UI makes, by `__tests__/workspaceGitHardening.test.ts`
("row 4 — editing the folders through the service leaves the comments on disk").

---

## 2. Where a workspace lives (decision D4)

**The user chooses.** Reactory only suggests a default, and that default depends
on the install:

| Install | Suggested root | `source` |
|---|---|---|
| Desktop (`IS_DESKTOP_INSTALL=true`) | `~/.reactor/workspaces` | `desktop-home` |
| Hosted, `REACTOR_WORKSPACE_ROOT` set | `$REACTOR_WORKSPACE_ROOT/<userId>` | `reactor-workspace-root` |
| Hosted, `REACTOR_WORKSPACE_ROOT` **not** set | `~/.reactor/workspaces/<userId>` (the server account's home) | `hosted-home` |

`REACTOR_WORKSPACE_ROOT` is the documented default for a hosted install. The
root is refused outright — `ReactoryWorkspaceDefaultRoot` throws
`INVALID_PATH: The workspace root must not be inside APP_DATA_ROOT` — if it
resolves inside `APP_DATA_ROOT`, because that tree is what the CDN serves
(`pathScope.ts` `isUnderAppDataRoot`, `resolveWorkspaceRoot`; service
`defaultRoot`, `create`).

> **The CDN exposure ticket — REACTORY-302016408/20261231/4075309483**
> ("Hosted CDN serves all of APP_DATA_ROOT anonymously") **is the gate for
> hosted workspaces, and it has landed**: the `/cdn` router no longer ends in
> `express.static(APP_DATA_ROOT)`. It is now deny-by-default over the data root
> with an explicit allow-list (`src/express/routes/CDNRouter.ts:97-99`,
> `cdnAssetPolicy.ts` `CDN_PUBLIC_PREFIXES`, `cdnAssetGuard.ts`
> `denyNonPublicCdnStatic`), and a profile's `files/`, `home/`, `chats/` and
> `personas/` are owner-only. See `docs/CDN_ASSET_ACCESS.md`.
>
> The workspace root being **outside** `APP_DATA_ROOT` is still the rule, and is
> still enforced: the two are independent controls, and the workspace root is
> the one this feature owns.
>
> **Shipped default, confirmed (WP-11):** a hosted install with no
> `REACTOR_WORKSPACE_ROOT` falls back to the server account's home
> (`~/.reactor/workspaces/<userId>`) — also outside `APP_DATA_ROOT` — and logs a
> warning if the configured root resolves inside it. A desktop install uses
> `~/.reactor/workspaces`. Neither default is inside the CDN-served tree.
> `REACTOR_WORKSPACE_ROOT` is **not** in `config/reactory/env.sample` (that file
> is not tracked in this repository); it is documented here, which is why this
> paragraph exists.

**What a caller may reach.** Two roots, and only two — the user's own home
folder (the one `scope: "user"` serves) and the user's own workspace root
(`pathScope.ts` `workspaceScopeRoots`). Every path — the `.code-workspace` file,
a folder added to it, a file inside a folder, the repository root git reports —
is confined to those roots before it is used.

---

## 3. Git authentication

Reactory holds **no SSH key** and **no `~/.git-credentials`** (decision **D2**:
a key in a profile folder is published by the CDN — see §5). Git auth is an
**encrypted HTTPS token per user, in the user's secret wallet**, injected into
one git process and nothing else.

```
ReactoryWorkspaceGitPull(credentialRef: "github-pat")
        │
        │  credentialRef is a WALLET KEY, never a token
        ▼
ReactoryUserSecretService.resolveForUse(userId, key)      ← server-side only
        │
        ▼
credentials.ts  createGitAskPass(token)
        │   mkdtemp in os.tmpdir(), mode 0700, one file askpass.sh, mode 0700
        │   the file contains NO secret: it prints $REACTOR_GIT_TOKEN
        ▼
git child env:  GIT_ASKPASS=<shim path>   REACTOR_GIT_TOKEN=<token>
        │   the token is only ever in that child's environment
        ▼
finally: shim unlinked, temp dir removed
```

- **The token is never in argv** (a process list is world-readable), never in a
  file, never in `.git/config`, never in the workspace, never in a log, never in
  an audit record, never in a response. Anything git prints goes through
  `scrubToken` first — plain, URL-encoded and `base64(user:token)` forms
  (`git/credentials.ts:155`).
- **The askpass shim holds no secret.** It answers git's username prompt with
  `x-access-token` and its password prompt with the value of the environment
  variable the git child was given. It is created with `mkdtemp` (mode 0700) and
  deleted in a `finally` (`git/credentials.ts:93-120`, `:133`).
- **No credential → `AUTH_FAILED`.** `GIT_TERMINAL_PROMPT=0` and an empty
  `GIT_ASKPASS` are set by the runner, so a remote that wants a credential fails
  at once instead of prompting forever. Every way the wallet can refuse
  (not found, revoked, another user's entry, no `REACTORY_CREDENTIAL_KEY`) is
  reported as `AUTH_FAILED` with the reason (`git/credentials.ts:191-232`).
- **Remotes leave the server as web addresses only** — `remoteWebUrl` strips
  credentials, and `url` is present only when the configured address carries no
  userinfo at all (`git/read.ts` `remoteWebUrl`, `safeRemoteUrl`).
- **The transport policy is the deployment's** (`git/transport.ts`
  `gitTransportPolicy`, keyed on `isDesktop()` from `pathScope.ts`):
  - **hosted (default)** — `GIT_ALLOW_PROTOCOL=file:https:http` and a
    non-interactive `GIT_SSH_COMMAND` (`ssh -F /dev/null …`), so a remote that
    needs ssh is refused by git at the transport layer before ssh is started and
    is reported as `REMOTE_TRANSPORT_UNSUPPORTED` (not `AUTH_FAILED`: no
    credential was refused); any other transport (`git://`, an `ext::` remote
    helper) is `REMOTE_UNREACHABLE`.
  - **desktop (`IS_DESKTOP_INSTALL=true`)** — `GIT_ALLOW_PROTOCOL` adds `ssh`
    and **no** `GIT_SSH_COMMAND` is set, so git and ssh use the user's own
    `~/.ssh/config` and ssh-agent: the identity *is* the user's own credential,
    as it is for `git push` in a terminal. `-F /dev/null` there discards the
    `Host … / IdentityFile` block and fails with
    `Permission denied (publickey)`.
  The client learns which deployment it is talking to from
  `ReactoryWorkspaceGitInfo.sshAllowed`, beside each remote's `protocol`
  (`https` | `http` | `ssh` | `git` | `file` | `other`, read from the address —
  both `ssh://…` and the scp-like `git@host:path`).

### The rule: never store a secret in a profile folder

**Put no secret — no SSH key, no token, no `.env`, no `id_rsa` — in a Reactory
profile folder.** The profile home is inside `APP_DATA_ROOT`, which the CDN
serves; a secret written there is not private in the way a file on your own
machine is. The CDN allow-list (REACTORY-302016408/20261231/4075309483) makes
`profiles/<userId>/{files,home,chats,personas}/**` owner-only today, but the
rule stands, because a file in a workspace folder also reaches:

- **the AI provider** — a pinned or previewed file is loaded into a chat prompt;
- **the search index** — a catalogued folder is chunked and embedded;
- **backups** — `bin/backup.sh` / `bin/sync-data.sh` copy `APP_DATA_ROOT` in the
  clear;
- **git history** — a later `git add -A` commits it, and history is not erasable.

So: **a git token lives in the wallet** (`ReactoryUserSecrets` /
`ReactorySaveUserSecret`, encrypted with `utils/credential-encryption.ts`), and a
git mutation names it by `credentialRef`. Nothing in this feature offers a way to
"store git credentials here".

---

## 4. The feature flag (WP-11)

The whole feature — the git UI, the git mutations and the workspace CRUD UI — is
behind one flag, declared in `src/modules/reactory-core/index.ts` (`featureFlags`):

| | |
|---|---|
| id | `workspace-git` |
| FQN | **`core.WorkspaceGit@1.0.0`** (`nameSpace` `core`, `name` `WorkspaceGit`, `version` `1.0.0`) |
| default | **off** — the tenant must set `enabled: true, value: true` |
| read by | the client: `useReactoryFeatureFlag('core.WorkspaceGit@1.0.0', false)` (`ReactoryEffectiveFeatureFlags`) |

**Server-side enforcement** (`services/ReactoryWorkspaceService/featureFlag.ts`).
*Off* means absent, `enabled: false`, or a value that is not truthy — the same
rule the client's hook applies, so the two sides cannot disagree.

| Surface | Flag off |
|---|---|
| 5 git mutations (`…GitPull`, `…GitPush`, `…GitCreateBranch`, `…GitCheckout`, `…GitDeleteBranch`) | `FEATURE_DISABLED`, audited, no process spawned |
| 2 git read queries (`…GitInfo`, `…GitBranches`) | `FEATURE_DISABLED` |
| 4 workspace CRUD mutations (`ReactoryCreateWorkspace`, `…AddWorkspaceFolder`, `…RenameWorkspaceFolder`, `…RemoveWorkspaceFolder`, `…DeleteWorkspace`) | `FEATURE_DISABLED`, nothing written |
| 4 item CRUD mutations (`…CreateFolder`, `…CreateFile`, `…RenameItem`, `…DeleteItem`) | `FEATURE_DISABLED`, nothing written |
| `ReactoryWorkspace` (read) | still reads the file; **no git state at all** (`git: null` on the workspace and every folder), so no badge is drawn |
| `ReactoryWorkspaceDefaultRoot` | unaffected (it is a suggestion, not a write) |

Hiding the UI is a convenience; **the flag check on the server is the control** —
a script, a curl or a prompt-injected agent that calls the mutation directly gets
`FEATURE_DISABLED`. Pinned by
`__tests__/workspaceFeatureFlag.test.ts` (14 tests).

---

## 5. Security model (§6 of the plan) — one page

Git mutations are **arbitrary-code-execution adjacent**. They are not an open
door. Every row names the code that implements the rule and the test that would
fail if it regressed.

| # | Rule | Evidence | Pinned by |
|---|---|---|---|
| 1 | **No shell.** `execFile('git', argv)` only; never `exec`, never `sh -c`, never a string built from caller input. | `git/runner.ts:169` (read), `:397` (write); no `exec(`/`execSync`/`shell: true` anywhere in `git/` | `runner.test.ts` "spawns git directly with the safe config…" |
| 2 | **Allow-list the subcommand and validate every positional.** Read: `rev-parse`, `status`, `symbolic-ref`, `for-each-ref`, `remote`. Write: `fetch`, `pull`, `push`, `branch`, `checkout`. Flags are a per-subcommand regex list; names match `^[A-Za-z0-9][A-Za-z0-9._/-]*$`, may not start with `-`, and may not contain `..`, `@{`, `:(`. Refused **before** spawning. | `git/runner.ts:42-56` (`SAFE_GIT_NAME`, `isSafeGitName`), `:66` (`READ_COMMANDS`), `:120` (`assertReadArgs`), `:293` (`WRITE_COMMANDS`), `:335` (`assertWriteArgs`) | `runner.test.ts` "assertReadArgs — the allow-list" (8), "assertWriteArgs — the write allow-list (§6.2)" (5) |
| 3 | **Neutralise config that runs programs.** `-c core.fsmonitor=false -c log.showSignature=false -c core.pager=cat`; writes add `-c core.hooksPath=/dev/null -c credential.helper=`; `--no-verify` on push. | `git/runner.ts:36` (`SAFE_CONFIG`), `:228` (`SAFE_WRITE_CONFIG`); `git/write.ts` `push` args | `runner.test.ts` "…no hooks, no credential helper…"; **end-to-end** `workspaceGitHardening.test.ts`: a repository's own `core.fsmonitor` script does not run on a read, and a `post-checkout` + `pre-push` hook do not run (each with a control run that proves the hook/script *would* run without the override) |
| 4 | **Environment.** `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=''`, `GIT_OPTIONAL_LOCKS=0` for reads and `1` for writes; writes get `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, and the transport policy of the deployment: hosted `GIT_ALLOW_PROTOCOL=file:https:http` plus the pinned non-interactive `GIT_SSH_COMMAND` (`ssh -F /dev/null …`), desktop (`IS_DESKTOP_INSTALL=true`) `file:https:http:ssh` and **no** `GIT_SSH_COMMAND` at all. | reads `git/runner.ts` (`runGit`); writes `git/runner.ts` (`runGitWrite`, `gitTransportPolicy()`); policy in `git/transport.ts` | `runner.test.ts` ("…and no interactive env", "desktop: allows ssh and sets no GIT_SSH_COMMAND…", "lets the caller add to the child environment and nothing else"); `transport.test.ts`; `workspaceGitHardening.test.ts` (hosted ssh remote → `REMOTE_TRANSPORT_UNSUPPORTED`, desktop ssh remote no longer refused at the transport layer, `git://` → `REMOTE_UNREACHABLE`, `ext::` never executes) |
| 5 | **Confinement.** Every path — the workspace file, a folder, a file, a git cwd, and the repository root git reports — resolves through `fs.realpath` and must sit inside the user's home folder or the user's workspace root, and a repository root inside a folder the workspace lists. `..` is refused on the raw string before resolution. | `pathScope.ts:32` (`canonicaliseExistingPrefix`), `:52` (`isInsideOrEqual`), `:66` (`hasTraversal`), `:181` (`resolveScopedPath`); service `workspaceFile`, `workspaceDirectory:801`, `workspaceFolderRoot:845`, `listedFolders:762`, `confineRepositoryRoot:787`; `git/write.ts:534` (`confinedRoot`) | `pathScope.test.ts`; `ReactoryWorkspaceService.test.ts`; `workspaceGitWrite.test.ts` (a repository that holds the user's whole home is refused, and the ancestor is byte-identical afterwards) |
| 6 | **Credentials (D2).** An encrypted HTTPS token per user in the wallet; a mutation names it by `credentialRef`; the token reaches only a `GIT_ASKPASS` shim's *environment*, in a server-owned temp dir, deleted in a `finally`; no SSH key, no key path, no host ssh agent; `AUTH_FAILED` when there is none; remote URLs redacted in every response. | `git/credentials.ts:36-151` (`resolveGitToken`, `createGitAskPass`, `withGitAskPass`, `scrubToken`); `git/write.ts:175-183` (ssh/transport messages); `git/read.ts` `remoteWebUrl`, `safeRemoteUrl` | `credentials.test.ts`; `workspaceGitHardening.test.ts` "the wallet token reaches neither the repository, the audit record nor the response" |
| 7 | **Concurrency.** One mutation per repository at a time — an in-process mutex keyed by the realpath of the repository root (and of the folder asked for, so two folders of one repository cannot race); `index.lock`, `rebase-merge`/`rebase-apply` → `OPERATION_IN_PROGRESS`; `MERGE_HEAD`/`CHERRY_PICK_HEAD`/`REVERT_HEAD` → `CONFLICT`. | `git/write.ts:317` (`busy`), `:489` (`mutate`), `:551` (`busyError`), `:605` (`assertIdle`), `:618`, `:632`, `:656` (`gitDir`) | `write.test.ts` (mutex → `OPERATION_IN_PROGRESS`, lock detection); `workspaceGitWrite.test.ts` |
| 8 | **Timeouts and size.** Reads 15 s / 8 MB, writes 45 s / 2 MB; git's output is truncated before it becomes a message (2000 chars, 1500 in an error detail). | `git/runner.ts:29-30`, `:173-174`; `:237-238`, `:401-402`; `git/credentials.ts:169` (`truncateGitOutput`) | `runner.test.ts` (`options.timeout === GIT_WRITE_TIMEOUT_MS`, `maxBuffer > 0`) |
| 9 | **Audit.** Every git mutation — success **and** refusal — is written to `ReactoryAuditService` in a `finally`: user, partner, workspace, folder, subcommand, sanitised args, whether a credential was used, outcome, code, duration. No token, no remote URL, and a wallet key is never echoed. | service `gitMutation:602`, `:671`; `auditGitMutation:709`; `auditName` (a value that is not a git name is recorded as `<rejected>`) | `workspaceGitWrite.test.ts` (refusals audited with their code); `workspaceFeatureFlag.test.ts` (flag-off refusals audited); `workspaceGitHardening.test.ts` (no token, no wallet key in the record) |
| 10 | **Rate limit.** Per user, 60 mutations a minute, in-process, checked before anything else; `RATE_LIMITED`. A refused call is audited and does not consume budget. | `git/rateLimit.ts:24` (`GIT_MUTATION_LIMIT`), `:48` (`check`); service `:623` | `rateLimit.test.ts`; `workspaceGitWrite.test.ts` "rate limiting (§6.10)" |
| 11 | **Never take a secret path from the client.** No mutation accepts an SSH key path, a `GIT_SSH_COMMAND`, or an ssh config path; there is no ssh path in the feature at all. | `Workspace.graphql:319`, `:326`, `:333`, `:336`, `:347` — the five git mutations take `workspace`, `folder`, names and `credentialRef` only | `ReactoryWorkspaceResolver.test.ts` (every SDL field is bound, none takes a path or a secret) |
| 12 | **The workspace root is outside the CDN-served tree.** `REACTOR_WORKSPACE_ROOT/<userId>` on hosted; the root is refused if it resolves under `APP_DATA_ROOT`; the CDN is deny-by-default over the data root. | `pathScope.ts:104` (`resolveWorkspaceRoot`), `:121` (`isUnderAppDataRoot`), `:149` (`workspaceScopeRoots`); service `defaultRoot`, `create`; `src/express/routes/CDNRouter.ts:97-99`, `cdnAssetPolicy.ts` | `ReactoryWorkspaceService.test.ts` ("suggests REACTOR_WORKSPACE_ROOT/<userId> when hosted, outside APP_DATA_ROOT", "refuses a workspace root inside APP_DATA_ROOT"); `workspaceGitHardening.test.ts` (hosted row) |

### Findings from the WP-11 review

| # | Finding | Disposition |
|---|---|---|
| F1 | An `ssh` remote was reported as `GIT_UNAVAILABLE` / "git refused the command", while the schema, `runner.ts` and `write.ts` all promised `AUTH_FAILED`. Measured: git itself refuses the transport (`fatal: transport 'ssh' not allowed`) because of `GIT_ALLOW_PROTOCOL`, so **no ssh process is ever started** — the hole was in the answer, not in the boundary. | **Fixed.** On a hosted server `transport 'ssh' not allowed` is classified as `REMOTE_TRANSPORT_UNSUPPORTED` with `SSH_NOT_SUPPORTED_MESSAGE` (REACTORY-302016408/20270101/2877480512 — `AUTH_FAILED` says a credential was refused, and here nothing was connected to), and any other `transport '…' not allowed` as `REMOTE_UNREACHABLE`; the two docstrings that claimed "refused before a process starts" now say what actually happens. Pinned by `workspaceGitHardening.test.ts`. |
| F2 | The runner pinned `GIT_ALLOW_PROTOCOL=file:https:http` and `GIT_SSH_COMMAND='ssh -F /dev/null …'` unconditionally, so on a **desktop install** (server on the user's own machine, as the user) an ssh remote was refused *and* the pinned ssh command discarded the user's `~/.ssh/config` (`Host github.com` → `IdentityFile`) — a terminal `git pull` worked while the service's did not. | **Fixed** (REACTORY-302016408/20270101/2877480512). The policy is deployment-aware (`git/transport.ts`): desktop allows `ssh` and sets no `GIT_SSH_COMMAND`. Measured on this machine: `runGitWrite` fetch of `git@github.com:reactorynet/reactory-express-server.git` succeeds with `IS_DESKTOP_INSTALL=true` and is refused with `fatal: transport 'ssh' not allowed` without it. Pinned by `transport.test.ts`, `runner.test.ts` and `workspaceGitHardening.test.ts`. |
| F2 | `REACTOR_WORKSPACE_ROOT` was documented nowhere a hosted operator would look (`config/reactory/env.sample` is not tracked in this repository). | **Fixed here** — §2 of this page, and the fallback behaviour is stated. |
| F3 | The feature had no flag: a tenant could not turn it off, and there was no single switch for the UI. | **Fixed here** — §4. |
| F4 | The in-process mutex and the rate limiter are **per server process**: a second process on one host has its own lock and its own window. | **Accepted and documented** (§6, and `git/rateLimit.ts:1-12`). A shared lock would need a store the git runner does not have. |
| F5 | `REACTOR_WORKSPACE_ROOT` inside `APP_DATA_ROOT` is *refused* rather than silently served, which means a hosted install that configures it that way gets no workspaces at all until it is fixed. | **Accepted** — the alternative is a silent leak. The refusal names the variable to change; the log line says why. |

---

## 6. Known limitations

- **No workspace discovery or "recent workspaces"** (Q2). A client asks for a
  workspace by path; there is no scan of the filesystem for `.code-workspace`
  files and no list to query. The default root (§2) is only a suggested *save*
  location.
- **No individual files in a workspace** (D1). `folders` only — Reactory adds no
  keys to the file, and a single-file entry is not a thing a workspace can hold.
- **No SSH keys stored by the server** (D2). Hosted git auth is an HTTPS token
  in the wallet; an ssh remote cannot be used there
  (`REMOTE_TRANSPORT_UNSUPPORTED`), and no code path accepts a key, a key path or
  an ssh config path. A desktop install (`IS_DESKTOP_INSTALL=true`) is the
  exception by scope rather than by rule: the server runs on the user's own
  machine as the user, so ssh uses their own config and agent — the server still
  stores no key and still takes none from a client.
- **No commit, merge, rebase, stash or conflict-resolution UI.** The git surface
  is: read state, list branches, pull (`--ff-only` or `--rebase`), push (never
  forced), create a branch, check one out, delete one (local and remote). A
  conflicted repository is refused with `CONFLICT`; a diverged branch is
  `NON_FAST_FORWARD`; neither is resolved for the user.
- **No `git clone` and no repository creation**, and no worktree management —
  those live elsewhere (`reactory-reactor`).
- **No agent/macro awareness of the active workspace** (F7, out of scope).
- **The git mutex and the rate limiter are per process** (F4 above).
- **The admin `ServerFileExplorer` is untouched** — it is not a workspace view.
- **A `pull` that needs an author identity reports `GIT_UNAVAILABLE`** with the
  message "git has no author identity…" — because the child runs with
  `GIT_CONFIG_GLOBAL=/dev/null` and takes no identity from the host.

---

## 7. The end-to-end matrix (WP-11, recorded)

Run against real repositories on disk through `ReactoryWorkspaceService` — the
same calls the resolvers make. Reproduce with:

```
REACTORY_SERVER=$(pwd) ./bin/jest.sh reactory local "workspaceGitHardening" --no-coverage
```

**Result of the recorded run: 13 tests, 13 passed, 0 failed**
(`workspaceGitHardening.test.ts`, 14.9 s, git 2.50.1, macOS).

| Matrix row | What was exercised | Recorded result |
|---|---|---|
| **1 — one git folder + one non-git folder: badge** | `readWithGit` over a workspace listing `./app` (a clone of a bare remote) and `./notes` (a plain folder) | `folders[0].git` = `{isGitRepo: true, branch: 'main', dirty: false, changedCount: 0, repositoryRoot: <app>}`; `folders[1].git` = `null`; the workspace roll-up reports `{isGitRepo: true, branch: 'main'}`. **Pass** |
| **1 — expand** | `gitInfo` on the git folder and on the plain folder | `gitInfo(app)` → `repositoryRoot: <app>`; `gitInfo(notes)` → `NOT_A_GIT_REPO`. `gitBranches(app)` → `current: 'main'`, `origin/main` among the remote-tracking branches. **Pass** |
| **1 — nested repo** | `notes/tool`, a repository inside the plain folder (Q1) | `gitInfo(notes/tool)` → `repositoryRoot: <notes/tool>`, `isGitRepo: true` — its own badge, while the folder above it still reports `git: null`. **Pass** |
| **2 — real remote: push** | a local commit pushed to the bare remote | `ok: true`, message `Pushed to the remote.`, and the remote's `refs/heads/main` equals the local `HEAD`. **Pass** |
| **2 — create branch** | `gitCreateBranch({name: 'feature/e2e', checkout: true})` | `ok: true`, `git.branch === 'feature/e2e'`. **Pass** |
| **2 — delete local branch** | `gitDeleteBranch({name: 'feature/e2e', remote: 'origin', deleteRemote: true})`, after returning to `main` | gone from the clone's `refs/heads`. **Pass** |
| **2 — delete remote branch** | the same call | gone from the bare remote's `refs/heads`. **Pass** |
| **2 — pull** | a second clone pushes; the workspace's clone is behind | `gitPull` → `ok: true`, message `Fast-forwarded from the remote.`, local `HEAD` equals the remote's, the new file is on disk. **Pass** |
| **3 — hosted: folder outside the user home** | `IS_DESKTOP_INSTALL` unset, `APP_DATA_ROOT=<tmp>/app-data`, `REACTOR_WORKSPACE_ROOT=<tmp>/reactor-workspaces` | `defaultRoot()` → `<root>/<userId>`, `source: 'reactor-workspace-root'`, not under `APP_DATA_ROOT`. `create()` with a folder at `<root>/<userId>/projects/demo` → `ok`, folder `exists: true`, and neither the workspace file nor the folder is under `APP_DATA_ROOT`. A folder outside both roots → `PATH_OUTSIDE_WORKSPACE`. **Pass** |
| **3 — hosted: preview/edit (WP-02)** | the workspace-scoped file API (`ReactoryFileService` `scope: 'workspace'`) over the same roots | covered by the WP-02 suites, re-run for this ticket: `workspaceScope.test` **3 suites, 61 tests, all passed** |
| **4 — comments survive a UI edit** | `addFolder` + `removeFolder` on a `.code-workspace` carrying a `//` comment, a `/* */` comment, a trailing comma and `settings` after `folders` | the comment lines on disk before and after are byte-identical, `settings` and `extensions` intact, `./app` and `./extra` present, `./notes` gone. **Pass** |

**Not covered by this run — needs the client (cross-repo).** The matrix rows that
are *drawn* (the badge component, the expand interaction, the branch dialog, the
create-workspace dialog) live in `reactory-pwa-client` and are not in this
repository: this run proves the data and the mutations behind them. Filed as
**REACTORY-302016408/20270101/157724656** — "Client: gate the workspace/git UI
behind core.WorkspaceGit@1.0.0 and confirm the WP-11 UI matrix rows". The client
rows to confirm there are: no badge and no git context menu when
`useReactoryFeatureFlag('core.WorkspaceGit@1.0.0', false)` is false, the workspace
CRUD dialog hidden when the flag is off, and the badge/expand/nested rendering
over the payload recorded above.

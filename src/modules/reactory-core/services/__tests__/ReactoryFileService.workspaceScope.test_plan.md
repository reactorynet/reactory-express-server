# `ReactoryFileService.workspaceScope.test.ts` — TDD Plan

**Target:** `src/modules/reactory-core/services/ReactoryFileService.ts`
**Methods under test:** `readFileContent`, `writeFileContent`, `resolveScopedPath`
**Spec:** WP-02 (`workspace/specs/2026-12-31-workspace-definition-and-git-plan.md` §3 F3, §4.2, §4.3)
**Depends on:** WP-01 — `ReactoryWorkspaceService/pathScope.ts` (`resolveScopedPath`,
`workspaceScopeRoots`) and `ReactoryWorkspaceService/workspaceContent.ts`.

## The defect being fixed (F3)

`scope: "user"` confines a path to the caller's home folder, so a workspace folder
that sits *outside* home lists in the explorer but cannot be read or written. On a
hosted install (home root under `APP_DATA_ROOT`, not `os.homedir()`) that is every
workspace file. `scope: "workspace"` confines the path to the folders the
`.code-workspace` file lists instead.

## Fixture strategy

A real temp tree (`fs.mkdtempSync`), because symlink escapes cannot be faked:

```
<tmp>/app-data/                                 APP_DATA_ROOT
<tmp>/app-data/profiles/<uid>/files/<pid>/home/ caller's home (user scope)
<tmp>/app-data/profiles/<other>/files/<pid>/home/ the other user's home
<tmp>/workspace-root/<uid>/demo.code-workspace  REACTOR_WORKSPACE_ROOT/<userId>
<tmp>/workspace-root/<other>/other.code-workspace
<tmp>/projects/demo/                            workspace folder, OUTSIDE home and
                                                outside APP_DATA_ROOT
<tmp>/projects/demo/escape -> <tmp>/projects/outside   symlink that escapes
<tmp>/projects/outside/secret.txt               the file the symlink aims at
<tmp>/secret.txt                                plain file outside every root
```

Env: `APP_DATA_ROOT=<tmp>/app-data`, `REACTOR_WORKSPACE_ROOT=<tmp>/workspace-root`,
`IS_DESKTOP_INSTALL` deleted (the hosted layout, which is the failing one). All
restored in `afterEach`.

The workspace file is written in the JSONC dialect VS Code emits (`//` header,
trailing comma) so the shared reader is exercised, and lists the absolute folder
`<tmp>/projects/demo` — an absolute entry is what makes a folder outside home
possible in the first place.

## Mock context

Same shape as `ReactoryFileService.content.test.ts` (`user._id`, `partner._id`,
`partner.key`, `hasRole`, log fns), with **no** ADMIN/DEVELOPER role: workspace
scope must not need an elevated role.

Two contexts per test file: `ownerCtx` (owns `demo.code-workspace`) and
`otherCtx` (a second user id — owns nothing in `demo`'s tree).

## Test cases

### Acceptance 1 — a workspace file outside home works for its owner

1. **reads a file inside a workspace folder outside home** — `readFileContent(<projects/demo/README.md>, 'workspace', <workspace file>)` returns the content, its sha256-16 revision and its mimetype.
2. **does not require ADMIN/DEVELOPER** — the same call succeeds on a context whose `hasRole` is always false.
3. **writes a file inside a workspace folder outside home** — `writeFileContent(<projects/demo/src/new.ts>, 'export {}', undefined, false, 'workspace', ws)` creates it on disk; a subsequent read returns it.
4. **honours `baseRevision` in workspace scope** — stale revision throws `STALE_REVISION`; `force: true` overrides.
5. **resolves a relative path against the first listed folder** — `readFileContent('README.md', 'workspace', ws)`.
6. **`resolveScopedPath(path, 'workspace', ws)` returns the canonical absolute path** — the spelling every file operation must use.

### Acceptance 2 — nothing outside the workspace folders is reachable

7. **a path outside every workspace folder is refused with `PATH_OUTSIDE_WORKSPACE`** (e.g. `<tmp>/secret.txt`), and no read happens.
8. **a write outside the workspace folders is refused with `PATH_OUTSIDE_WORKSPACE`** and creates no file.
9. **`..` traversal is refused with `INVALID_PATH`** — both a relative `../outside/secret.txt` and an absolute `<projects/demo>/../outside/secret.txt` (the raw string is checked before `path.resolve` collapses it).
10. **a symlink that escapes the folder is refused with `PATH_OUTSIDE_WORKSPACE`** — `<projects/demo>/escape/secret.txt` realpaths outside every folder.
11. **a workspace that lists no folders fails closed** — `PATH_OUTSIDE_WORKSPACE`, not "allow everything".

### Acceptance 3 — another user cannot use the workspace

12. **the other user naming the owner's workspace file is refused** — `PATH_OUTSIDE_WORKSPACE`: the file is neither in their home nor in their own `REACTOR_WORKSPACE_ROOT/<other>`.
13. **the other user's own workspace file cannot reach the owner's folder** — their workspace lists `<projects/demo>`, but a workspace they create is confined to what it lists; the case that matters is that *the owner's* workspace file is unreachable to them (11). Additionally: a workspace file planted outside both roots (`<tmp>/secret.code-workspace`) is refused with `PATH_OUTSIDE_WORKSPACE` for everyone.
14. **a workspace file that does not exist is `WORKSPACE_NOT_FOUND`**, and one that is not a workspace (`WORKSPACE_INVALID`) never grants access.

### Argument and authentication edges

15. **`scope: 'workspace'` with no `workspace` argument is `INVALID_PATH`** (refused, never defaulted).
16. **unauthenticated caller is `ACCESS_DENIED`** (context `user = null`).
17. **`scope: 'server'` and `scope: 'user'` are unchanged** — asserted here as a guard: `'user'` cannot read the workspace file outside home (`FILE_NOT_FOUND`), `'server'` still needs ADMIN.

### Coverage

Every branch of the new workspace arm of `resolveContentPath` (authenticated,
`WorkspaceError` mapping, successful resolution), both branches of
`assertContentAccess('workspace')`, and the shared guard it calls.

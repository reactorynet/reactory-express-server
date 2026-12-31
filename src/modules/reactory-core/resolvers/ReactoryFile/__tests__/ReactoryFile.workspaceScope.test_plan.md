# `ReactoryFile.workspaceScope.test.ts` — TDD Plan

**Target:** `src/modules/reactory-core/resolvers/ReactoryFile/ReactoryFile.ts`
**Resolvers under test:** `ReactoryReadFile`, `ReactoryWriteFile`, `ReactoryOpenFileSession`
**Spec:** WP-02 (finding F3) — acceptance criterion 3 and 6 ("resolver auth")

## What this covers

The resolver is the only place the `workspace` argument of the GraphQL schema
becomes a service call, and the only place the authorisation *before* that call
happens — `ReactoryOpenFileSession` checks roles itself, while
`ReactoryReadFile` / `ReactoryWriteFile` delegate the check to the service.

Two things must hold:

1. `workspace` is threaded through to `readFileContent`, `writeFileContent`,
   `sessionIdFor` and `openSession` **only** for `scope: "workspace"`; the
   server-scope and user-scope call shapes stay byte-for-byte what they were
   (existing `ReactoryFile.content.test.ts` assertions stay untouched).
2. A workspace call without a signed-in user, or without a `workspace`
   argument, is refused before any service is called, and a service-side
   `PATH_OUTSIDE_WORKSPACE` surfaces as `ReactoryFileError`.

## Fakes

As in `ReactoryFile.content.test.ts`: `fileService` with mocked
`readFileContent` / `writeFileContent`, `transportManager` with mocked
`openSession` / `closeSession` / `noteLocalWrite` / `sessionIdFor`, and a
`context.getService` that returns them by FQN. Contexts with and without the
ADMIN role (workspace scope must not need one).

## Test cases

### ReactoryReadFile

1. **forwards `workspace` for `scope: workspace`** — `readFileContent(path, 'workspace', ws)`.
2. **does not forward it for `scope: user`** — `readFileContent(path, 'user')` only two arguments.
3. **maps `PATH_OUTSIDE_WORKSPACE` to `ReactoryFileError`** — code and message preserved.
4. **maps `INVALID_PATH` (traversal) to `ReactoryFileError`**.

### ReactoryWriteFile

5. **forwards `workspace` to `writeFileContent` and `sessionIdFor` for `scope: workspace`** — six arguments each.
6. **keeps the two-argument read / five-argument write call shape for other scopes** — `workspace` not passed.
7. **a workspace write without ADMIN succeeds** — `hasRole` false, still calls the service.

### ReactoryOpenFileSession

8. **workspace scope without an authenticated user is `ACCESS_DENIED`** — manager not called.
9. **workspace scope without a `workspace` argument is `INVALID_PATH`** — manager not called.
10. **workspace scope happy path** — `openSession` receives `{ path, user, partner, scope: 'workspace', workspace }`.
11. **user scope still passes exactly `{ path, user, partner, scope }`** (no `workspace` key).
12. **a manager `PATH_OUTSIDE_WORKSPACE` surfaces as `ReactoryFileError`**.

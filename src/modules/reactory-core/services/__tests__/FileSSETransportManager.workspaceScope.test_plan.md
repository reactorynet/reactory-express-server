# `FileSSETransportManager.workspaceScope.test.ts` — TDD Plan

**Target:** `src/modules/reactory-core/services/FileSSETransportManager.ts`
**Spec:** WP-02 (finding F3) — acceptance criterion 4 and 6 ("SSE path")
**Depends on:** `ReactoryWorkspaceService/workspaceContent.ts` (`resolveWorkspaceContentPath`).

## What must be true

The SSE channel is how the editor *saves and reloads* a file. A workspace file
gets a session only if the transport manager resolves the path the way the file
service does — through the workspace's folder allow-list — and the session id it
derives from that resolved path is what `ReactoryWriteFile` looks up when it
suppresses the originator's own echo (`sessionIdFor` / `noteLocalWrite`).

## Fixture strategy

Same real-temp-tree approach as the file-service test (`fs.mkdtempSync`), with
`chokidar` mocked exactly as `FileSSETransportManager.test.ts` does, plus the
`MockWatcher` / `MockResponse` helpers copied from it.

```
<tmp>/app-data/                                 APP_DATA_ROOT
<tmp>/app-data/profiles/<uid>/files/<pid>/home/ caller's home (user scope)
<tmp>/workspace-root/<uid>/demo.code-workspace  REACTOR_WORKSPACE_ROOT/<userId>
<tmp>/projects/demo/                            workspace folder, outside home
<tmp>/projects/outside/secret.txt               target of the escaping symlink
<tmp>/projects/demo/escape -> <outside>         symlink that escapes
```

Env: `APP_DATA_ROOT`, `REACTOR_WORKSPACE_ROOT`, `IS_DESKTOP_INSTALL` deleted.

## Test cases

1. **opens a session for a workspace file outside home** — `openSession({ scope: 'workspace', workspace })` returns a session id, endpoint and the file's revision.
2. **`sessionIdFor` with the same (scope, path, workspace) derives the same session id** — this is what `ReactoryWriteFile` calls to note its own write.
3. **attaching a transport emits `opened`** and writing through the file service + reloading the session returns the new revision (open → save → reload).
4. **a chokidar `change` event broadcasts `file_changed` with the new revision**.
5. **`noteLocalWrite` suppresses the originator's own echo** (same revision → no broadcast).
6. **`closeSession` tears the workspace session down**; a later `attachTransport` is `UNKNOWN_SESSION`.
7. **a path outside the workspace folders is refused with `PATH_OUTSIDE_WORKSPACE`** and no watcher is created.
8. **a symlink escape is refused with `PATH_OUTSIDE_WORKSPACE`**.
9. **another user cannot open a session on the owner's workspace file** — `PATH_OUTSIDE_WORKSPACE`.
10. **scope `workspace` without a `workspace` argument is `INVALID_PATH`**.
11. **regression: the `server` scope path and session identity are unchanged.**

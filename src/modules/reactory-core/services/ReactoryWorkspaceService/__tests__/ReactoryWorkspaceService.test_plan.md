# ReactoryWorkspaceService.test.ts — TDD plan

Target: `services/ReactoryWorkspaceService/index.ts`
(`core.ReactoryWorkspaceService@1.0.0` — read, create, add/remove folder, delete)

Spec: `2026-12-31-workspace-definition-and-git-plan.md` (D1, D3, D4, D5, Q2) and
the WP-01 acceptance criteria.

## Acceptance criteria → tests

| Criterion | Test |
|---|---|
| 1 — commented fixture round-trips create → read → add → remove → read, and every write leaves the bytes outside `folders` identical | `round-trips create → read → add folder → remove folder → read …` |
| 2 — a `.code-workspace` with no `folders` key gets one and stays valid JSONC | `gives a workspace with no folders key one …` |
| 3 — an unlocatable `folders` array is refused and the file is unchanged | `refuses a file whose folders key is ambiguous and leaves it untouched` |
| 4 — `..` traversal and symlink escapes refused by every operation | `refuses a traversal or a symlink escape in every operation` |
| 5 — `ReactoryWorkspaceDefaultRoot` on hosted is under `REACTOR_WORKSPACE_ROOT`, not inside `APP_DATA_ROOT` | `suggests REACTOR_WORKSPACE_ROOT/<userId> when hosted …` + `refuses a workspace root inside APP_DATA_ROOT` |
| 6 — removing a folder leaves it on disk; deleting a workspace removes only the file | `removing a folder leaves it on disk`, `deletes the .code-workspace file and nothing else` |
| 7 — comment preservation, order preservation, refusal path, symlink escape, error codes | the whole suite |

## Error codes exercised

`WORKSPACE_NOT_FOUND`, `WORKSPACE_INVALID`, `INVALID_PATH`,
`PATH_OUTSIDE_WORKSPACE`, `FOLDER_MISSING`, `FOLDER_EXISTS`, `FOLDER_DUPLICATE`.

## Environment

Desktop mode (`IS_DESKTOP_INSTALL=true`, `REACTOR_HOME_PATH=<tmp>/home`) for
everything except the root-suggestion tests, which run hosted
(`APP_DATA_ROOT`, `REACTOR_WORKSPACE_ROOT` under a temp dir). Every ambient
variable the service reads is captured and cleared in `beforeEach` so a
developer's `.env` cannot move the home root.

## Out of scope

GraphQL transport — `ReactoryWorkspaceResolver.test.ts`.

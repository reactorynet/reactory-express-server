# pathScope.test.ts — TDD plan

Target: `services/ReactoryWorkspaceService/pathScope.ts`
(resolve + confine a path; canonicalise; symlink guard)

Spec: `2026-12-31-workspace-definition-and-git-plan.md` §6 item 5, and the WP-01
constraint "the workspace path must be one the user could already see".

## Behaviours to pin down

| # | Behaviour | Why |
|---|---|---|
| 1 | a path inside a root resolves and is returned canonical | the operation needs one spelling to compare with |
| 2 | the root itself is allowed | `~/.reactor/workspaces/<user>` may be handed back as a folder |
| 3 | `..` is refused before resolution, with `INVALID_PATH` | `path.resolve` would silently collapse it |
| 4 | a blank path and a null byte are `INVALID_PATH` | nothing to resolve / would truncate in a syscall |
| 5 | a path outside every root is `PATH_OUTSIDE_WORKSPACE` | the confinement itself |
| 6 | a symlink inside a root that points outside is refused | the escape a spelling check would miss |
| 7 | a root reached through a symlink still matches its own files | macOS `/var` -> `/private/var` — a false negative would break the feature |
| 8 | a path that does not exist yet inside a root is allowed | a workspace file is about to be created |
| 9 | an empty root list refuses everything | fail closed |
| 10 | `canonicaliseExistingPrefix` resolves the longest existing prefix | the primitive 6-8 rest on |
| 11 | `hasTraversal` / `isInsideOrEqual` basics | one `..` segment is enough; a sibling prefix is not "inside" |

## Out of scope

`APP_DATA_ROOT` publish safety — that is the service's `isUnderAppDataRoot`
guard, tested in `ReactoryWorkspaceService.test.ts` (acceptance criterion 5).

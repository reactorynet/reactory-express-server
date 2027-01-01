# workspaceItem.test.ts — TDD plan

Target: `services/ReactoryWorkspaceService/workspaceItem.ts`
(name validation, confinement of an item path to one workspace folder, and the
four item operations: create folder, create file, rename, delete)

Spec: `2026-12-31-workspace-definition-and-git-plan.md` §5 phase 1b, decision
**D5** — removing a folder from a workspace is metadata only, so deleting on
disk is a separate, explicit, confined action.

## Behaviours to pin down

| # | Behaviour | Why |
|---|---|---|
| 1 | a leaf name that is empty, `.`/`..`, holds a separator or a null byte, or carries surrounding whitespace is `INVALID_NAME` | one segment, spelled as given — trimming would put a file where the user did not ask |
| 2 | `''` and `.` mean the folder itself; a relative path resolves against it | the create target is "the folder" most of the time |
| 3 | `..` is refused before resolution (`INVALID_PATH`), a null byte too | `path.resolve` would quietly collapse it |
| 4 | an absolute path outside the folder is `PATH_OUTSIDE_WORKSPACE` | the confinement itself |
| 5 | a path spelled through a symlink *above* the folder still resolves | macOS `/var` -> `/private/var`; the caller read that spelling out of the workspace file |
| 6 | a symlink inside the folder is refused — as the item, and as a link in the chain | a delete that resolved it would remove the target while the link stayed |
| 7 | create folder / create file write to disk; a second create is `ITEM_EXISTS` | acceptance criterion 1 |
| 8 | create file writes `content` as it stands, empty when left out | — |
| 9 | create in a folder that is not there is `ITEM_NOT_FOUND`; in a file, `INVALID_PATH` | nothing to create in |
| 10 | rename moves the item: the old path is gone, the new one exists | acceptance criterion 2 |
| 11 | rename onto something else is `ITEM_EXISTS`; rename of a missing item is `ITEM_NOT_FOUND` | — |
| 12 | the folder root itself cannot be renamed or deleted (`INVALID_PATH`) | D5 — that is the workspace file's business |
| 13 | delete removes a file and an empty folder | acceptance criterion 3 |
| 14 | a non-empty folder is `DIRECTORY_NOT_EMPTY` without `recursive`, and **nothing** is removed | acceptance criterion 3 |
| 15 | with `recursive: true` the tree goes; a symlink inside it is unlinked, its target left alone | acceptance criterion 3 and "never follow symlinks" |
| 16 | deleting or renaming a symlink item is refused and both link and target survive | acceptance criterion 4 |

## Out of scope

Resolving *which* folder of *which* workspace the caller may touch — that is the
service's job (`workspaceFolderRoot`), covered in
`ReactoryWorkspaceService.test.ts`.

# workspaceFile.test.ts — TDD plan

Target: `services/ReactoryWorkspaceService/workspaceFile.ts`
(JSONC parse, surgical serialise, path helpers, atomic write)

Spec: `2026-12-31-workspace-definition-and-git-plan.md` §4.5 (D3) and §7.

## Behaviours to pin down

| # | Behaviour | Why |
|---|---|---|
| 1 | `parseJsonc` reads `//`, `/* */`, trailing commas and a BOM | VS Code's dialect; a strict `JSON.parse` would reject real files |
| 2 | unparseable text is `WORKSPACE_INVALID`, not a `SyntaxError` | the client maps the code, never the message |
| 3 | a `folders` value that is not an array is `WORKSPACE_INVALID` | the type contract is `folders[]` (D1) |
| 4 | entries without a string `path` are skipped | keeps a file the explorer lists readable here |
| 5 | `scanWorkspace` ignores `"folders"` inside a comment or a string | a naive `indexOf('"folders"')` would edit the wrong range |
| 6 | two `folders` keys → `WORKSPACE_INVALID` | the intended edit would be ambiguous |
| 7 | `updateWorkspaceFolders` leaves every byte outside the array identical | D3, acceptance criterion 1 |
| 8 | comments, `settings`, `extensions` and folder order survive an edit | acceptance criterion 1 |
| 9 | a file with no `folders` key gets one, and stays valid JSONC with its comments | acceptance criterion 2 |
| 10 | the edited text is re-parsed and compared before it is accepted | acceptance criterion 3 |
| 11 | `resolveFolderPath` / `relativeFolderPath` / `toWorkspaceFolderPath` | relative entries resolve against the file's folder; portable `./x` storage |
| 12 | `deriveWorkspaceName` strips `.code-workspace` | the workspace name is the file name |
| 13 | `duplicateFolderPaths` compares resolved paths | `./x` and `x` are the same folder |
| 14 | `writeWorkspaceFile` renames a temp file into place and keeps the mode | atomicity + a preserved mode |

## Fixture

A workspace in the shape of the repo's own `reactory-*.code-workspace` files and
`bin/utils/code-workspace.ejs` (folders, `settings`, `extensions`), plus a `//`
header comment, a `/* */` comment between two folders, a trailing comma and a
deliberately non-alphabetical folder order.

## Out of scope

`getUserFiles` (`ReactoryFileService`) keeps its own parser in this package; the
existing `ReactoryFileService.workspace.test.ts` must stay green either way.

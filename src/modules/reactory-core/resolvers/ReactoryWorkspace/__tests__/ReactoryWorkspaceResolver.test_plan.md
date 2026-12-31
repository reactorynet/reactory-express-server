# ReactoryWorkspaceResolver.test.ts — TDD plan

Target: `resolvers/ReactoryWorkspace/ReactoryWorkspaceResolver.ts` and
`graph/types/System/Workspace.graphql`.

## Behaviours to pin down

| # | Behaviour | Why |
|---|---|---|
| 1 | the resolver map holds the four mutations and the two queries under their SDL names | a typo in either file is a silent null at runtime |
| 2 | every resolver function runs detached from the class | `this` is a merged plain map at execution time |
| 3 | a `WorkspaceError` becomes the union's `ReactoryWorkspaceError` arm with its `code` | the UI switches on the code (never on the message) |
| 4 | `details` is passed through, null when absent | optional in the SDL |
| 5 | anything that is not a `WorkspaceError` stays a thrown error | a bug must not look like a refusal |
| 6 | the service is taken from `context.getService('core.ReactoryWorkspaceService@1.0.0')` | one FQN, no guessing |
| 7 | a caller without USER or ADMIN is refused before the service runs | `@roles` on the resolver, `@auth` in the SDL |

# `FileAccessControl.test.ts` — TDD plan

**Target:** `src/modules/reactory-core/services/FileAccessControl.ts`,
`ReactoryFileService.canReadFile / shareFile / revokeFileShare`,
`models/CoreFile.ts` (`permissions`)
**Ticket:** REACTORY-302016408/20261231/4075309483 (P1 — the share model)

## Scope

The per-file ACL: evaluation, the catalogue lookup behind it, and the agreement
between the GraphQL read path and the served-asset path. All unit-level; no
database, no HTTP.

## Posture under test

**Owner-only by default.** A file is readable beyond the owner only when an ACL
entry says so, and a share is scoped to a single file.

## Mocks

- `@reactory/server-modules/reactory-core/models/CoreFile` — `findOne` returns a
  document with both `.exec()` (the service's call style) and `.lean()`
  (`FileAccessControl`'s), plus a mutable `db.readyState` to simulate "no
  connection".
- `@reactory/server-core/logging` — no-op stubs.

## Test cases

### `fileAclGrantsUser` (pure evaluation)

1. no ACL / empty ACL / null file → **no grant** (owner-only default)
2. `usersIncluded` contains the caller → grant; a third user → no grant
3. the removed misspelling `usersIndcluded` grants nothing (`usersIncluded` is the only spelling)
4. `usersExcluded` wins over `usersIncluded`
5. a role grant matches a role the caller holds, and not one they do not
6. a `USER` role grant behaves like `public: true`
7. a single ACL object (not an array) is accepted

### `findCataloguedFile` / `isFileSharedWith`

8. the query names the folder plus the file name, and the CDN link is matched on
   the whole relative path (so a name-alike cannot borrow a grant)
9. empty path → null
10. no live database connection → null without querying (a buffered mongoose
    query would otherwise stall the request for ten seconds)
11. an included user is shared; everybody else is not
12. an uncatalogued file is not shared
13. the lookup **fails closed** when the query throws
14. missing path or user → not shared

### `ReactoryFileService.canReadFile` agrees with the ACL

15. the grantee can read a file shared with them
16. a third party cannot
17. owner-only files stay owner-only

### `shareFile` / `revokeFileShare`

18. sharing with one user stores an ACL entry for that user only, and revoking
    removes it cleanly
19. a caller who is neither the owner nor an ADMIN is refused
20. revoking with no users/roles clears every share on the file

## Not covered here

The HTTP side of a share (does the CDN actually serve the shared file to the
grantee?) is covered end-to-end in
`src/express/__tests__/cdnProfileExposure.test.ts` (criterion 7), which drives the
real router with an injected share lookup.

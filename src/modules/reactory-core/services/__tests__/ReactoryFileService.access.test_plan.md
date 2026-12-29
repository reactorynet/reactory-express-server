# `ReactoryFileService.access.test.ts` — TDD Plan

**Target:** `src/modules/reactory-core/services/ReactoryFileService.ts`
**Methods under test:** `getFileModel`, `deleteFile`, `setFileAccess`
**Ticket:** REACTORY-302016408/20261229/573637014 (LMS Readiness P1-05-FUP)

## The defect being pinned

`getFileModel` and `deleteFile` were guarded by

```ts
@roles(["ADMIN", "${arguments[0].owner._id === context.user._id}"])
```

`src/authentication/decorators.ts` evaluates a `${...}` role as
`lodash.template(role, {})({ target, context, descriptor, arguments })` inside
`descriptor.value = function () {...}`. `arguments` is the wrapper's own
arguments object, so `arguments[0]` is the id **string**; `.owner` is undefined
and reading `._id` throws into the decorator's `catch (e) {}`, leaving
`passed = false`. The owner branch could never pass — only ADMIN (or DEVELOPER
on `deleteFile`) got through.

## Strategy

- **No mock of the `@roles` decorator.** The service is required for real, so
  every call below goes through the real decorator wrapper on the prototype.
- A probe class carries the *old* template, to prove with the real decorator
  that it refuses the owner and to document why the check had to move into the
  method body.
- `ReactoryFileModel.findOne` is stubbed with a fake document
  (`{ _id, owner, uploadedBy, public, published, save: jest.fn() }`).
- `APP_DATA_ROOT` is a temp directory created in `beforeAll` and set before the
  service is required (the module destructures it at load time); used by
  `deleteFile` to unlink a real file. `process.env` is process-wide, so the
  previous value is saved and restored in `afterAll` (deleted when it was
  undefined), as the three sibling `ReactoryFileService.*` suites do.
- Context: `{ user: { _id }, partner: { _id }, hasRole, log/info/warn/error/debug }`
  — `hasRole` is the only role source, as in production.

## Test cases (26)

### `getFileModel` (14)

1. non-ADMIN owner (matched on the legacy `owner` field) reads their own file.
2. non-ADMIN caller who is only `uploadedBy` reads the file.
3. the owner is matched when `owner` is a populated `{ _id }` document.
4. non-owner, non-ADMIN gets `null` for a private file — no throw.
5. ADMIN (holding *only* the ADMIN role) gets the model of another user's file.
6. non-owner gets the file when `public === true`.
7. non-owner gets the file when `published === true`.
8. a student (`USER` only) reads another user's published file — the FILE lesson path.
9. a signed-in caller without the `USER` role is refused by the decorator.
   (The decorator refuses from its wrapper, so the call throws synchronously
   rather than returning a rejected promise — asserted with `toThrow`.)
10. a non-ObjectId id answers `null` without touching the collection.
11. an id that resolves to nothing answers `null`.
12. a caller whose context carries no user id owns nothing: a private file
    answers `null` (the decorator only rejects `user === null`).
13. that same caller still gets a public file.
14. an owner field that carries no usable id — an empty string, or a populated
    document with a null `_id` — matches nobody.

### `deleteFile` (5)

15. the owner deletes their own file — file gone, returns true.
16. a non-owner, non-ADMIN, non-DEVELOPER is refused with
    `InsufficientPermissions` and the file stays on disk.
17. ADMIN deletes a file they do not own.
18. DEVELOPER deletes a file they do not own.
19. `uploadedBy` counts as ownership when deleting.

### `setFileAccess` (5)

20. the owner marks a file `public` — flag set, `save()` called, returned model updated.
21. ADMIN marks another user's file `published`.
22. a non-owner, non-ADMIN is refused with `InsufficientPermissions`, `save()` not called.
23. an id that does not resolve answers `null`.
24. after `setFileAccess({ published: true })` a student can read the file through
    `getFileModel` — tutor-publishes, learner-reads.

### the old template (2 — probe class, real decorator)

25. the `${arguments[0].owner._id === context.user._id}` role refuses the owner.
26. the same role still admits ADMIN — the only caller that ever got through.

# `ReactoryFileService.assetLinks.test.ts` — TDD plan

**Target:** `ReactoryFileService.listDirectoryContents` (the `link` it puts on every
explorer entry) + `cdnAssetToken.normalizeAssetPath`
**Ticket:** REACTORY-302016408/20261231/4075309483
**Review round 2, finding Q1** — the token was bound to a DIFFERENT path than the
URL it was attached to, so every explorer `<img src>` / download link 401'd for
its own owner on a hosted install.

## Why this suite exists

The first round of tests only asserted that the links EXISTED
(`link` was a string, the token was present) and that a token minted in a test
verified against a path a test built. Neither exercised the real producer, so
the shape mismatch in between went unnoticed:

    URL   = path.join('profiles', uid, 'home', linkRootPath, name)
          -> "profiles/{uid}/home/note.md"      (linkRootPath is "/" by default)
    token = ['profiles', uid, 'home', linkRootPath, name].filter(Boolean).join('/')
          -> "profiles/{uid}/home///note.md"

`normalizeAssetPath` only stripped LEADING and TRAILING slashes, so the two
never matched and `verifyCdnAssetToken` answered `path-mismatch`. The lesson is
to assert the **round trip** — the link the service emits must verify against
the path the browser will actually request — not the shape of either half.

## Test cases

1. For `rootPath` `'/'` (the default), `'/docs'` and `''`: every entry from
   `getUserFiles` has a `link` whose `asset_token` verifies against that link's
   OWN pathname, bound to the caller's user id.
2. The CDN policy classifies the link's path as `private` owned by the caller,
   and `authorizeCdnAssetRequest` accepts that path + token for an anonymous
   caller (grant `token`) — the capability is what makes `<img src>` work.
3. A token minted for one entry does not open a different entry (the binding
   still holds after the fix).
4. End to end: the REAL `CDNRouter` (passport stubbed to the anonymous branch)
   serves the link — pathname + `asset_token` — with no credentials, 200 and the
   file's bytes.
5. Unit: `normalizeAssetPath` collapses interior duplicate slashes
   (`a//b///c` → `a/b/c`), so a stray separator can never again silently
   invalidate a capability.

## Mocks

- `@reactory/server-core/logging` — no-op stubs (the real logger opens a file in
  the temp data root).
- `passport` — attaches the guest user unless `x-test-user` names a signed-in
  caller, mirroring production where the anonymous strategy always succeeds.

## Fixtures

A temp `APP_DATA_ROOT` with the hosted home layout
`profiles/{uid}/files/{partner}/home/{note.md, docs/note.md}` (what
`getUserFiles` lists) AND the same file at the legacy `profiles/{uid}/home/...`
path the link addresses (the ticket notes the legacy folder is still present for
some profiles).

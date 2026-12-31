# `cdnProfileExposure.test.ts` — TDD plan

**Target:** `src/express/routes/CDNRouter.ts`, `cdnAssetPolicy.ts`, `cdnAssetAccess.ts`,
`cdnAssetGuard.ts`, `cdnAssetToken.ts`
**Ticket:** REACTORY-302016408/20261231/4075309483 — the hosted `/cdn` router served
all of `APP_DATA_ROOT` anonymously.

## Scope

Boot the REAL router (passport stubbed to the anonymous branch, which always
succeeds in production) over a temporary data root laid out the way the server
writes it, then GET the private artefacts with no credentials and assert they are
refused. The suite is deliberately black-box: it drives HTTP, not the classifier.

## Mocks

- `passport` — `authenticate()` attaches a guest user unless `x-test-user` names a
  signed-in caller (`owner`, `other`, `admin`, `orgmember`). This mirrors the real
  hole: being past passport proves nothing.
- `../../logging` — no-op stubs.
- The share lookup (`setCdnShareLookup`) — an in-memory grant set, so the suite
  never needs a database. `beforeEach` registers a "no grants" stub.

## Fixtures

Private: `profiles/{owner}/files/{partner}/home/docs/secret.txt`,
`profiles/{owner}/home/legacy.txt`, `profiles/{owner}/chats/…/session.log`,
`profiles/{owner}/personas/mine/notes.md`, `organization/{org}/logo_….png`.
Public: the nine allow-listed prefixes plus `profiles/default/default.png`,
`profiles/{owner}/avatar*.png`, `profiles/reactor/personas/reactor/avatar.png`,
`organization/{org}/public/brand.png`.
Never public: `logging/`, `tmp/`, `imports/`, `www/`, `templates/`, a file at the
data root, a folder nobody allow-listed.

## Acceptance criteria covered

1. home folder unauthenticated → 401 (criterion 1)
2. chat session log unauthenticated → 401 (criterion 2)
3. organisation asset unauthenticated → 401; `public/` sub-tree → 200 (criterion 3)
4. owner 200, another user 404, ADMIN 200, org member 200 (criterion 4)
5. encoded / `//` / `./` / case-variant / traversal spellings, both anonymous and
   as another user; malformed escape → 400 (criterion 5)
6. every public asset still 200 without credentials (criterion 6)
7. a share is honoured for the grantee only, not for a sibling file or a third
   user, and stops working when revoked (criterion 7)
8. deny by default: unlisted folders, logs, tmp, imports, www, templates and a
   file at the data root are never served, to anyone (criterion 8)
9. a source tripwire: `CDNRouter.ts` must not contain a blanket
   `express.static(APP_DATA_ROOT)` again, and must mount the allow-list chain
   (criterion 9)
10. signed asset token: serves the path it was minted for, refuses another path,
    refuses a forged signature and an expired token
11. private responses are marked `Cache-Control: private, no-store`

## Not covered here

The GraphQL share/revoke path and the ACL evaluation are covered by
`src/modules/reactory-core/services/__tests__/FileAccessControl.test.ts`; the
archived-workflow-log guard keeps its own suite (`cdnArchiveExposure.test.ts`).

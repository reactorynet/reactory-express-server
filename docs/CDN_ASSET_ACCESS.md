# CDN asset access policy

**The rule: nothing under `APP_DATA_ROOT` is public unless it is under an
allow-listed public prefix.**

The `/cdn` router used to end in `express.static(process.env.APP_DATA_ROOT)`
behind `passport.authenticate(['jwt', 'anonymous'])`. The `anonymous` strategy
always succeeds, so every file in the data root — user profile folders, AI chat
session logs, organisation assets, request logs, temp and import directories —
was readable with no credentials. That is fixed by treating the data root as
**deny-by-default**.

## How a request is decided

`src/express/routes/cdnAssetPolicy.ts` is the single place a `/cdn` path is
classified, and it decides on the **resolved filesystem path**, never on the URL
string:

1. decode once (`decodeURIComponent`; a malformed escape is a `400`);
2. `path.resolve` against the data root — this collapses `//`, `.` and `..`;
3. `realpath` the longest existing prefix — resolves symlinks and canonicalises
   case on a case-insensitive volume;
4. take the path **relative to the data root** and classify that.

Percent-encoding, `//`, `./`, `../` and case-variant spellings all resolve to the
same file, so they get the same answer.

## The allow-list

| Classification | Paths | Who may read |
|---|---|---|
| **public** | `themes/`, `fonts/`, `i18n/`, `plugins/`, `ui/`, `wordnet/`, `content/`, `forms/images/`, `forms/icons/` | anyone |
| **public** | `profiles/default/<image>` | anyone |
| **public** | `profiles/<id>/<image>` (user avatar) | anyone |
| **public** | `profiles/<namespace>/personas/<persona>/<image>` (persona art) | anyone |
| **public** | `organization/<orgId>/public/**` | anyone |
| **private** | `profiles/<userId>/files/**`, `profiles/<userId>/home/**`, `profiles/<userId>/chats/**`, `profiles/<userId>/personas/**` | the owning user, an ADMIN, a caller the file is explicitly shared with, or the holder of a signed asset token for that exact path |
| **private** | `organization/<orgId>/**` (outside the `public/` sub-tree) | a member of that organisation, an ADMIN, a shared caller, or a token holder |
| **denied** | everything else — `logging/`, `tmp/`, `imports/`, `www/`, `templates/`, `workflows/`, any new folder | nobody (404) |

The `workflows/` folder is answered before this policy by its own guards (see Related): a run's archived log, live log and artifacts go to a signed-in caller who may see that run, and every other path in the folder is a 404.

### The one public corner of a profile folder

Everything under `profiles/<id>/{files,home,chats,personas}/` is private. What IS
world-readable from a profile folder is any `<image>` sitting **directly** in
`profiles/<id>/` (or in `profiles/<ns>/personas/<persona>/`), because that is
where user and persona avatars live and the client resolves them from there
(`reactory-pwa-client/src/components/util.tsx`, `CDNProfileResource`). The rule
cannot be narrowed to `avatar*` alone: real avatars are named
`avatar_default.png` and `reactor_bot.png`.

**So: do not put anything private in the root of your profile folder.** A stray
`report.png` or screenshot dropped there is published. Put private material in
`files/` (what the explorer writes) and it is owner-only.

**Adding a public prefix is a deliberate act.** A directory dropped into the data
root is not served until someone adds it to `CDN_PUBLIC_PREFIXES` in
`cdnAssetPolicy.ts` — and the reason must be that everything in it is meant to be
world-readable.

## Private assets

Private assets are served by `servePrivateCdnAsset`
(`src/express/routes/cdnAssetGuard.ts`), which never falls through to
`express.static`. The authorisation rules live in
`src/express/routes/cdnAssetAccess.ts`:

- **owner** — the caller's id is the user id in `profiles/{userId}/…`, or the
  caller is a member of the organisation in `organization/{orgId}/…`;
- **admin** — the caller holds `ADMIN`;
- **share** — a file-level ACL entry explicitly includes the caller;
- **token** — the caller presents a valid signed asset token for *exactly* this
  path.

Anonymous callers are refused (401) unless they hold a token. A signed-in caller
who is not the owner gets 404 rather than 403, so the route does not confirm that
a file exists in somebody else's folder.

### Signed asset tokens

`<img src>` and `<a download>` cannot send an `Authorization` header, and putting
the user's session JWT in a URL is a poor trade. `cdnAssetToken.ts` mints a
short-lived HMAC token scoped to one path:

```
profiles/<userId>/home/docs/note.md?asset_token=<signed>
```

The token signs `{ path, user, expiry }`. It cannot be forged, cannot be replayed
against another file, and expires on its own (default one hour). It is a
capability, not an identity: the owner/ADMIN/share rules still apply to every
request without a token.

## Sharing a file

The only access model a file had was global — `public` / `published`, i.e. "every
signed-in user" or "nobody". Sharing with one person was not expressible, which
is why the ACL had to be built as part of this fix.

- `ReactoryFile.permissions` (`src/modules/reactory-core/models/CoreFile.ts`) now
  stores the ACL record the GraphQL DTO already described: `usersIncluded`,
  `usersExcluded`, `roles`, `partnersIncluded`, `partnersExcluded`.
- `ReactoryShareFile(input: ReactoryFileShareInput!)` grants read access on **one
  file** (by user email, user id or role) to the owner or an ADMIN.
- `ReactoryRevokeShare(input: ReactoryFileShareInput!)` takes it back; with no
  users or roles given it removes every share on the file.
- `FileAccessControl.fileAclGrantsUser` is the single evaluation, used by both
  the GraphQL read path (`ReactoryFileService.canReadFile`) and the served-asset
  path (`isFileSharedWith`), so the API and the CDN cannot disagree.

**Default posture: owner-only.** A share is scoped to a single file — never a
folder — so sharing one document can never publish a user's home folder.

## When the lookup cannot run

Both the share lookup and the ACL evaluation **fail closed**: no database
connection, a thrown query or a malformed record all answer "not shared". A model
with no live connection is checked by `readyState` first, because a buffered
mongoose query would otherwise stall the request for ten seconds before failing.

## Related

- Archive guard (predates this policy and still runs first):
  `src/express/routes/serveArchivedWorkflowLog.ts`.
- Workflow files guard (runs after the archive guard and before this policy):
  `src/express/routes/serveWorkflowFiles.ts`.
- Regression tests: `src/express/__tests__/cdnProfileExposure.test.ts` and
  `src/express/__tests__/cdnArchiveExposure.test.ts`.
- Ticket: REACTORY-302016408/20261231/4075309483.

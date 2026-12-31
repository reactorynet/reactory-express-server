# User-owned workflow definitions

Module and catalog workflows are files and are platform-owned. Workflows that users author are documents in MongoDB, in the `reactory_workflow_definitions` collection, and are user-owned. This folder holds both halves:

| File | What it does |
| --- | --- |
| `WorkflowDefinitionStore.ts` | The repository: drafts, immutable published versions, namespaces, version numbers, sharing settings, disable, enable, soft delete. Makes no access decisions. |
| `versions.ts` | Version parsing, comparison and the patch bump. |
| `UserWorkflowDefinitions.ts` | The runner's side: loads published versions into the registry at start, registers a new version on the server that published it, and keeps every other server in step with a periodic sync pass. |
| `userWorkflowValidation.ts` | The checks a stored version passes before it is registered. |
| `userWorkflowEntry.ts` | The fields of a user-owned registry entry, and the helpers that recognise one. |
| `userWorkflowStart.ts` | What the runner checks before it starts a run of a user-owned definition. |
| `draftChecks.ts` | The checks a draft goes through when it is saved and before it is published: the same as the runner's, on the YAML stamped with the workflow's identity, plus the step limit. |
| `definitionLimits.ts` | The client setting `workflow.definitions.limits` and its defaults. |
| `promotion.ts` | Whether a stored version is trusted: its promotion record, checked against its own content (WP-34). |
| `promotionChecks.ts` | Which findings a promotion lifts and which it never lifts, in one list; the promotion fields an author may not write. |

Saving, publishing, sharing and promotion go through the workflow service (`services/Workflow/userDefinitions.ts`, `services/Workflow/userPromotion.ts`) and GraphQL; `workflow/README.md`, "User-Owned Workflows", describes the operations, who may call each, and the sharing rules. Nothing else writes to the store.

## Authoring, in short

- An author holds `WORKFLOW_AUTHOR` (or a workflow administrator role) in the client they are signed in to. The owner is the author, the client is that client, the namespace is `user-<ownerId>` and the tier is `restricted`; none of these can be given. Only a workflow administrator's promotion writes a trusted version (below).
- The draft is a working copy: saved whatever the checks find, with the problems returned. Publishing is refused while a problem remains.
- The owner and the workflow administrators of the client may read the draft, save, publish, disable, enable, delete and share. Everybody else gets "not found". People it is shared with get `view`, `execute` and `schedule` on its published versions.
- Limits for authors who are not workflow administrators (`definitionLimits.ts`): 20 workflows per user, 10 versions kept per workflow (the oldest are soft deleted, `softDeleteVersion`), 256 KiB of source, 50 steps.

## Lifecycle on a server

1. **Start.** `WorkflowRunner.initialize()` scans the catalog, then calls `UserWorkflowDefinitions.loadAtStart()`, then starts the engine worker. Every version that is published, not disabled and not deleted is checked and registered before the worker resumes persisted runs, so a resumed run of a user-owned definition finds it. If the database cannot be read, the runner starts anyway with no user-owned definitions and the sync pass keeps trying.
2. **Publish on this server.** The workflow service calls `runner.getUserDefinitions().registerPublished(record)` with the record `store.publish(...)` returned. It takes effect at once.
3. **Disable, enable, delete or share on this server.** The workflow service calls `runner.getUserDefinitions().refreshWorkflow(nameSpace, name)` after the store call (and after a publish that removed old versions). It re-reads every version of that workflow and applies it at once. A sharing change is compared field by field, so it is applied even when it carries the same `updatedAt` as the publish before it.
4. **Every other server** learns of these changes on its next sync pass (below).

Use `runner.getUserDefinitions().getStore()` for writes: that store is built with this server's reserved namespaces.

## Restricted unless promoted

A user-owned definition is built with the `restricted` trust tier, unless the version was created by a promotion that still holds (next section). The tier is decided by `workflowBuildTier` from the registry entry, never from the document's `trustTier` field or anything in the YAML: a stored `trustTier: trusted` on its own changes nothing. Platform entries are built with the builder's default, exactly as before; a test registers every shipped definition through the runner and compares its engine graph and fingerprint with the default build.

Before a version is registered, `validateUserWorkflowDefinition` checks:

1. the document is what the store writes: namespace `user-<ownerId>`, a valid name and version, a client id and key;
2. the YAML parses and validates, and names the same namespace, name and version as the document;
3. the three save-time validators of the restricted tier pass: steps (`findStepTrustViolations`), expressions (`findUnsafeExpressions`) and secret references (`findSecretReferenceViolations`);
4. the definition writes no `{ "$secret": "NAME" }` marker anywhere (`findLiteralSecretMarkers`): a marker is how the person starting a workflow hands over a secret, and one written by the author never resolves for anyone the workflow is shared with.

A promoted version is checked the same way with the findings a promotion lifts left out (`promotionChecks.ts`); a step type no module on the server registers is then reported as `STEP_TYPE_UNKNOWN`.

The rules can tighten after a version was published, so this runs on every load. A version whose id a module or catalog workflow already holds is never registered.

### When a version fails

It is not registered. The reason is logged as a warning and kept on the server:

- `getRejection(nameSpace, name, version)` and `listRejections({ ownerId })` return `{ id, definitionId, nameSpace, name, version, ownerId, clientId, definitionUpdatedAt, at, problems }`.
- Each problem is `{ code, message, path?, stepId? }`. Codes: `STEP_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW`, `EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW`, `SECRET_REFERENCE_INVALID`, `SECRET_MARKER_IN_DEFINITION`, and `USER_WORKFLOW_NOT_A_STORE_DOCUMENT`, `USER_WORKFLOW_INVALID_DEFINITION`, `USER_WORKFLOW_IDENTITY_MISMATCH`, `USER_WORKFLOW_ID_TAKEN`, `USER_WORKFLOW_BUILD_FAILED`.
- A document is checked once per `updatedAt`; later passes reuse the result. The record is dropped once the version is no longer published.

The record lives in memory. Every server checks the same document with the same code, so every server holds the same record, and it is rebuilt at each start.

## Promotion to the trusted tier

A workflow administrator may promote reviewed content of a user-owned workflow to the trusted tier (decision D2, WP-34). The service rules (who may, what a promotion lifts, the calls) are in `workflow/README.md`, "Promotion to the trusted tier". On this side:

- **The store** (`WorkflowDefinitionStore.promote(ref, { contentHash, actorId, note?, version? })`) reads the content named by `contentHash` from the draft, else from the newest published version that holds it, computes the hash again from that text, and writes it as a **new** published version with its own number, `trustTier: 'trusted'` and a promotion record: `{ version, contentHash, promotedBy, promotedAt, sourceVersion, note, selfPromotion, withdrawnAt, withdrawnBy, withdrawalReason }`. When neither holds the hash it writes nothing (`PROMOTION_CONTENT_CHANGED`). Nothing else in the store writes a tier or a promotion; `publish` always writes `restricted`. A tier never changes in place: the engine's fingerprint ignores the tier, so changing it on a registered version would break its runs in flight.
- **Withdrawal** (`withdrawPromotion(ref, version, { actorId, reason })`) sets the version's status to `disabled`, as `disable` does, and marks the record withdrawn in the same write. `enable` refuses that version by name (`PROMOTION_WITHDRAWN`) and skips it when enabling every version.
- **The loader** builds a version trusted only when `verifiedPromotionOf(record)` (`promotion.ts`) accepts it: `trustTier: 'trusted'`, a record with every field the promotion path writes, for this version, not withdrawn, and a promoted hash equal to both the document's `contentHash` and the hash of its YAML computed on load. Anything else (a tier field alone, an incomplete record, a hash that does not match, a record for another version) is checked and built restricted, with a warning naming why. The verified promotion is a frozen object only `promotion.ts` makes; the loader puts it on the entry (`promotion`), and `workflowBuildTier` trusts nothing else. A version built trusted whose promotion no longer holds is not enabled again on this server.
- **Every server** reads the record from the store through the sync, so every server builds the version with the same tier.
- **At run time**, a version built trusted runs its privileged steps only in its owner's runs; in any other run the step guard refuses the first privileged step and terminates the run (`YamlFlow/execution/StepTrustGuard.ts`, `decideStepTrust`).

## The registry entry

A user-owned entry carries, besides the usual fields (`nameSpace`, `name`, `version`, `workflowType: 'YAML'`, `props` with the parsed definition, `category: 'user-definition'`):

| Field | Value |
| --- | --- |
| `origin` | `'user'` |
| `ownerId` | owner's user id (hex) |
| `clientId`, `clientKey` | the definition's single client |
| `access` | the sharing settings: `visibility`, `roles`, `organizations`, `businessUnits`, `users`, `teams` (owner and client forced from the document) |
| `trustTier` | `'restricted'`, or `'trusted'` for a promoted version; informational |
| `promotion` | the verified promotion of a promoted version, else `null`; the only thing `workflowBuildTier` trusts |
| `definitionId`, `definitionUpdatedAt` | the store document, for the sync |
| `retired` | `null`, or `{ reason: 'disabled' \| 'deleted', at }` |

It has no `location`, so nothing copies it into the catalog and nothing reads it from disk. `IWorkflow` in `WorkflowRunner.ts` extends `IUserOwnedWorkflowFields`.

## Access

`workflowAccessResource` in `services/Workflow/workflowAccess.ts` describes a user-owned entry from those fields alone: owner, the single client as the hard boundary, private or shared, the locks and the people. Roles in the YAML's `metadata.security` count for nothing, and the platform default never applies. The workflow service's existing checks then give: the owner may do anything; people it is shared with may view, start and schedule it; workflow admins of its client may too; nobody in another client may, admins and the owner included.

A user-owned entry is matched by its full id `user-<ownerId>.<name>@<version>` only. A start by a bare name never reaches it, in the runner or in the service.

The in-process `startWorkflow` bus event refuses user-owned entries (`busStart.ts`).

## Starting a run

`WorkflowRunner.startWorkflow` refuses, before an instance exists:

- a retired entry, with the same "Workflow not registered" error an unknown id gets;
- a run of a user-owned definition whose identity has no user (`USER_WORKFLOW_NEEDS_USER`). A restricted run can call services and start other workflows, and a run with no user would fall back to the system context;
- a run in a client other than the definition's (`USER_WORKFLOW_OTHER_CLIENT`);
- an entry in a `user-` namespace that did not come from the store (`USER_WORKFLOW_MALFORMED`).

These hold for every path into the runner: the service, schedules, REST, `invoke_workflow`.

## Shared runs

A run of a user-owned definition whose identity is not its owner (someone it is shared with, or a workflow administrator) is a **shared run**, and so is every run a shared run starts through `invoke_workflow`. A shared run acts with no more authority than the owner has, and with no secret the person starting it did not hand over (decision D10). The full rules, for authors and for the people a workflow is shared with, are under "Shared runs" in `../README.md`; in short:

- `${secrets.NAME}` in the definition does not resolve; the step fails before the keychain is read and says the person starting the workflow has to pass the secret in. The owner's own runs resolve it.
- A `{ "$secret": "NAME" }` marker resolves only where the starter put it: the inputs they passed, or their own schedule's properties. In a run another run started, no secret resolves at all.
- `invoke_workflow` starts only user-owned workflows and platform workflows an operator marked `startFromSharedRuns`, and only what the run's user and every owner in the chain may start, each checked in their workflow's client. `service_invoke` calls only methods allowed for shared runs.
- A person's schedule on someone else's workflow is pinned to a version; one without a version is disabled when it fires. It needs only the secrets its properties pass in, not the ones the workflow declares.

`startFromSharedRuns` is an operator's mark on platform definitions (`YamlFlow/policy/SharedRunStartPolicy.ts`). A user-owned definition never carries it: the service refuses it as an input field, and refuses YAML that names it (at the top level, in `metadata` or in `metadata.security`) on create and on save; a draft that names it anyway has the problem `SHARED_RUN_START_MARK_IN_DEFINITION` and cannot be published. The runner does not reject a stored version for it; the reader (`startableFromSharedRuns` in `services/Workflow/workflowAccess.ts`) ignores it on every user-owned entry. Saving a draft also warns (`INVOKE_TARGET_OWNER_ONLY`) about each `invoke_workflow` step with a literal target that a shared run would not be allowed to start, as far as the caller can see: a platform workflow that is not marked, or is missing or hidden from them, all in the same words.

The runner records this at start as `__authority { shared, owners, starterSecrets, startedByRun }` (`YamlFlow/execution/RunAuthority.ts`, `buildRunAuthority`). The record comes from the registry entry (origin, owner, client), the identity, the origin and, for a start by another run, that run's authority as the engine handed it to the step; never from the start data. The builder also binds the definition's owner into its steps (`buildYamlWorkflowClass(definition, tier, owner)`), so a step of a run by anyone else counts the run as shared even without the record. Platform entries are built with no owner, so their engine graph and fingerprint are unchanged.

## Disabled and deleted versions

The engine cannot remove or replace a registered definition. A version disabled or deleted after registration keeps its registry entry, marked `retired`:

- the service treats it as unknown for every caller (`isHiddenWorkflow`);
- `runner.getWorkflowByName` never returns it; a lookup without a version falls back to the newest version still published;
- the runner refuses to start it.

Runs already in flight finish. A disabled version that is enabled again is un-marked.

## Reading the source

`ReactoryWorkflowService.getWorkflowYamlDefinition` reads a user-owned definition from the store, for the version the registry entry was built from, and merges the stored designer sidecar. `sourceType` is `USER` and `location` is empty. A version no longer published is `NOT_FOUND`; a store that cannot be read is `IO_ERROR`.

## Reserved namespaces

The store refuses writes to reserved namespaces. The runner supplies them, read on every write: the namespace of every platform entry in the registry (declared by a module or found in the catalog) and every namespace folder under `$REACTORY_DATA/workflows/catalog`. A user's own registered namespace is never reserved.

## Several servers

Each server runs a sync pass every `REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS` milliseconds (default `30000`; `0` turns the pass off, and definitions are then loaded only at start and on the server that publishes). It follows the schedule store's sync (`workflow/Scheduler/`):

- An incremental pass reads every version (never a draft) whose `updatedAt` is later than the newest change it has seen, less two minutes, so clocks up to two minutes apart between servers are tolerated. The collection has an index on `updatedAt` for it.
- The first pass and every tenth pass are full: they read every runnable version, and look up any registered version that is no longer among them.
- Passes never overlap, and a failed pass leaves the registry as it was.

Publishing, disabling, enabling, deleting and changing the sharing settings all set `updatedAt`, so each reaches every server.

**The window.** Between a change on one server and the next pass on another, the other server still has its old view. For the default interval that is up to about 30 seconds, plus the time the pass takes; a write stamped by a clock more than two minutes behind waits for the next full pass, up to about five minutes. During the window:

- a start of a newly published version on that server is answered "Workflow not registered";
- a version disabled or deleted elsewhere can still be started there;
- in cluster mode (`WORKFLOW_CLUSTER_MODE=true`) a run started on the publishing server can be picked up by another server's worker that has not registered the definition yet; the engine then dead-letters the run ("definition not registered on load"). Section 3.7 of the plan proposes the fix: an asynchronous "load on registry miss" hook in the engine (WP-33). In single-node mode there is no such window.

## Tests

- `__tests__/UserWorkflowDefinitions.test.ts`: the shared scenarios in `__tests__/support/runnerScenarios.ts` on the in-memory model, plus settings, start guards and helpers.
- `__tests__/UserWorkflowDefinitions.mongo.test.ts`: the same scenarios on MongoDB 7, in a database created for the run and dropped after. Listed in `test/integrationSuites.js`.
- `workflow/WorkflowRunner/__tests__/WorkflowRunner.userDefinitions.engine.test.ts`: two runners on real engine hosts sharing one store.
- `workflow/WorkflowRunner/__tests__/WorkflowRunner.shippedDefinitions.test.ts`: every shipped definition through the runner's registration path.
- `services/Workflow/__tests__/workflowAccess.userDefinitions.test.ts` and `ReactoryWorkflowService.userDefinitionSource.test.ts`.
- `services/Workflow/__tests__/ReactoryWorkflowService.userDefinitions.test.ts`: the authoring scenarios in `support/userDefinitionScenarios.ts` through the workflow service, on the in-memory model; `ReactoryWorkflowService.userDefinitions.mongo.test.ts` runs them on MongoDB 7 (listed in `test/integrationSuites.js`).
- `services/Workflow/__tests__/userDefinitionSharing.test.ts`: every sharing check.
- `__tests__/draftChecks.test.ts`: the draft checks and the limits.
- `workflow/WorkflowRunner/__tests__/WorkflowRunner.userWorkflowAuthoring.engine.test.ts`: author, publish, run, share with a team, schedule, unshare and delete on a real engine host.
- `resolvers/Workflow/__tests__/WorkflowResolver.userDefinitions.test.ts` (needs the telemetry module, so CI skips it) and `graph/types/__tests__/WorkflowUserDefinitionsSchema.test.ts`.
- Promotion (WP-34): `__tests__/support/promotionScenarios.ts` (store and loader, including each fail-closed case, on the in-memory model in `UserWorkflowDefinitions.test.ts` and on MongoDB 7 in `UserWorkflowDefinitions.mongo.test.ts`), `__tests__/promotion.test.ts` (the record and `workflowBuildTier`), `__tests__/promotionChecks.test.ts` (every finding code classified; one finding of each kind), `services/Workflow/__tests__/support/userPromotionScenarios.ts` (who may promote and withdraw, exact content, promotion fields refused, audit; in memory and on MongoDB 7), `workflow/YamlFlow/__tests__/execution/PromotedSharedRunGuard.test.ts`, and `workflow/WorkflowRunner/__tests__/WorkflowRunner.promotion.engine.test.ts` (a promoted version runs its privileged step for its owner, on the owner's schedule and on a second server; refused in a shared run, after withdrawal, and when not promoted).
- Shared runs: `workflow/YamlFlow/__tests__/execution/SharedRuns.engine.test.ts` (the secret rules, the record and `service_invoke`, on a real engine host), `workflow/WorkflowRunner/__tests__/WorkflowRunner.sharedRuns.engine.test.ts` (stamping, `invoke_workflow` down a chain, pinned schedules and publishing, through the runner on a real engine host) and `workflow/YamlFlow/__tests__/execution/RunAuthority.test.ts`.

# User-owned workflows (rollout notes)

For operators upgrading a running installation to the release that adds user-owned workflows, personal schedules and the keychain. The design and code are described in `src/modules/reactory-core/workflow/README.md` ("User-Owned Workflows") and in `docs/ENVIRONMENT_CONFIGURATION.md` sections 6 to 11.

## What is new

- **One access decision for workflows, schedules and runs.** `core.WorkflowAccessService` decides who may view, start, schedule, edit and manage a workflow, a schedule or a run. Every door to workflows (GraphQL, REST, the `invoke_workflow` step, agent tools that use the workflow service, the scheduler) goes through it. A workflow, schedule or run the caller may not see is answered for exactly as an unknown one.
- **User-owned workflows.** A user with the `WORKFLOW_AUTHOR` role can write a workflow, publish versions of it, and share it with people, teams, organisations and business units of the same client. A user-owned workflow is always built in the restricted tier: only steps registered as safe, an outbound address policy for `api_call`, no access to the server's environment, bounded loops, delays and patterns.
- **Personal schedules.** A user can schedule a workflow they may schedule. The schedule is theirs alone and always runs as them.
- **The keychain.** Each user keeps named secrets, encrypted at rest (`REACTORY_SECRET_KEYS`). Definitions, schedules and start inputs refer to them by name (`${secrets.NAME}`, `{ "$secret": "NAME" }`); a value is resolved only inside the step that needs it and is never stored in a run or returned by the API.
- **Shared runs.** A run of a user-owned workflow started by someone other than its owner acts with no more authority than the owner has, and uses only the secrets the starter passed.
- **Step approval.** In such a run of a promoted version, each privileged step waits until the workflow's owner or a workflow administrator of the client approves it, and then runs with the approver's rights; a rejected or unanswered request ends the run. Requests are answered with `answerWorkflowStepApproval`, and expire after the client's `workflow.approvals.expiry` (7 days by default).
- **A switch per client.** User-owned workflows are off in every client until an operator turns them on (see "Turning user-owned workflows on").
- **The workflow audit log.** `workflowAuditLog` (GraphQL) and `GET /workflow/audit` (REST) show the workflow events of the caller's client to its workflow administrators.

## What behaves differently after the upgrade

These apply as soon as the release is deployed, whether or not any client turns user-owned workflows on.

### Workflows

| Area | After the upgrade |
| --- | --- |
| Platform workflows without roles | Any signed-in user may view and start them, as before (`REACTORY_WORKFLOW_PLATFORM_ACCESS=legacy-open`). Nobody but a workflow administrator may schedule them. |
| The privileged core workflows (deploy, archive, purge, cluster sync and the like) | Locked to `ADMIN`, `WORKFLOW_ADMIN`, `SYSADMIN` and `SYSTEM`. Ordinary users cannot start them, and workflow operators no longer see them. |
| Development workflows (`reactory-dev.*`) | Locked like the core ones, and not registered at all when `NODE_ENV=production` unless `REACTORY_DEV_WORKFLOWS=enabled`. |
| Platform YAML definitions | A role list under `metadata.security.roles` locks a workflow. `metadata.security.startFromSharedRuns: true` marks a platform workflow that a shared run may start; nothing shipped is marked. |
| The `user-` namespace | Belongs to the definition store. `saveWorkflowDefinition`, `saveWorkflowYaml` and `deleteWorkflowDefinition` refuse it for every caller, administrators included; the catalog scan skips a catalog folder with such a name, with a warning; nothing else registers a definition there. User-owned workflows change only through the user workflow API. |
| Agent tools and other modules | Starting a workflow through the workflow service is checked as the caller (or, from a run, as the run's identity). |

### Runs and history

| Area | After the upgrade |
| --- | --- |
| Who sees a run | Its starter, and workflow administrators and operators of the run's client, and platform roles. Inputs, variables and step outputs of other people's runs are no longer visible to ordinary users. |
| "My runs" on engine stores other than MongoDB | An ordinary user's list is empty on SQLite, Postgres and in-memory persistence until the engine records the starter on each run (a later release). Administrators and operators see their client's runs on every store. |
| Run logs | Served only through the access check. A run that left the live collection (archived) is readable by workflow administrators and operators only. |
| Runs whose user was deleted | Stop at their next step, terminated with a recorded reason. |
| Identity of a running workflow | Read again at least every `WORKFLOW_CONTEXT_CACHE_TTL_MS` (five minutes), so role, membership and deletion changes reach running workflows within that time. |
| Workflow tasks (approvals) | Read, completed, changed and deleted only by the task's user or a workflow administrator of the run's client. |
| Deleting run history | Needs the same right as cancelling the run, within its client, behind the `ADMIN`/`WORKFLOW_ADMIN` gate. Only a run that can be read and that the caller may control is deleted; any other is answered as an unknown one. Clearing a workflow's history deletes only the runs of the caller's client, and never a run recorded without a client. |

### Schedules

| Area | After the upgrade |
| --- | --- |
| `runAs` | Must name an existing, not deleted user; otherwise the schedule does not start, at every firing. A schedule without `runAs` runs as `SYSTEM_USER_EMAIL`, which must then name an existing user too. That includes the archive retention schedule. |
| Client of a scheduled run | The `runAs.partnerKey` client, where given. |
| Properties and `runAs` of platform schedules | Shown only to workflow administrators and platform roles. |
| Personal schedules | Run as their owner only, and are re-checked at every firing: the owner must still exist, be a member of the client and be allowed to start the workflow. Otherwise the schedule is disabled with a reason and the owner is notified. |

### REST and files

| Area | After the upgrade |
| --- | --- |
| `/workflow/*` | Every route needs a signed-in user, and roles as the GraphQL operations do: starting and reading runs `USER`; status, metrics and schedule lists `ADMIN`, `WORKFLOW_ADMIN` or `WORKFLOW_OPERATOR`; pausing, resuming and cancelling runs `WORKFLOW_ADMIN` or `WORKFLOW_OPERATOR`; schedule changes, the audit log and configurations `ADMIN` or `WORKFLOW_ADMIN`. Creating and changing schedules over REST answers 501; use GraphQL. |
| `/cdn` | The `workflows` folder of the data folder (schedule files, catalog files, run logs) is no longer served as static files. Run logs and artifacts are served only through the run access check. |

## Before deploying

1. **Check every schedule's run-as user.** For each platform schedule file in `<APP_DATA_ROOT>/workflows/schedules`, check that `runAs.email` names an existing user who is not deleted. Check that `SYSTEM_USER_EMAIL` names one too, in every environment.
2. **Set `REACTORY_SECRET_KEYS` on every server**, the same value everywhere, and back it up apart from the database (see "Secret keys"). Without a key the keychain refuses to store secrets.
3. **Decide about development workflows.** Set `REACTORY_DEV_WORKFLOWS=enabled` where `reactory-dev.*` workflows are needed in production; they are off there by default.
4. **Decide the default for platform workflows without roles.** `REACTORY_WORKFLOW_PLATFORM_ACCESS=legacy-open` (the default) keeps them open to signed-in users; `restricted` limits them to workflow administrators. Add `metadata.security.roles` to any platform workflow that should be limited either way.
5. **Tell workflow operators** that they no longer see the locked core workflows, and grant `WORKFLOW_ADMIN` to those who must run them.
6. **Check the engine store.** On stores other than MongoDB, ordinary users see no runs of their own until a later release.
7. **Look for catalog folders named `user-...`** in `<REACTORY_DATA>/workflows/catalog`. Such folders do not belong in the catalog: from this release the catalog scan skips them with a warning at start, and they can be deleted. After deleting one, check that the owner of that namespace can save, and that their published versions show `REGISTERED` (`userWorkflow`). On a fresh installation there are none.
8. **Scan schedule files for credentials** with `bin/scan-schedule-credentials.sh` and move what it finds to keychains (see "Secrets in schedules").
9. **Decide which platform workflows, if any, a shared run may start**, and mark them with `startFromSharedRuns: true` (in the module's registration, or under `metadata.security` in the YAML file). None is marked by default, so a shared run can start only user-owned workflows.
10. **On several servers**, keep the default sync intervals (`REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS`, `REACTORY_SCHEDULE_SYNC_INTERVAL_MS`, 30 seconds each) or shorter, and give every server the same keyring.
11. **Plan the roles per client**: who gets `WORKFLOW_AUTHOR`, `WORKFLOW_OPERATOR` and `WORKFLOW_ADMIN`.
12. **Leave the switch off** until a client is ready, then turn it on (next section).

## Turning user-owned workflows on

Each client has the setting `workflow.definitions.enabled`. User-owned workflows are on for the client only when its data is `{ "enabled": true }`:

```json
{ "name": "workflow.definitions.enabled", "data": { "enabled": true } }
```

- **Default: off.** A client without the setting, with any other value, or whose settings cannot be read, has them off.
- **Where to set it.** A client created from a configuration file (`src/data/clientConfigs/<client>/`, or an enterprise configuration) gets its settings from that file at every start, so set it there; a change made only in the admin screens is replaced at the next start. Otherwise set it through the admin screens or the `ReactoryClientUpdateSettings` mutation.
- **How fast it applies.** At once on the server that saved the change through the admin API; on every other server within 60 seconds (each server keeps a client's value for at most a minute).
- **It is audited.** A change through the admin API that turns the switch on or off writes `workflow_settings.user_workflows`.

While the switch is off for a client:

- creating, saving, publishing, disabling, enabling, deleting and sharing a user-owned workflow, and the `userWorkflow` and `userWorkflows` queries, are refused with "User-owned workflows are not enabled for this client", whatever roles the caller holds;
- the client's user-owned workflows are not listed, cannot be read and cannot be started by anyone, platform roles included, through any door;
- a personal schedule on a user-owned workflow skips its slots and stays enabled, so it fires again once the switch is on; it is also hidden from its owner and cannot be changed;
- runs already in flight finish. Runs stay visible to their starter and to the client's workflow administrators and operators, who can still cancel them;
- nothing is deleted.

The switch does not cover the keychain, or personal schedules on platform workflows.

## Roles

| Role (in the current client) | May |
| --- | --- |
| `USER` | View and start platform workflows without roles (by default); view and start workflows shared with them; create their own schedules on workflows shared with them or locked to a role they hold; see their own runs; keep their own secrets. |
| `WORKFLOW_AUTHOR` | All of the above, and create, save and publish their own workflows. Counts in any enabled membership of the client. |
| A person a workflow is shared with | View and start its published versions and schedule it for themselves. Never its draft, never edit, share or delete it. Their runs of it act with no more authority than its owner has; a privileged step of a promoted version in their run waits for an approval, which they cannot give themselves. |
| The owner of a promoted workflow | Approve or reject the privileged steps of other people's runs of it, which then run with the owner's rights. |
| `WORKFLOW_OPERATOR` | See every run of the client and pause, resume and cancel them; read status and metrics. Not the locked core workflows. |
| `WORKFLOW_ADMIN`, `ADMIN` | Everything in their client except secret values: every workflow, schedule and run, including private ones (each read of a private definition is audited); change platform schedules; read the workflow audit log. Author without `WORKFLOW_AUTHOR`. Approve or reject privileged steps in shared runs of promoted workflows of the client, which then run with the administrator's rights. |
| `SYSADMIN`, `SYSTEM` (on the user record) | Allowed by every access decision; the role gates of the GraphQL operations and REST routes still apply. |

`WORKFLOW_OPERATOR`, `WORKFLOW_ADMIN` and `ADMIN` count only in an enabled, client-level membership of the client the caller is acting in; `WORKFLOW_AUTHOR` counts in any enabled membership of that client. An administrator of one client has no rights in another.

## Settings

Client settings, read with `partner.getSetting`. None is created when absent.

| Setting | Default | What it does |
| --- | --- | --- |
| `workflow.definitions.enabled` | off | Turns user-owned workflows on for the client (above). |
| `workflow.definitions.limits` | 20 workflows per user, 10 versions per workflow, 256 KiB source, 50 steps | Limits for authors who are not workflow administrators. `docs/ENVIRONMENT_CONFIGURATION.md` section 11. |
| `workflow.schedules.limits` | 10 schedules per user, 15 minutes between firings, 1 run at once | Limits for personal schedules of non-administrators. Section 10. |
| `workflow.restricted.outbound` | no hosts | Hosts a restricted `api_call` may reach although they resolve to private or loopback addresses. Section 8. |
| `workflow.approvals.limits` | 10 open requests per run | `{ "openRequestsPerRun": n }`, 1 to 100. A run's executions over it wait without making a request, a task or a notification until one of its requests is answered, expires or is closed. Section 11. |
| `workflow.approvals.expiry` | 7 days | How long a step approval request waits for an answer before the run ends: `{ "days": n }` or `{ "hours": n }`, 1 hour to 30 days; anything else means the default. Section 11. |

Environment variables (declared in `src/modules/reactory-core/env.ts`, so they show on the `/environment` page):

| Variable | Default | Section |
| --- | --- | --- |
| `REACTORY_SECRET_KEYS` | none (secret) | 6 |
| `REACTORY_CREDENTIAL_KEY` | none (secret); used only when `REACTORY_SECRET_KEYS` is not set | 6 |
| `REACTORY_DEV_WORKFLOWS` | registered unless `NODE_ENV=production` | 7 |
| `REACTORY_WORKFLOW_PLATFORM_ACCESS` | `legacy-open` | 7 |
| `REACTORY_WORKFLOW_RESTRICTED_MAX_WHILE_ITERATIONS`, `REACTORY_WORKFLOW_RESTRICTED_MAX_FOREACH_ITEMS` | `1000` each | 7 |
| `WORKFLOW_CONTEXT_CACHE_TTL_MS` | `300000` (five minutes) | 7 |
| `REACTORY_WORKFLOW_OUTBOUND_TIMEOUT_MS`, `REACTORY_WORKFLOW_OUTBOUND_MAX_RESPONSE_BYTES`, `REACTORY_WORKFLOW_RESTRICTED_MAX_DELAY_MS`, `REACTORY_WORKFLOW_RESTRICTED_REGEX_TIMEOUT_MS` | `30000`, 5 MiB, 30 days, `100` | 8 |
| `REACTORY_WORKFLOW_DELAY_DURABLE_THRESHOLD_MS` | `60000` | 9 |
| `REACTORY_SCHEDULE_SYNC_INTERVAL_MS` | `30000` | 10 |
| `REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS` | `30000` | 11 |

The stores use the main MongoDB connection (`MONGOOSE`); there is no separate connection string.

## Secret keys

`REACTORY_SECRET_KEYS` is a comma-separated list of `kid:key` pairs; the first is the active key. Every server that reads or writes secrets needs the same list.

- **Rotation**: add the new key at the end on every server and restart; move it to the front and restart; run `bin/rotate-user-secrets.sh` (dry run), then `bin/rotate-user-secrets.sh --apply`; remove the old key once a dry run reports nothing left and no failures. Section 6 of `docs/ENVIRONMENT_CONFIGURATION.md` has the details.
- **Backup**: keep the keyring in a secrets manager, backed up apart from the database. A lost keyring makes every stored secret unrecoverable; a database backup without its keyring cannot be decrypted.
- **Never rename a key id** or change the key behind one: records name the key they were written under.

## Secrets in schedules

Platform schedule files keep their `properties` as plain text, and every run receives them as inputs. `bin/scan-schedule-credentials.sh` reads the schedule files in `<APP_DATA_ROOT>/workflows/schedules` and lists each property that looks like a credential: the file, the schedule id, the property path and why it was reported. It never prints a value and writes nothing.

```bash
bin/scan-schedule-credentials.sh
bin/scan-schedule-credentials.sh --dir=/path/to/schedules --json
```

Exit codes: 0 nothing found, 1 findings (or a file that could not be read), 2 no such folder or a bad argument. The rules are heuristics; read each finding. For each real one, have the user the schedule runs as store the value in their keychain (`setUserSecret`), then replace the value in the file with `{ "$secret": "NAME" }`. The marker resolves against the keychain of the run's user, inside a step that accepts secrets.

## Audit events

Written through `core.ReactoryAuditService`. The first four groups are in the workflow audit log (`workflowAuditLog`, `GET /workflow/audit`), which only workflow administrators of the client and platform roles acting in it can read, and only for the client they act in. Keychain events are in the general audit log.

| Action | Resource type | When | Notes |
| --- | --- | --- | --- |
| `workflow_definition.create` | `workflow_definition` | A user-owned workflow is created. | |
| `workflow_definition.publish` | `workflow_definition` | A version is published. | |
| `workflow_definition.disable`, `.enable` | `workflow_definition` | A version, or every version, is disabled or enabled. | |
| `workflow_definition.delete` | `workflow_definition` | A workflow is deleted. | |
| `workflow_definition.share` | `workflow_definition` | Its sharing changes. | Before and after, as ids. |
| `workflow_definition.admin_read` | `workflow_definition` | A workflow administrator or platform role reads a private definition that is not theirs. | |
| `workflow_schedule.create`, `.update`, `.delete` | `workflow_schedule` | A schedule is created, changed or deleted through the API. | |
| `workflow_schedule.system_disable` | `workflow_schedule` | The scheduler disables a personal schedule at a firing. | With the reason. |
| `workflow_access.denied` | `workflow_access` | A caller is refused a start, a read by id, a change or a schedule on a workflow, or a change to a schedule. | One per refused call, not per item filtered out of a list. Records the caller, the client, the permission, the operation and the rule. Not written when the item belongs to another client, so the log never tells an unknown item from one in another client. |
| `workflow_settings.user_workflows` | `workflow_settings` | The switch is turned on or off through the admin API. | |
| `workflow_run.delete` | `workflow_run` | Run history is deleted: one run, a batch, or a workflow's history cleared. | The caller, the client, the run ids or workflow, and how many were deleted. Only when something was deleted. |
| `workflow_step_approval.request` | `workflow_step_approval` | A run of a promoted version by someone other than its owner reaches a privileged step. | The request, workflow, version, content hash, run, step, fingerprint, owner and starter. Never a secret value or the step's resolved configuration. |
| `workflow_step_approval.approve`, `.reject` | `workflow_step_approval` | A request is answered. | The approver, `scope` (`once` or `run`) and `samePerson` (the approver started the run). Not the approver's reason. |
| `workflow_step_approval.expire`, `.supersede`, `.close` | `workflow_step_approval` | A request expires, is replaced by a new one (what the step would run changed, or the approver may no longer approve), or can no longer be answered (the run stopped waiting, or the promotion was withdrawn). | |
| `workflow_step_approval.execute` | `workflow_step_approval` | A step runs under an approval. | One per execution, with the step that ran. |
| `user_secret.set`, `.remove` | `user_secret` | A user sets or removes a secret. | Never the value. |
| `user_secret.resolve` | `user_secret` | A step resolves a secret. | With the workflow, run, schedule and step that asked. A resolve whose audit cannot be written fails. |

Filters of the workflow audit log: `nameSpace` with `workflowName`, `action` (`CREATE`, `UPDATE`, `DELETE`, `ACCESS`, `DENY`), `resource` (`WORKFLOW`, `SCHEDULE`, `ACCESS`, `CONFIGURATION`, `INSTANCE`, `APPROVAL`), `userId`, `success`, `timestampFrom`, `timestampTo`. Paged, newest first, at most 100 per page.

## Why can this person not see or start this workflow?

Work through these in order; the first that applies is the answer.

1. **Is it user-owned, and is the switch on for its client?** Its namespace is `user-<ownerId>`. With `workflow.definitions.enabled` off, nobody can see it.
2. **Is the person acting in the workflow's client?** A user-owned workflow belongs to exactly one client; a platform workflow may name clients in `access.clients`. Nothing overrides this, not even administrator roles of another client.
3. **Is the version still published and registered?** A workflow administrator can read the workflow with `userWorkflow`: each version shows its status and `registration` (`REGISTERED`, `REJECTED` with the problems, `RETIRED`, `NOT_LOADED`). A disabled or deleted version is hidden from everyone. On several servers, a just-published version reaches the others within `REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS`.
4. **Is it a development workflow on a production server?** They are not registered unless `REACTORY_DEV_WORKFLOWS=enabled`.
5. **Does the person hold the role in the right place?** Roles count only in enabled memberships of the current client, at client level unless the workflow's lock names an organisation or business unit. A role on the user record counts only for users with no memberships, and for `SYSADMIN` and `SYSTEM`.
6. **Is it shared with them?** A private workflow is for its owner and the client's workflow administrators. A shared one admits the people and teams it names, and those who satisfy all of its locks together (roles, organisations, business units). Team membership is read from the team's members list; business unit membership from enabled memberships and from the unit's members list.
7. **Is it a platform workflow without roles?** It is open to signed-in users with `REACTORY_WORKFLOW_PLATFORM_ACCESS=legacy-open`, and to workflow administrators only with `restricted`. Scheduling it always needs a workflow administrator.
8. **Is it a start from a shared run?** A run of someone else's workflow may start only user-owned workflows and platform workflows marked `startFromSharedRuns`, and only those its owner may start too.
9. **Look in the workflow audit log** for `workflow_access.denied` with the person's id (`userId`) or the workflow (`nameSpace`, `workflowName`): `details.rule` names the rule that refused (`feature-disabled`, `private`, `owner-only-permission`, `no-grant`, `platform-default` and so on).

The person can see their own permissions on a workflow they can view in `RegisteredWorkflow.myPermissions`.

## Not decided yet

On a server with several clients, who may save or delete platform workflow definitions, run the retention sweep (`sweepWorkflowInstances`) and purge archives, each of which reaches every client, is still being decided. These release notes do not change them. The access matrix leaves those cells unchecked and marks them as under decision.

## Tests

The rules above are stated cell by cell in one table, `src/modules/reactory-core/services/Workflow/__tests__/support/accessMatrixTable.ts`: principals by doors by resources, with and without the switch. `accessMatrix.test.ts` next to it runs every cell in CI through the service, the REST router and the `invoke_workflow` step; `resolvers/Workflow/__tests__/WorkflowResolver.accessMatrix.test.ts` runs the GraphQL cells through the resolvers where the telemetry module is present.

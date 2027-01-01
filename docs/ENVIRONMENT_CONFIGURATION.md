# Reactory Environment Configuration & Resolution Guide

This document defines how environment configuration is structured, resolved, cascaded, and loaded across the Reactory platform.

---

## 1. Overview

Reactory uses dotenv files for configuration across local development, containerised builds (Docker/Podman), and production deployments (Bare-metal, VMs, Kubernetes).

Historically, utilities assumed that both a **Configuration ID** (default: `reactory`) and an **Environment ID** (default: `local`) were always present, attempting to load `config/<config-id>/.env.<env-id>`.

In modern deployments:
- **Production environments** typically supply a single `.env` file (e.g., mounted to `/reactory/reactory-express-server/.env` or placed in `config/<config-id>/.env`) **without an environment suffix**.
- **Development environments** often maintain a base `.env` alongside an environment-specific overlay like `.env.local` or `.env.development`.

To support both patterns seamlessly, Reactory uses a **two-stage cascading resolution**.

---

## 2. The Two-Stage Cascading Model

When any launcher or utility in `bin/` runs, it resolves configuration in two stages:

```
┌────────────────────────────────────────────────────────┐
│ Stage 1: Base Environment (.env)                      │
│ Checks:                                                │
│   1. config/<config-id>/.env                           │
│   2. ./.env (root)                                     │
└──────────────────────────┬─────────────────────────────┘
                           │
                           ▼
┌────────────────────────────────────────────────────────┐
│ Stage 2: Environment Override (.env.<environment>)     │
│ Checks (if environment ID provided or defaulted):      │
│   1. config/<config-id>/.env.<environment>             │
│   2. ./.env.<environment>                              │
└──────────────────────────┬─────────────────────────────┘
                           │
                           ▼
┌────────────────────────────────────────────────────────┐
│ Resolution & Merging                                   │
│ • Both exist: Merged into ./.env (override wins)       │
│ • Override only: Copied to ./.env                      │
│ • Base only (Production): Used directly without error  │
└────────────────────────────────────────────────────────┘
```

### Key Rules
1. **Base First**: Default settings, common ports, application keys, and non-sensitive fallbacks are defined in the base `.env`.
2. **Override Precedence**: If `.env.<environment>` exists (e.g., `.env.local`), any key present in both files takes the value from the override file.
3. **No False Failures in Production**: In production, where no environment ID is passed and `.env.local` does not exist, the scripts **gracefully fall back** to the base `.env`. The absence of `.env.local` is **not** an error.

---

## 3. Shared Helpers (`bin/shared/shell-utils.sh`)

The resolution logic is centralized in `bin/shared/shell-utils.sh`:

### `resolve_env_files [client_key] [target_env]`
Locates the base environment file (`BASE_ENV_FILE`) and the optional override file (`OVERRIDE_ENV_FILE`). Fails only if **neither** file exists.

### `copy_env_file [client_key] [target_env]`
Prepares the active `./.env` file in the project root:
- Merges base + override when both exist.
- Copies the available file if only one exists.
- Leaves `./.env` untouched if it is already the active base and no overrides exist.

### `source_env_file [client_key] [target_env]`
Exports the variables into the calling shell.
> **Safety Note:** Standard bash `source` can fail or execute unwanted commands if values contain shell metacharacters (e.g. unquoted passwords with `&`, `<`, `>`, `^`). `source_env_file` parses dotenv key-value pairs cleanly, safely strips surrounding quotes, and exports them directly into the environment.

### `get_env_file_path [client_key] [target_env]`
Returns the canonical path to the active environment file, checking for overrides first and falling back to base `.env`.

---

## 4. Usage Across Environments

### Local Development
In local development, you typically run:
```bash
bin/start.sh
```
This resolves `config/reactory/.env` (base) and `config/reactory/.env.local` (override), merges them into `./.env`, and starts nodemon with `env-cmd -f ./.env`.

To target a specific tenant or environment:
```bash
bin/start.sh myclient staging
```

### Production Deployment
In production, your deployment pipeline (Kubernetes Secret, Podman volume mount, or CI/CD deploy hook) provides a single `.env` file:
```bash
# Deployed container or server directory:
/reactory/reactory-express-server/.env
```
When running commands without parameters:
```bash
bin/start.sh --no-nodemon
bin/reactory workflow execute --id=MyWorkflow
bin/migrate.sh up
```
The scripts automatically detect `./.env`, verify that `.env.local` does not exist, and run directly against `./.env` without warning or error.

---

## 5. Script Integration Reference

Every script in `bin/` conforms to this pattern:

| Script | How Environment is Loaded |
|--------|---------------------------|
| `bin/start.sh` | Dev server; auto-restarts; supports `--bun` and `--bun-version=VERSION` |
| `bin/start-otel.sh` | Dev server with OTLP telemetry; supports `--bun` and `--bun-version=VERSION` |
| `bin/debug.sh` | Debugger attached; supports `--bun` and `--bun-version=VERSION` |
| `bin/generate.sh` | Code generation runner; supports `--bun` and `--bun-version=VERSION` |
| `bin/run.sh` | Dynamically resolves `app/index.js`; supports `--bun` and `--bun-version=VERSION` |
| `bin/run-otel.sh` | Continuous restart loop; preloads OTLP; supports `--bun` and `--bun-version=VERSION` |
| `bin/serve.sh` | `copy_env_file`, `source_env_file`, then `env-cmd -f ./.env` with PM2 |
| `bin/bun.sh` | Dedicated Bun runner; resolves `app/index.js`; supports `--bun-version=VERSION` |
| `bin/reactory` | Unified CLI; resolves base + override; supports `--bun` and `--bun-version=VERSION` |
| `bin/jest.sh` | Jest / Bun test runner; supports `--bun` and `--bun-version=VERSION` |
| `bin/mocha.sh` | Mocha test runner; supports `--bun` and `--bun-version=VERSION` |
| `bin/migrate.sh` | MongoDB migration runner; supports `--bun` and `--bun-version=VERSION` |
| `bin/migrate-typeorm.sh` | TypeORM migration runner; supports `--bun` and `--bun-version=VERSION` |
| `bin/backup.sh` | `source_env_file` (safe export of DB credentials) |
| `bin/restore.sh` | `source_env_file` (safe export of DB credentials) |
| `bin/compose.sh` | `copy_env_file`, `source_env_file`, passes `--env-file ./.env` |
| `bin/docker-compose.sh` | `copy_env_file`, `source_env_file`, passes `--env-file ./.env` |
| `bin/podman-compose.sh` | `copy_env_file`, `source_env_file`, passes `--env-file ./.env` |
| `bin/build.sh` | `copy_env_file`, `source_env_file`, packages resolved `.env` into build tar |
| `bin/depends.sh` | Checks for `.env.<env>`, falls back to base `.env` or `./.env` |
| `bin/terraform.sh` | Sources base `.env` first if present, then environment override if present |

---

## 6. Secret Encryption Keys (`REACTORY_SECRET_KEYS`)

`src/security/secretCrypto.ts` encrypts secrets that are stored for users, such as keychain entries. It uses AES-256-GCM with a key derived by scrypt from a master key and a random salt per record. Each stored record names the key it was written under, and is bound to its owner and name, so it cannot be copied to another user. Older stores (the OAuth token store and module-specific credential encryption) still use their own variables and are not affected by this section.

### Configuration

```bash
# kid:key pairs, comma-separated. The first entry is the active key.
REACTORY_SECRET_KEYS=k2026b:<new key>,k2026a:<older key>
```

- **Active key**: new records are always written under the first entry. The other entries are only used to read records written under them.
- **Key id (`kid`)**: 1-64 letters, digits, `.`, `_` or `-`. It is stored in every record, so never rename a key id or change the key behind one.
- **Key**: at least 16 characters; everything after the first `:` of the entry. Generate one with `openssl rand -base64 32`.
- **Fallback**: only when `REACTORY_SECRET_KEYS` is unset or blank, `REACTORY_CREDENTIAL_KEY` is used as a single key with the id `default`.
- **No key**: with neither variable set, the server refuses to encrypt or decrypt secrets (`SecretKeyringMissingError`). It never falls back to `SECRET_SAUCE` or any other variable.

Every server process that reads or writes secrets must have the same keyring.

### Adding a key and retiring an old one

1. **Add** the new key at the **end** of the list on every server instance and restart them. Nothing changes yet, but every instance can now read records written under it.
2. **Activate** it by moving it to the **front** and restarting again. New records are written under it; existing records still decrypt with their own key.
3. **Re-encrypt** existing records under the active key with `bin/rotate-user-secrets.sh --apply` (see [Re-encrypting stored secrets](#re-encrypting-stored-secrets)). It uses `reencrypt()`, which skips records already under the active key.
4. **Retire** the old key by removing its entry once no record uses it (`needsRotation()` is false for every record). A record still under a removed key fails with `UNKNOWN_KEY_ID`.

If you used the fallback, keep reading the old records by listing the credential key under its id: `REACTORY_SECRET_KEYS=k2026a:<new key>,default:<value of REACTORY_CREDENTIAL_KEY>`. Then re-encrypt and retire `default` as above.

On a single instance, steps 1 and 2 can be one change.

### Re-encrypting stored secrets

The keychain (`core.UserKeychainService`) stores each user's secrets in the MongoDB collection `reactory_user_keychain_secrets`. `bin/rotate-user-secrets.sh` walks that collection and re-encrypts every record that is not under the active key. It reads the keyring and `MONGOOSE` the same way the server does, from `./.env` or the file given with `--env-file`.

```bash
# Dry run: decrypts every record that needs rotation, writes nothing.
bin/rotate-user-secrets.sh

# Re-encrypt.
bin/rotate-user-secrets.sh --apply

# Another environment file, a summary as JSON, no line per record.
bin/rotate-user-secrets.sh --apply --json --env-file=config/reactory/.env.production
```

- Run it after the new key is active on every instance (step 2 above), from a host that has the same `REACTORY_SECRET_KEYS` as the servers, old keys included.
- The summary counts records scanned (by key id), already current, re-encrypted, changed while the script ran, and failed. It never prints a value, a ciphertext or a key.
- A record the user replaces while the script runs is left alone; the user's new value is already under the active key.
- A record that cannot be decrypted is listed with its id, owner, name, key id and error code (`UNKNOWN_KEY_ID` when its key is no longer in the keyring), and the exit code is 1. Fix the keyring and run it again before retiring a key.
- Exit codes: 0 done, 1 some records failed, 2 no keyring, no database or a bad argument.
- It is safe to re-run. Retire the old key (step 4) only when a dry run reports nothing left to re-encrypt and no failures.

### Backup and loss

> **Warning:** Losing the keyring makes every stored secret unrecoverable. There is no recovery key. Keep the keyring in a secrets manager and back it up separately from database backups; a database backup without its keyring cannot be decrypted, and a keyring stored beside the database protects nothing.

---

## 7. Workflow Access

`ReactoryWorkflowService` checks every list, read and start of a workflow definition with `core.WorkflowAccessService` (`src/modules/reactory-core/workflow/access/`). Two variables shape what it allows for the workflows that ship with the platform.

### Development workflows (`REACTORY_DEV_WORKFLOWS`)

The `reactory-dev.*` workflows (git commit, test runs, client and desktop builds, local podman deploys, health and self-healing loops) run commands against the server's own source tree. They belong on development servers.

```bash
# enabled | disabled. Unset: enabled unless NODE_ENV=production.
REACTORY_DEV_WORKFLOWS=disabled
```

- **Unset or blank**: registered when `NODE_ENV` is not `production`, not registered when it is.
- **`enabled`** (or `true`, `on`, `yes`, `1`): registered, also in production.
- **`disabled`** (or `false`, `off`, `no`, `0`): not registered.
- **Any other value**: not registered, and a warning is logged at startup.

When they are not registered, the workflow service also treats every workflow in the `reactory-dev` namespace as unknown, for every caller, including copies that earlier runs left in `$REACTORY_DATA/workflows/catalog/reactory-dev/`. Schedules start workflows through the runner directly, so do not schedule a `reactory-dev` workflow on a server where they are turned off.

Whether registered or not, each `reactory-dev` workflow is role-locked to `ADMIN`, `WORKFLOW_ADMIN`, `SYSADMIN`, `SYSTEM` and `DEVELOPER`: a user with only `USER` can neither see nor start it.

### Platform workflows without roles (`REACTORY_WORKFLOW_PLATFORM_ACCESS`)

A shipped or catalog workflow that declares no roles follows this setting.

- **`legacy-open`** (default): any signed-in user of the client may see and start it, as before access checks existed.
- **`restricted`**: only `ADMIN` and `WORKFLOW_ADMIN` of the client, and platform roles, may.
- **Any other value**: `restricted`, with a warning.

A workflow declares roles in its YAML under `metadata.security.roles`, or in its module registration as `roles`. The deployment, cluster sync, archive and purge workflows in `core` ship locked to `ADMIN`, `WORKFLOW_ADMIN`, `SYSADMIN` and `SYSTEM`, in every version found in the catalog.

### Loop limits for user-authored workflows (`REACTORY_WORKFLOW_RESTRICTED_MAX_WHILE_ITERATIONS`, `REACTORY_WORKFLOW_RESTRICTED_MAX_FOREACH_ITEMS`)

A workflow an ordinary user wrote is built in the `restricted` tier (see "Step Trust and Workflow Tiers" in `src/modules/reactory-core/workflow/README.md`). Its `while` and `for_each` steps are bounded:

```bash
# Most iterations of one while loop. Default 1000.
REACTORY_WORKFLOW_RESTRICTED_MAX_WHILE_ITERATIONS=1000
# Most items one for_each may iterate over. Default 1000.
REACTORY_WORKFLOW_RESTRICTED_MAX_FOREACH_ITEMS=1000
```

- Each value must be a positive whole number. Unset, blank or anything else means the default.
- A `while` step's own `maxIterations` applies when it is lower than the server limit; a higher one is ignored.
- The count is per loop: a `while` nested in another loop starts from zero each time the outer loop reaches it.
- A loop that would pass its limit terminates the run with a recorded reason, such as `Step "poll" (while) failed: while "poll" passed its limit of 1000 iterations`. A `for_each` with too many items is stopped before any item runs.
- The values are read when a loop is evaluated, so a change applies to runs already in progress after a restart.
- Trusted workflows (those shipped with the platform and modules, and those a workflow administrator saved or promoted) are not bounded by these settings.

### Who a running workflow acts as (`WORKFLOW_CONTEXT_CACHE_TTL_MS`)

Each step of a YAML workflow acts as the user and client recorded when the run started. The server reads that user and client again when its copy is older than this many milliseconds, so a role change, a membership change or a deleted user reaches running workflows within that time. A run whose user was deleted, or whose client no longer exists, stops at its next step with a recorded reason.

```bash
# Default 300000 (five minutes). 0 reads them for every step.
WORKFLOW_CONTEXT_CACHE_TTL_MS=300000
```

A missing, non-numeric or negative value means the default. A failure to read them is never cached.

---

## 8. Restricted Workflow Runs

A workflow definition is built either `trusted` (module and catalog definitions, and definitions an administrator saved or promoted) or `restricted` (definitions an ordinary user wrote). A restricted run may use only the steps registered as safe, and some of those steps apply extra limits in a restricted run. A trusted run is not affected by anything in this section. The code is in `src/modules/reactory-core/workflow/YamlFlow/policy/`.

### Variables

| Variable | Default | Applies to |
| --- | --- | --- |
| `REACTORY_WORKFLOW_OUTBOUND_TIMEOUT_MS` | `30000` | `api_call`: the default and the maximum time for one call, DNS and redirects included. A step's own `timeout` can only lower it. |
| `REACTORY_WORKFLOW_OUTBOUND_MAX_RESPONSE_BYTES` | `5242880` (5 MiB) | `api_call`: the largest response body accepted. A larger one fails the step. |
| `REACTORY_WORKFLOW_RESTRICTED_MAX_DELAY_MS` | `2592000000` (30 days) | `delay`: the longest wait. A longer one fails the step; it is not shortened. |
| `REACTORY_WORKFLOW_RESTRICTED_REGEX_TIMEOUT_MS` | `100` | `validation` patterns and `retryOnErrors` patterns (`/…/` entries of a step's or the workflow's `retryPolicy`): the longest one pattern test may run. A `validation` step's tests share a budget of ten times this value, and at least one second; so do the `retryOnErrors` tests made for one failed attempt. |

A missing, non-numeric, zero or negative value means the default. Values are read when a step runs, so no restart is needed after a change.

The loop limits for restricted runs are in section 7 (`REACTORY_WORKFLOW_RESTRICTED_MAX_WHILE_ITERATIONS`, `REACTORY_WORKFLOW_RESTRICTED_MAX_FOREACH_ITEMS`).

Fixed limits, not configurable: at most 5 redirects per `api_call`; at most 5 retries and 60 seconds between retries for `api_call`; `validation` and `retryOnErrors` patterns of at most 1,000 characters, tested against values (for `retryOnErrors`, the step's error message) of at most 100,000 characters.

When a `retryOnErrors` pattern reaches one of these limits, the retry filter cannot be evaluated: the failed attempt is not retried, and the step's final error says that the filter could not be evaluated within its limits. Saving a user-owned draft reports a `retryOnErrors` pattern over 1,000 characters (`USER_WORKFLOW_RETRY_PATTERN_TOO_LONG`), and such a draft cannot be published. Plain-text entries (no slashes) are a substring test and have no limit.

### Outbound requests (`api_call`)

A restricted `api_call` may use `http` and `https` only, on the default port (80, 443). The host is resolved once and every address in the answer must be public; otherwise the request is refused. The connection goes to the address that was checked, so a second DNS answer cannot redirect it. Redirects are followed one hop at a time and each hop is checked the same way.

Refused for every host: loopback, private (including `100.64.0.0/10` and IPv6 unique-local), link-local, cloud metadata endpoints, unspecified, multicast, and reserved or documentation ranges. IPv4 addresses written inside IPv6 (`::ffff:127.0.0.1`, NAT64, 6to4) are judged by the IPv4 address they contain.

### Client setting `workflow.restricted.outbound`

Hosts a client's restricted workflows may reach beyond the rules above. It is a client setting like any other: stored in the client's `settings`, read with `partner.getSetting`, never created when absent, and absent means an empty list. The `reactory` client ships it with an empty list (`src/data/clientConfigs/reactory/settings/settings.ts`). Settings are part of a client's configuration, and applying the configuration writes them to the stored client, so change the list in the client's configuration rather than only in the database.

```json
{
  "name": "workflow.restricted.outbound",
  "componentFqn": "core.Setting@1.0.0",
  "data": {
    "allowedHosts": ["api.internal.example", "reports.internal.example:8443", "10.0.4.12:9000"]
  },
  "roles": ["ADMIN"]
}
```

- Each entry is a host name or IP address, optionally with a port. IPv6 addresses take brackets when a port is given: `[fd12::1]:8080`.
- Host names match exactly. There are no wildcards: `example.com` does not cover `api.example.com`.
- An entry without a port allows any port on that host; an entry with a port allows that port only.
- A listed host may also resolve to loopback and private addresses. Link-local, metadata, unspecified, multicast and reserved addresses stay refused even for a listed host.

Listing a host lets every user of the client who can author a workflow send requests to it as the server. List only hosts that authenticate their callers themselves.

### Services (`service_invoke`)

A restricted `service_invoke` may call only a service method that the service has opted in from code with `allowServiceMethodForRestrictedWorkflows(serviceId, method)` (`policy/ServiceInvokeAllowlist.ts`). There is no environment variable or setting for this. No method is opted in by default.

---

## 9. Workflow Delays

The `delay` step waits in one of two ways, in trusted and restricted runs alike:

- **Up to the durable threshold**, with a timer in the server process, as it always has. A delay this short keeps its timing to the millisecond, but it is lost if the server stops, and the step then starts its wait again from the beginning.
- **Above it**, with the workflow engine's durable sleep. The run is suspended, the wake-up time is stored with the instance, and the step finishes on the first engine poll after that time, also after a restart or on another node. A durable delay can be late by up to one poll interval (10 seconds by default).

| Variable | Default | Meaning |
| --- | --- | --- |
| `REACTORY_WORKFLOW_DELAY_DURABLE_THRESHOLD_MS` | `60000` (1 minute) | Delays longer than this sleep in the engine. `0` makes every non-zero delay durable. A missing, non-numeric or negative value means the default. |

The threshold exists because the engine only wakes sleeping runs on its poll tick, so a durable half-second delay would last several seconds.

A timer in the server process cannot wait longer than 2,147,483,647 ms (about 24.8 days). Where the engine cannot suspend a run (the standalone executor used to validate and test definitions), a longer delay fails the step instead of finishing at once.

A run that was in the middle of a delay when this behaviour was deployed was waiting on a timer, so a restart (including the deployment) starts that delay again from the beginning, as before. From then on, a delay above the threshold is stored and survives restarts.

---

## 10. Workflow Schedules

The scheduler runs schedules from two places side by side:

- **Files**: platform schedules, one `*-schedule.yaml` each in `$APP_DATA_ROOT/workflows/schedules`. The folder is watched; any change to a YAML file in it stops and reloads every file schedule. Their run counters live in memory and start from zero after a restart.
- **The database**: schedules in the `reactory_workflow_schedules` collection, such as schedules that belong to a user. Each one is added, changed and removed on its own; a change to one never stops or restarts any other, and the file reload leaves them running. Their run counters are stored with them and survive restarts. Their ids start with `db:`, a prefix no file schedule may use (a file that does is ignored with a warning).

Every scheduled start, from either place, takes a lock for its schedule and minute in the `SchedulerLock` collection first, so only one server runs each time slot.

### Keeping servers in step (`REACTORY_SCHEDULE_SYNC_INTERVAL_MS`)

A database schedule created, changed or removed on one server is applied on that server at once. Every other server applies it at its next sync pass:

| Variable | Default | Meaning |
| --- | --- | --- |
| `REACTORY_SCHEDULE_SYNC_INTERVAL_MS` | `30000` (30 seconds) | Time between two sync passes. Each pass reads the database schedules whose configuration changed since the newest change the server has seen, and restarts only those. `0` turns the periodic pass off: database schedules are then loaded only when the server starts. A missing, non-numeric or negative value means the default. |
| `REACTORY_SCHEDULE_LOCK_TTL_MS` | `600000` (10 minutes) | How long a time slot's lock is kept. Keep it longer than the longest scheduled start. |
| `REACTORY_POD_ID` | host name and process id | Recorded on the slot locks this server takes. |

Details of the sync pass:

- A change is stamped with the clock of the server that wrote it. Each pass re-reads two minutes behind the newest change it has seen, so clocks that differ by less than that lose nothing; re-reading a change already applied restarts nothing.
- Every tenth pass, and the first, reads every database schedule and drops any the server holds that are no longer in the database (for example a document removed by hand).
- Run counters are written by whichever server ran the slot. Writing them does not count as a change, so a run never makes other servers restart the schedule.

### When the database cannot be reached

- At start, file schedules load and run as usual; database schedules are loaded by the first sync pass that succeeds.
- A failed sync pass is logged as a warning and retried at the next interval. Every schedule the server holds keeps running with the configuration it last loaded.
- A time slot whose lock cannot be taken is skipped and logged, for file and database schedules alike: without the lock no server may run it, so it is not run twice.
- If the lock is taken but the run counter cannot be written, the run still starts; that firing is missing from the stored count.

### Personal schedules

A user who holds the `schedule` permission on a workflow can create a schedule of their own through the workflow service (GraphQL `createWorkflowSchedule`). It is a database schedule owned by them, in the client they are signed in to. That permission comes from a workflow whose roles the user holds (a role lock), from owning a user-owned workflow, or from a user-owned workflow shared with them (section 11); a platform workflow with no roles lets any user view and start it but not schedule it.

- **Platform or personal.** `createWorkflowSchedule` takes `kind: PLATFORM | PERSONAL`. Left out, a workflow administrator (ADMIN or WORKFLOW_ADMIN of the client, or a platform role) gets a platform schedule file, as before, and everyone else a personal schedule. A platform schedule stays for workflow administrators only.
- **Always as the owner.** A personal schedule runs as its owner in its client. It cannot carry `runAs`; the service refuses one. A platform schedule's `runAs` is still set by editing its file, and the API refuses it there too.
- **Private.** A personal schedule, its properties included, is visible to its owner and to workflow administrators of its client, and to nobody else, not even to know it exists. Changing, starting, stopping and deleting it is for the same people. Starting and stopping a database schedule enables or disables it in the database, so it holds on every server. The REST schedule routes keep their roles (operators read, administrators change); owners use GraphQL.
- **Secrets.** A property value `{ "$secret": "NAME" }` refers to a secret in the owner's keychain. On every create and change, each such name must be in the owner's keychain for that client, and so must each secret the workflow declares as required, unless the workflow is user-owned and belongs to someone else: runs of such a schedule are shared and read only the secrets the properties pass in. Only the reference is stored and returned.
- **Checked at each firing.** Before each run the scheduler checks that the owner exists and is not deleted, still has an enabled membership in the schedule's client, and may still run the workflow. If not, nothing runs, the schedule is disabled with the reason (shown as `disabledReason`), the owner gets an in-app notification (a `reactory_notifications` document), and an audit event `workflow_schedule.system_disable` is written. There is no fallback to another user. A user-owned workflow (or the pinned version of one) that was disabled or deleted after the server registered it counts as one the owner may no longer run, so the schedule is disabled; that includes a version removed by the version limit in section 11. A lookup that fails, or a workflow not yet registered on that server, only skips the slot. Enabling the schedule again clears the reason, and is refused unless the owner again passes the checks made on any change: the `schedule` permission, the secrets and the limits.
- **Pinned on someone else's workflow.** A personal schedule on a user-owned workflow that belongs to someone other than the schedule's owner is stored pinned to a version (the newest registered one, unless a version is named) and keeps running it when the author publishes another. Only the schedule's owner moves it to another version. One without a version, such as a schedule made before this rule, is disabled at its next firing with a reason saying its owner has to choose a version; nothing runs. When the version limit in section 11 removes a pinned version, the schedule is disabled the same way. The API shows `pinnedVersion`, `latestVersion` and `newerVersionAvailable` on every schedule.
- **Audit.** Creating, changing (including start and stop) and deleting a schedule through the service writes `workflow_schedule.create`, `workflow_schedule.update` and `workflow_schedule.delete` to the audit log, with the acting user and the owner.

### Client setting `workflow.schedules.limits`

Limits on the personal schedules of owners who do not administer workflows in the client. It is read with `partner.getSetting`, never created when absent, and any missing or malformed field takes its default. The `reactory` client ships the defaults (`src/data/clientConfigs/reactory/settings/settings.ts`).

```json
{
  "name": "workflow.schedules.limits",
  "componentFqn": "core.Setting@1.0.0",
  "data": { "maxSchedulesPerUser": 10, "minIntervalMinutes": 15, "maxConcurrent": 1 },
  "roles": ["ADMIN"]
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `maxSchedulesPerUser` | `10` | Personal schedules one user may have in the client, deleted ones not counted. `0` stops non-administrators creating any. Checked when a schedule is created. |
| `minIntervalMinutes` | `15` | Shortest time the cron expression may leave between two firings, in its own timezone, over the coming year (a daily schedule in a zone with summer time is 23 hours apart once a year). Checked on create and change; a firing sooner than this after the last one is also skipped. `0` means no minimum. |
| `maxConcurrent` | `1` | Runs of one schedule that may be in progress at once. A schedule may ask for fewer, not more. A firing while that many of its runs are running or suspended is skipped. |

The limits belong to the owner: a schedule whose owner is a workflow administrator of the client is not limited, and a workflow administrator who changes someone else's schedule is held to that person's limits. A slot skipped for a limit is logged; the schedule stays enabled and nobody is notified.

## 11. User-owned Workflow Definitions

Users can author their own workflows through GraphQL (`createUserWorkflow`, `saveUserWorkflowDraft`, `publishUserWorkflow`, `disableUserWorkflow`, `enableUserWorkflow`, `deleteUserWorkflow`, `setUserWorkflowAccess`; the queries `userWorkflows` and `userWorkflow`). The definitions are documents in the `reactory_workflow_definitions` collection. `src/modules/reactory-core/workflow/README.md` describes the operations and the sharing rules; `src/modules/reactory-core/workflow/definitions/README.md` describes the store and the runner's side. `docs/USER_WORKFLOWS_ROLLOUT.md` is the migration note for operators.

### Client setting `workflow.definitions.enabled`

User-owned workflows are **off** in a client until this setting turns them on:

```json
{ "name": "workflow.definitions.enabled", "data": { "enabled": true } }
```

A client without the setting, with any other value, or whose settings cannot be read, has them off. While they are off, the authoring operations and the `userWorkflow` and `userWorkflows` queries refuse with "User-owned workflows are not enabled for this client"; the client's user-owned workflows cannot be listed, read or started by anyone, platform roles included; a personal schedule on one skips its slots and stays enabled; runs in flight finish; nothing is deleted. The setting does not cover the keychain or personal schedules on platform workflows. Each server keeps a client's value for at most 60 seconds; a change saved through the admin API applies at once on the server that saved it and is audited as `workflow_settings.user_workflows`. A client created from a configuration file gets its settings from that file at every start, so set it there. Read by `src/modules/reactory-core/workflow/definitions/userWorkflowsSwitch.ts`.

### Who may author: the `WORKFLOW_AUTHOR` role

Creating, saving and publishing a definition needs the per-client role `WORKFLOW_AUTHOR`, or a workflow administrator role (ADMIN or WORKFLOW_ADMIN of the client, or a platform role), in the client the user is signed in to. Nobody holds it by default: grant it per user, in each client that should allow authoring. The role is declared by the core module and offered by the `reactory` client (`src/data/clientConfigs/reactory/authentication/roles.ts`). An owner who loses the role keeps their definitions and can still read, disable, enable, share and delete them, but cannot save or publish.

Every user-owned definition runs in the restricted tier (section 8), except a version a workflow administrator of its client promoted after reviewing it (`promoteUserWorkflow`; `src/modules/reactory-core/workflow/README.md`, "Promotion to the trusted tier"). No variable or setting makes a user-owned definition trusted, and none turns promotion on or off: the tier comes only from a promotion record that the promotion path writes and that every server checks against the version's content when it loads it. A promotion creates a new version; anything the owner publishes afterwards is restricted. In a run of a promoted version by anyone but its owner, each privileged step waits for an approval by the owner or a workflow administrator of the client and then runs with the approver's rights; a rejected or unanswered request ends the run (`workflow.approvals.expiry`, below).

The namespace `user-<ownerId>` belongs to the definition store. The platform catalog operations (`saveWorkflowDefinition`, `saveWorkflowYaml`, `deleteWorkflowDefinition`) refuse any namespace that starts with `user-`, and the catalog scan at start skips a catalog folder with such a name, with a warning.

### Runs by someone other than the owner

A run of a user-owned workflow by anyone but its owner, a workflow administrator included, and every run it starts, acts with no more authority than the owner has and with no secret the person starting it did not pass in: a `${secrets.NAME}` written in the workflow fails the step, `invoke_workflow` starts only user-owned workflows and platform workflows marked for such runs (below), and only what the owner may also start, and `service_invoke` calls only methods a service allowed for such runs. `src/modules/reactory-core/workflow/README.md` ("Shared runs") has the rules. There is no variable or setting for them; they cannot be turned off. A sharing change by an owner who is not a workflow administrator that names a role without an organisation or business unit is refused.

**Marking a platform workflow for shared runs.** No platform workflow can be started from such a run until an operator marks it, and none ships marked. The mark is part of the workflow's definition, not a variable or client setting: `startFromSharedRuns: true` on a module's code registration of the workflow, or in its YAML file (module or catalog) under `metadata.security`:

```yaml
metadata:
  security:
    startFromSharedRuns: true
```

Only `true` marks it. It cannot be set through GraphQL or REST: the designer's save calls refuse a definition that names it, and a designer save without the metadata removes it from the file. User-owned workflows never carry it.

Marking a workflow states that the workflow, and whatever it starts in turn, is safe to run as the person who started the shared run, with inputs chosen by the author of the workflow that starts it, and that its result may be returned to that author's workflow. Mark only workflows for which that holds. The marked workflow is still limited by its own access rules (roles), and every owner in the chain must also be allowed to start it.

### Client setting `workflow.approvals.expiry`

How long a step approval request in a shared run of a promoted workflow waits for an answer before it expires and the run ends (`src/modules/reactory-core/workflow/README.md`, "Step approval"):

```json
{ "name": "workflow.approvals.expiry", "data": { "days": 7 } }
```

| Field | Meaning |
| --- | --- |
| `days` | The period in days (fractions allowed). |
| `hours` | The period in hours, instead of `days`. |

A plain number in `data` is read as days. The period must be between 1 hour and 30 days. A client without the setting, a value out of range, both fields at once, anything malformed, a client that is not found and a lookup that fails all mean the default, **7 days**; an out-of-range value is not clamped. The period is read when a request is made and its expiry time is stored on the request, so changing the setting does not move requests already open. Each server keeps a client's value for 60 seconds. Every server looks for expired requests at start and every 60 seconds, and an answer and an expiry that race are decided by one write to the request, so exactly one wins. There is no environment variable. Read by `src/modules/reactory-core/workflow/approvals/approvalSettings.ts`.

While `workflow.definitions.enabled` is off, nobody can answer a request; waiting runs keep waiting and end when their requests expire.

### Client setting `workflow.approvals.limits`

How many step approval requests one run may have open at once:

```json
{ "name": "workflow.approvals.limits", "data": { "openRequestsPerRun": 10 } }
```

A whole number from 1 to 100; anything else, or no setting, means the default, **10**. An execution of a privileged step that would go over it makes no request, no task for the owner and no notification; it waits, and is looked at again whenever one of the run's requests is answered, expires or is closed. An approval for the rest of the run covers such an execution like any other. Whatever the limit, the owner and the client's workflow administrators are notified once per run while it has open requests, not once per request. Each server keeps a client's value for 60 seconds. Read by `src/modules/reactory-core/workflow/approvals/approvalSettings.ts`, with `workflow.approvals.expiry`.

### Keeping servers in step (`REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS`)

A version published, disabled, enabled, deleted or re-shared on one server takes effect there at once. Every other server applies it at its next sync pass.

| Variable | Default | Meaning |
| --- | --- | --- |
| `REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS` | `30000` (30 seconds) | Time between two sync passes. `0` turns the periodic pass off: definitions are then loaded at start and on the server that publishes them. A missing, non-numeric or negative value means the default. |

Until the pass runs, another server answers "Workflow not registered" for a new version, and can still start one that was disabled, deleted or unshared elsewhere.

### Client setting `workflow.definitions.limits`

Limits on the definitions of authors who are not workflow administrators in the client. It is read with `partner.getSetting`, never created when absent, and any missing or malformed field takes its default. The `reactory` client ships the defaults (`src/data/clientConfigs/reactory/settings/settings.ts`).

```json
{
  "name": "workflow.definitions.limits",
  "componentFqn": "core.Setting@1.0.0",
  "data": { "maxDefinitionsPerUser": 20, "maxVersionsPerWorkflow": 10, "maxSourceBytes": 262144, "maxSteps": 50 },
  "roles": ["ADMIN"]
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `maxDefinitionsPerUser` | `20` | Workflows one user may own in the client, deleted ones not counted. Creating one more is refused. `0` stops non-administrators creating any. |
| `maxVersionsPerWorkflow` | `10` | Versions (published or disabled, not deleted) one workflow keeps. When a publish goes over, the oldest versions are deleted until the workflow keeps exactly this many; see below. At least `1`. |
| `maxSourceBytes` | `262144` (256 KiB) | UTF-8 size of a draft's YAML and designer layout together. A create or draft save over it is refused and stores nothing. |
| `maxSteps` | `50` | Steps in a definition, nested steps (branches, `thenSteps`, loops) included. A draft over it is saved with a problem, and publishing is refused while the problem remains. |

The limits apply to the caller: a workflow administrator of the client is not limited, also when acting on someone else's definition.

**The oldest version at the limit.** Publishing never fails for the version limit. After the new version is written, every version beyond the newest `maxVersionsPerWorkflow` is soft deleted (it keeps its document, with `deletedAt` set) and an audit event `workflow_definition.publish` lists them in `removedVersions`; the publish result returns them too. A removed version:

- disappears from the registry on that server at once, and from every other server at its next sync pass: it can no longer be seen or started;
- keeps running where a run of it is already in flight; those runs finish;
- disables, at its next firing, any personal schedule pinned to it (section 10). A schedule that names the workflow without a version runs the newest version still published and is not affected;
- keeps its version number: the next publish never reuses it.

### Audit

Create, publish, disable, enable, delete and every sharing change write `workflow_definition.create`, `.publish`, `.disable`, `.enable`, `.delete` and `.share` to the audit log, with the acting user and the owner; a sharing change records the settings before and after. A workflow administrator reading a private definition that is not theirs (its draft through `userWorkflow` or `userWorkflows`, or its published source through `workflowYamlDefinition`) writes `workflow_definition.admin_read`.

A caller refused a start, a read by id, a change or a schedule on a workflow, or a change to a schedule, writes `workflow_access.denied` with the permission and the rule that refused; not when the item belongs to another client. Step approval requests write `workflow_step_approval.request`, `.approve`, `.reject`, `.expire`, `.supersede`, `.close` and, for each execution under an approval, `.execute`. The workflow audit log (`workflowAuditLog`, `GET /workflow/audit`) shows these events, the definition, schedule and switch events of the caller's client, to its workflow administrators and to platform roles acting in it. `docs/USER_WORKFLOWS_ROLLOUT.md` lists every event.

---

## 12. Declaring and Inspecting Variables

Each module lists the environment variables it uses in its `env.ts` file, which its `index.ts` exports as the module's `env` property. Code outside `src/modules` declares its variables in `src/modules/reactory-core/env.ts`, because the core module ships with every build.

Add an entry whenever code starts to read a new variable:

```ts
{
  key: 'EXAMPLE_API_KEY',
  description: 'API key for the example service.',
  secret: true,
}
```

| Property | Meaning |
|----------|---------|
| `key` | Name of the variable |
| `description` | What the variable does |
| `defaultValue` | Value used when the variable is not set. Leave it out for a secret |
| `secret` | Whether the value must be hidden. A key that looks like a password, token or key is hidden when this is not set |
| `componentFqn` | Client component that edits the variable. A text or password field is used when this is not set |

Users with the `ADMIN` role can see these variables on the `/environment` page, which the `reactory` client lists in its main menu. The API never returns the value of a secret.

Changing a variable needs more than `ADMIN`, because `ADMIN` is a role in one application and a variable applies to every application on the server. The user must hold `ADMIN` in all of them (an application-level membership, not one of an organization), or hold it in the current application and have the `SYSADMIN` or `SYSTEM` role on the user itself. On a server with one application, its administrators can change variables as before. Every change is written to the audit log.

A change on that page:

- applies only to the server process that handled the request
- is lost when that process restarts, so update the `.env` file too
- has no effect on code that read the variable at startup

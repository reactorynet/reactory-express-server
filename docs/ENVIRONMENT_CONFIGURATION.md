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

## 6. Declaring and Inspecting Variables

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

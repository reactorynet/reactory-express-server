#!/bin/bash
# Re-encrypt keychain secrets (reactory_user_keychain_secrets) under the active key of
# REACTORY_SECRET_KEYS. See "Re-encrypting stored secrets" in
# docs/ENVIRONMENT_CONFIGURATION.md and scripts/ops/rotate-user-secrets.ts.
#
# Usage:
#   bin/rotate-user-secrets.sh                    # dry run (default)
#   bin/rotate-user-secrets.sh --apply            # re-encrypt
#   bin/rotate-user-secrets.sh --apply --json     # machine-readable summary
#
# Options:
#   --apply          Write. Without it nothing is written.
#   --json           Print the summary as JSON.
#   --quiet          No line per record.
#   --batch-size=N   Records read per query (default 100).
#   --env-file=<f>   Environment file (default: ./.env when present). It must
#                    hold the same keyring and MONGOOSE as the server.
#
# Safe to re-run: records already under the active key are skipped.
# Output never contains a secret value, a ciphertext or a key.
set -u
cd "$(dirname "$0")/.."

ENV_FILE="./.env"
ARGS=()
for arg in "$@"; do
  case "$arg" in
    --env-file=*) ENV_FILE="${arg#*=}" ;;
    *) ARGS+=("$arg") ;;
  esac
done

# Read KEY=value lines without shell evaluation (connection strings contain
# "&"), the same way bin/shared/shell-utils.sh loads dotenv files. Values in
# the file replace variables already set in the environment.
load_env_file() {
  local file="$1" line trimmed key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    trimmed="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$trimmed" || "$trimmed" == \#* || "$trimmed" != *"="* ]] && continue
    key="${trimmed%%=*}"
    key="${key%"${key##*[![:space:]]}"}"
    key="${key#export }"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    val="${trimmed#*=}"
    val="${val#\"}"; val="${val%\"}"
    val="${val#\'}"; val="${val%\'}"
    export "$key=$val"
  done < "$file"
}

if [[ -f "$ENV_FILE" ]]; then
  load_env_file "$ENV_FILE"
elif [[ "$ENV_FILE" != "./.env" ]]; then
  echo "Environment file not found: $ENV_FILE" >&2
  exit 2
fi

NODE_PATH="" TS_NODE_TRANSPILE_ONLY=true exec node -r ts-node/register \
  scripts/ops/rotate-user-secrets.ts "${ARGS[@]+"${ARGS[@]}"}"

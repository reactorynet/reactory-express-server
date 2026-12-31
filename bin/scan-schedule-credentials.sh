#!/bin/bash
# Report platform schedule properties that look like credentials, so their
# values can move to a keychain. See "Secrets in schedules" in
# docs/USER_WORKFLOWS_ROLLOUT.md and scripts/ops/scan-schedule-credentials.ts.
#
# Usage:
#   bin/scan-schedule-credentials.sh                  # $APP_DATA_ROOT/workflows/schedules
#   bin/scan-schedule-credentials.sh --dir=<folder>   # another folder
#   bin/scan-schedule-credentials.sh --json           # machine-readable result
#
# Options:
#   --dir=<folder>   Schedule folder to scan.
#   --json           Print the result as JSON.
#   --env-file=<f>   Environment file to read APP_DATA_ROOT from (default:
#                    ./.env when present).
#
# Prints the file, schedule id, property path and reason of each finding.
# Never prints a value. Writes nothing.
# Exit codes: 0 nothing found, 1 findings, 2 no such folder or a bad argument.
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

# Read APP_DATA_ROOT from the file without shell evaluation; nothing else in
# the file is needed or exported.
if [[ -f "$ENV_FILE" ]]; then
  value="$(grep -E '^[[:space:]]*(export[[:space:]]+)?APP_DATA_ROOT=' "$ENV_FILE" | tail -n 1 | sed -E 's/^[[:space:]]*(export[[:space:]]+)?APP_DATA_ROOT=//')"
  value="${value#\"}"; value="${value%\"}"
  value="${value#\'}"; value="${value%\'}"
  if [[ -n "$value" ]]; then export APP_DATA_ROOT="$value"; fi
elif [[ "$ENV_FILE" != "./.env" ]]; then
  echo "Environment file not found: $ENV_FILE" >&2
  exit 2
fi

NODE_PATH="" TS_NODE_TRANSPILE_ONLY=true exec node -r ts-node/register \
  scripts/ops/scan-schedule-credentials.ts "${ARGS[@]+"${ARGS[@]}"}"

#!/bin/bash
#$0 - The name of the Bash script.
#$1 - $9 - The first 9 arguments to the Bash script. (As mentioned above.)
#$# - How many arguments were passed to the Bash script.
#$@ - All the arguments supplied to the Bash script.
#$? - The exit status of the most recently run process.
#$$ - The process ID of the current script.
#$USER - The username of the user running the script.
#$HOSTNAME - The hostname of the machine the script is running on.
#$SECONDS - The number of seconds since the script was started.
#$RANDOM - Returns a different random number each time is it referred to.
#$LINENO - Returns the current line number in the Bash script.
# Note this file will only run a compiled version of the application.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

# Source shell-utils (check relative to script, current dir, or REACTORY_SERVER)
if [[ -f "${SCRIPT_DIR}/shared/shell-utils.sh" ]]; then
  source "${SCRIPT_DIR}/shared/shell-utils.sh"
elif [[ -f "./bin/shared/shell-utils.sh" ]]; then
  source "./bin/shared/shell-utils.sh"
elif [[ -n "${REACTORY_SERVER:-}" && -f "${REACTORY_SERVER}/bin/shared/shell-utils.sh" ]]; then
  source "${REACTORY_SERVER}/bin/shared/shell-utils.sh"
fi

# Support setting bun runtime via environment variable (e.g. REACTORY_RUNTIME=bun or USE_BUN=true)
USE_BUN="${USE_BUN:-false}"
[[ "${REACTORY_RUNTIME:-}" == "bun" ]] && USE_BUN=true
BUN_VERSION="${BUN_VERSION:-}"
POSITIONAL=()

for arg in "$@"; do
  case "$arg" in
    --bun)
      USE_BUN=true
      ;;
    --bun-version=*)
      USE_BUN=true
      BUN_VERSION="${arg#*=}"
      ;;
    --bun=*)
      USE_BUN=true
      BUN_VERSION="${arg#*=}"
      ;;
    *)
      POSITIONAL+=("$arg")
      ;;
  esac
done

REACTORY_CONFIG_ID=${POSITIONAL[0]:-reactory}
REACTORY_ENV_ID=${POSITIONAL[1]:-local}

# Resolve application root and compiled app directory
SERVER_ROOT=""
APP_DIR=""

if [[ -f "./app/index.js" ]]; then
  SERVER_ROOT="$(pwd)"
  APP_DIR="${SERVER_ROOT}/app"
elif [[ -f "${SCRIPT_DIR}/../app/index.js" ]]; then
  SERVER_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
  APP_DIR="${SERVER_ROOT}/app"
elif [[ -f "./build/server/${REACTORY_CONFIG_ID}/${REACTORY_ENV_ID}/app/index.js" ]]; then
  SERVER_ROOT="$(pwd)/build/server/${REACTORY_CONFIG_ID}/${REACTORY_ENV_ID}"
  APP_DIR="${SERVER_ROOT}/app"
elif [[ -n "${REACTORY_SERVER:-}" && -f "${REACTORY_SERVER}/build/server/${REACTORY_CONFIG_ID}/${REACTORY_ENV_ID}/app/index.js" ]]; then
  SERVER_ROOT="${REACTORY_SERVER}/build/server/${REACTORY_CONFIG_ID}/${REACTORY_ENV_ID}"
  APP_DIR="${SERVER_ROOT}/app"
elif [[ -n "${REACTORY_SERVER:-}" && -f "${REACTORY_SERVER}/app/index.js" ]]; then
  SERVER_ROOT="${REACTORY_SERVER}"
  APP_DIR="${SERVER_ROOT}/app"
elif [[ -f "/reactory/reactory-express-server/app/index.js" ]]; then
  SERVER_ROOT="/reactory/reactory-express-server"
  APP_DIR="${SERVER_ROOT}/app"
fi

if [[ -z "$APP_DIR" || ! -f "${APP_DIR}/index.js" ]]; then
  echo "❌ [run] Error: Compiled application not found!" >&2
  echo "   Checked locations:" >&2
  echo "     - ./app/index.js" >&2
  echo "     - ${SCRIPT_DIR}/../app/index.js" >&2
  echo "     - ./build/server/${REACTORY_CONFIG_ID}/${REACTORY_ENV_ID}/app/index.js" >&2
  echo "   Please run 'bin/build.sh ${REACTORY_CONFIG_ID} ${REACTORY_ENV_ID}' first." >&2
  exit 1
fi

# Resolve environment file
ENV_FILE=""
if [[ -f "${SERVER_ROOT}/.env" ]]; then
  ENV_FILE="${SERVER_ROOT}/.env"
elif [[ -f "./.env" ]]; then
  ENV_FILE="./.env"
elif [[ -n "${REACTORY_SERVER:-}" && -f "${REACTORY_SERVER}/.env" ]]; then
  ENV_FILE="${REACTORY_SERVER}/.env"
elif type get_env_file_path &>/dev/null; then
  ENV_FILE="$(get_env_file_path "$REACTORY_CONFIG_ID" "$REACTORY_ENV_ID")"
fi
# No file is fine: a container image gets its settings from its environment.
if [[ -n "$ENV_FILE" && ! -f "$ENV_FILE" ]]; then
  ENV_FILE=""
fi

if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
  # Check if env file specifies runtime
  if [[ "$USE_BUN" != "true" ]]; then
    ENV_RUNTIME=$(grep -E '^REACTORY_RUNTIME=' "$ENV_FILE" 2>/dev/null | cut -d '=' -f2 | tr -d '"'\'' ')
    ENV_USE_BUN=$(grep -E '^USE_BUN=' "$ENV_FILE" 2>/dev/null | cut -d '=' -f2 | tr -d '"'\'' ')
    if [[ "$ENV_RUNTIME" == "bun" || "$ENV_USE_BUN" == "true" ]]; then
      USE_BUN=true
    fi
  fi
fi

# Runtime selection: bun vs node
if [[ "$USE_BUN" == "true" ]]; then
  # Prefer a bun that is already resolvable on PATH. ensure_bun() force-prepends
  # $HOME/.bun/bin, which can shadow a different (e.g. architecture-mismatched)
  # install and break native addons — only fall back to it when bun is absent.
  if ! has_command bun; then
    if type ensure_bun &>/dev/null; then
      ensure_bun "$BUN_VERSION" || exit 1
    else
      echo "❌ [run] Error: Bun is not installed." >&2
      exit 1
    fi
  fi
  JS_RUNTIME="bun"
  RUNTIME_ARGS=("run")
  RUNTIME_VERSION="$(bun --version 2>/dev/null || echo 'unknown')"
else
  if type check_node &>/dev/null; then
    check_node
  fi
  JS_RUNTIME="node"
  RUNTIME_ARGS=()
  RUNTIME_VERSION="$(node --version 2>/dev/null || echo 'unknown')"
fi

# Make locally installed CLIs (env-cmd) resolvable for the Node path and
# for npm/postinstall hooks launched from this script.
if [[ -d "${SERVER_ROOT}/node_modules/.bin" ]]; then
  export PATH="${SERVER_ROOT}/node_modules/.bin:${PATH}"
fi

export NODE_PATH="${APP_DIR}:${SERVER_ROOT}/node_modules:./node_modules:./app:.${NODE_PATH:+:$NODE_PATH}"

echo "🚀 [run] Starting Reactory Express Server from: ${SERVER_ROOT}"
echo "   App Entry   : ${APP_DIR}/index.js"
echo "   Runtime     : ${JS_RUNTIME} (${RUNTIME_VERSION})"
echo "   Env File    : ${ENV_FILE:-none}"

# Fail fast if the selected runtime cannot load the project's native addons —
# e.g. an x86_64 bun under Rosetta shadowing a native arm64 install. Without this
# the failure surfaces as a misleading "something went wrong installing sharp"
# error from deep inside module loading.
if type preflight_native_runtime_arch &>/dev/null; then
  preflight_native_runtime_arch "${JS_RUNTIME}" "$(command -v "${JS_RUNTIME}")" "${SERVER_ROOT}" || exit 1
fi

# exec so the JS runtime (bun/node) replaces this shell: signals reach it
# directly and no intermediate bash process lingers in the process group.
if [[ "$USE_BUN" == "true" ]]; then
  # Bun loads dotenv files natively via --env-file (non-overriding, matching
  # env-cmd --no-override). This deliberately avoids env-cmd, which is a Node
  # CLI and would otherwise require a `node` runtime on PATH — a GUI/packaged
  # Electron launch has no Node on PATH. Paths are passed as array elements so
  # spaces in the install location cannot break argument parsing.
  BUN_ARGS=()
  if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
    BUN_ARGS+=("--env-file=${ENV_FILE}")
  fi
  exec "$JS_RUNTIME" "${BUN_ARGS[@]}" "${RUNTIME_ARGS[@]}" "${APP_DIR}/index.js"
elif [[ -n "$ENV_FILE" ]]; then
  exec env-cmd --no-override -f "$ENV_FILE" "$JS_RUNTIME" "${RUNTIME_ARGS[@]}" "${APP_DIR}/index.js"
else
  # env-cmd without -f insists on ./.env, so start the runtime directly
  exec "$JS_RUNTIME" "${RUNTIME_ARGS[@]}" "${APP_DIR}/index.js"
fi

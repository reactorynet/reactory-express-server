/**
 * Whether the development utility workflows (`reactory-dev.*`) are available.
 *
 * Those workflows run git, test and build commands against the server's own
 * source tree. They are for development servers, so production servers do not
 * register them unless asked to.
 *
 * `REACTORY_DEV_WORKFLOWS`:
 * - `enabled` (also `true`, `on`, `yes`, `1`): register them.
 * - `disabled` (also `false`, `off`, `no`, `0`): do not register them.
 * - unset or blank: registered unless `NODE_ENV` is `production`.
 * - anything else: not registered, with a warning.
 *
 * When they are not available, `workflows/dev/index.ts` skips them (they are
 * not copied into the catalog either), and `ReactoryWorkflowService` answers for
 * every workflow in the `reactory-dev` namespace as if it were not registered.
 * The second part covers copies left in the catalog by earlier runs, which
 * catalog discovery registers on its own.
 *
 * Either way, every `reactory-dev.*` workflow carries a role lock
 * (`services/Workflow/workflowAccess.ts`).
 *
 * This module must not import anything with side effects: the access helper
 * imports it without loading the dev workflows.
 */

/** Environment variable that turns the dev workflows on or off. */
export const DEV_WORKFLOWS_ENV = 'REACTORY_DEV_WORKFLOWS';

/** Namespace of the development utility workflows. */
export const DEV_WORKFLOW_NAMESPACE = 'reactory-dev';

const ENABLED_VALUES: readonly string[] = Object.freeze(['enabled', 'true', 'on', 'yes', '1']);
const DISABLED_VALUES: readonly string[] = Object.freeze(['disabled', 'false', 'off', 'no', '0']);

export interface IDevWorkflowsSetting {
  enabled: boolean;
  /** `environment` when the variable decided, `default` when `NODE_ENV` did. */
  source: 'environment' | 'default';
  /** Set when the variable held a value that is not recognised. */
  warning?: string;
}

/**
 * Reads the setting. An unrecognised value means "not registered": the only
 * reason to set the variable on a production server is to turn them on, and a
 * typo must not do that by accident.
 */
export const resolveDevWorkflowsSetting = (
  env: Record<string, string | undefined> = process.env,
): IDevWorkflowsSetting => {
  const raw = env?.[DEV_WORKFLOWS_ENV];
  if (typeof raw === 'string' && raw.trim() !== '') {
    const value = raw.trim().toLowerCase();
    if (ENABLED_VALUES.includes(value)) return { enabled: true, source: 'environment' };
    if (DISABLED_VALUES.includes(value)) return { enabled: false, source: 'environment' };
    return {
      enabled: false,
      source: 'environment',
      warning: `Unrecognised ${DEV_WORKFLOWS_ENV}="${raw}"; the ${DEV_WORKFLOW_NAMESPACE} workflows are not registered. Expected "enabled" or "disabled".`,
    };
  }

  const production = String(env?.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  return { enabled: !production, source: 'default' };
};

/** Whether the `reactory-dev` workflows are available on this server. */
export const devWorkflowsEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  resolveDevWorkflowsSetting(env).enabled;

/** Whether a namespace is the dev workflows' namespace. Compared case-insensitively, like catalog folders. */
export const isDevWorkflowNameSpace = (nameSpace: unknown): boolean =>
  typeof nameSpace === 'string' && nameSpace.trim().toLowerCase() === DEV_WORKFLOW_NAMESPACE;

/**
 * The platform catalog API refuses the user namespace (plan section 3.3):
 * `saveWorkflowDefinition`, `saveWorkflowYaml` and `deleteWorkflowDefinition`
 * answer a namespace that starts with `user-` with this refusal, whoever
 * calls them, workflow administrators included. User-owned workflows change
 * only through the user workflow API. See
 * `workflow/definitions/reservedUserNamespace.ts`.
 */
import { userNamespaceRefusal } from '@reactory/server-modules/reactory-core/workflow/definitions/reservedUserNamespace';
import type { IYamlWorkflowDefinitionResult } from './types';

/** The save result for a refused namespace, or null when the namespace may be written. */
export function catalogNamespaceRefusal(nameSpace: unknown, name: unknown, version: unknown): IYamlWorkflowDefinitionResult | null {
  const refusal = userNamespaceRefusal(nameSpace);
  if (!refusal) return null;
  return {
    nameSpace: String(nameSpace ?? ''),
    name: String(name ?? ''),
    version: String(version ?? ''),
    steps: [],
    loadStatus: 'PARSE_ERROR',
    errors: [{ stage: 'VALIDATION', message: refusal.message, code: refusal.code }],
  } as IYamlWorkflowDefinitionResult;
}

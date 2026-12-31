/**
 * The user namespace belongs to the definition store (plan section 3.3).
 *
 * A user-owned workflow lives in the namespace `user-<ownerId>`, which only
 * the definition store assigns, and changes only through the user workflow
 * API (`services/Workflow/userDefinitions.ts`). Nothing else may write,
 * delete or register a definition in a namespace that starts with `user-`:
 *
 * - the platform catalog API (`saveWorkflowDefinition`, `saveWorkflowYaml`,
 *   `deleteWorkflowDefinition`) refuses such a namespace for every caller,
 *   administrators included;
 * - the runner's catalog scan skips such a folder with a warning, so a file
 *   already there never registers;
 * - the runner refuses to register an entry in such a namespace that did not
 *   come from the store, whatever registers it;
 * - the definition loader never counts such a folder as a reserved platform
 *   namespace.
 *
 * The comparison ignores case: catalog folders live on file systems that may
 * not, and the store compares reserved namespaces without case.
 */
import { USER_WORKFLOW_NAMESPACE_PREFIX } from './userWorkflowEntry';

export const USER_NAMESPACE_RESERVED_CODE = 'USER_NAMESPACE_RESERVED';

/** Whether a namespace is a user namespace (`user-...`, any case). */
export function isUserWorkflowNamespace(nameSpace: unknown): boolean {
  return typeof nameSpace === 'string' && nameSpace.trim().toLowerCase().startsWith(USER_WORKFLOW_NAMESPACE_PREFIX);
}

/** The message every refusal ends with. */
export function userNamespaceReservedMessage(nameSpace: unknown): string {
  return `The namespace '${String(nameSpace)}' is reserved for user-owned workflows, which change only through the user workflow API`;
}

/** The refusal for a namespace outside the store, or null when it is not a user namespace. */
export function userNamespaceRefusal(nameSpace: unknown): { code: string; message: string } | null {
  return isUserWorkflowNamespace(nameSpace)
    ? { code: USER_NAMESPACE_RESERVED_CODE, message: userNamespaceReservedMessage(nameSpace) }
    : null;
}

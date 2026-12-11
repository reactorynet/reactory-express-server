/**
 * What the in-process `startWorkflow` bus event may start.
 *
 * The runner publishes that event itself, to start its auto-start workflows.
 * A bus start has no caller and no identity, so it may only start a workflow
 * the platform owns: one declared by a module or found in the catalog. It
 * never starts a user-owned definition, nor a workflow that is not
 * registered, nor one that is hidden (the dev workflows while they are off).
 */
import {
  findStartTarget,
  isHiddenWorkflow,
  workflowOriginOf,
  type IRegisteredWorkflowEntry,
} from '@reactory/server-modules/reactory-core/services/Workflow/workflowAccess';

/** Namespace prefix the server gives user-owned workflows (`user-<ownerId>`). */
export const USER_WORKFLOW_NAMESPACE_PREFIX = 'user-';

const present = (value: unknown): boolean =>
  value !== undefined && value !== null && String(value).trim().length > 0;

/**
 * True when the registry entry is platform-owned: it names no owner, does not
 * say it comes from a user, and is not in a user namespace.
 */
export function isPlatformOwnedWorkflow(workflow: IRegisteredWorkflowEntry | null | undefined): boolean {
  if (!workflow) return false;
  const entry = workflow as any;
  if (present(entry.ownerId) || present(entry.access?.ownerId)) return false;
  if (entry.origin === 'user') return false;
  if (typeof entry.nameSpace === 'string' && entry.nameSpace.startsWith(USER_WORKFLOW_NAMESPACE_PREFIX)) return false;
  return workflowOriginOf(workflow) !== 'user';
}

/**
 * The registry entry a bus start of `workflowId` would start, when the bus may
 * start it; otherwise undefined.
 */
export function busStartTarget<T extends IRegisteredWorkflowEntry>(workflows: T[], workflowId: string): T | undefined {
  if (typeof workflowId !== 'string' || workflowId.length === 0) return undefined;
  const target = findStartTarget(workflows, workflowId);
  if (!target || isHiddenWorkflow(target) || !isPlatformOwnedWorkflow(target)) return undefined;
  return target;
}

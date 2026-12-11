/**
 * Which workflow runs a list may return.
 *
 * Every list made for a caller is limited to the caller's client (the engine
 * `tenantId`). A caller who is not a workflow administrator or operator of that
 * client is further limited to the runs they started (`initiator`).
 *
 * The engine can filter by tenant in every provider. It cannot yet filter by
 * initiator, so:
 * - MongoDB: the interim filter on the stamped identity (`mongoInitiatorQuery.ts`);
 * - any other provider: the list is empty for such a caller (fail closed) and a
 *   warning is logged once.
 */
import logger from '../../../../logging';
import type { IPersistenceProvider, WorkflowInstance, WorkflowInstanceQuery } from '@reactorynet/workflow-es';
import { queryMongoInstancesByInitiator, supportsInitiatorFilter, type IInstanceInitiator } from './mongoInitiatorQuery';

export type { IInstanceInitiator } from './mongoInitiatorQuery';

export interface IInstanceListScope {
  /** The caller's client key: the engine tenant to list. */
  tenantId: string;
  /** Set when the caller may see only the runs they started. */
  initiator?: IInstanceInitiator | null;
}

let warnedUnsupported = false;

/** The query limited to the scope's tenant. */
export function withScopeTenant(query: WorkflowInstanceQuery, scope: IInstanceListScope): WorkflowInstanceQuery {
  return { ...query, tenantId: scope.tenantId };
}

/** Whether a list in this scope is limited to the caller's own runs. */
export function isInitiatorScoped(scope: IInstanceListScope | null | undefined): boolean {
  return !!scope?.initiator;
}

/**
 * `persistence.queryWorkflowInstances(query)` limited to `scope`. Without a
 * scope the query runs as given (internal callers: archive, retention).
 */
export async function queryInstancesInScope(
  persistence: IPersistenceProvider,
  query: WorkflowInstanceQuery,
  scope?: IInstanceListScope | null,
): Promise<{ instances: WorkflowInstance[]; total: number }> {
  if (!scope) return persistence.queryWorkflowInstances(query);

  const scoped = withScopeTenant(query, scope);
  if (!scope.initiator) return persistence.queryWorkflowInstances(scoped);

  if (supportsInitiatorFilter(persistence)) {
    return queryMongoInstancesByInitiator(persistence, scoped, scope.initiator);
  }

  if (!warnedUnsupported) {
    warnedUnsupported = true;
    logger.warn(
      'Workflow run lists for callers who may see only their own runs are empty: ' +
      'the persistence provider cannot filter runs by initiator (only the MongoDB provider can, for now)',
    );
  }
  return { instances: [], total: 0 };
}

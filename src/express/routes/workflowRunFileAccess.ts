/**
 * Who may have the files of a workflow run over `/cdn`: its logs (live and
 * archived) and its browser-automation artifacts.
 *
 * The decision is the workflow service's run rule
 * (`ReactoryWorkflowService.getWorkflowInstanceLogAccess`, built on
 * `services/Workflow/runAccess.ts`): the user who started the run, and workflow
 * administrators and operators of its client. A run that is no longer in the
 * live collection can no longer be attributed to its initiator, so only
 * administrators and operators get its files.
 *
 * Shared by `serveArchivedWorkflowLog` and `serveWorkflowFiles`.
 */

import logger from '@reactory/server-core/logging';

/** The service that answers whether the caller may see a run. */
export const WORKFLOW_SERVICE_ID = 'core.ReactoryWorkflowService@1.0.0';

/**
 * True when the request carries a REAL identity.
 *
 * ReactoryAnonStrategy always succeeds with `{ id: -1, anon: true }`, so the
 * presence of `req.user` is not evidence of authentication. Both markers are
 * checked, plus the absence of an id entirely.
 */
export function isAuthenticatedUser(user: any): boolean {
  if (!user || typeof user !== 'object') return false;
  if (user.anon === true) return false;

  const id = user.id;
  if (id === undefined || id === null || id === '') return false;
  if (id === -1 || id === '-1') return false;

  return true;
}

export interface IRunFileAccess {
  permitted: boolean;
  /** The run's definition id, when its record is in the live collection. */
  definitionId: string | null;
}

const NOT_PERMITTED: IRunFileAccess = Object.freeze({ permitted: false, definitionId: null }) as IRunFileAccess;

/**
 * Whether the caller of `req` may have the files of run `instanceId`, asked of
 * the workflow service in the request's own context.
 *
 * A request without a real user is refused. The context is the one the request
 * middleware built, which carries the client the tenant check resolved; the
 * user passport resolved for this request is put on it before the service is
 * asked. Any failure is a refusal.
 */
export async function runFileAccess(req: any, instanceId: string): Promise<IRunFileAccess> {
  if (!isAuthenticatedUser(req?.user) || !instanceId) return NOT_PERMITTED;
  const context = req?.context;
  if (!context || typeof context.getService !== 'function') return NOT_PERMITTED;
  context.user = req.user;
  if (!context.partner && req.partner) context.partner = req.partner;
  try {
    const service: any = await context.getService(WORKFLOW_SERVICE_ID);
    if (!service || typeof service.getWorkflowInstanceLogAccess !== 'function') return NOT_PERMITTED;
    const access = await service.getWorkflowInstanceLogAccess(instanceId);
    return {
      permitted: access?.permitted === true,
      definitionId: typeof access?.definitionId === 'string' && access.definitionId ? access.definitionId : null,
    };
  } catch (error) {
    logger.warn('Could not decide access to a workflow run file; refusing it', {
      instanceId,
      error: (error as Error)?.message,
    });
    return NOT_PERMITTED;
  }
}

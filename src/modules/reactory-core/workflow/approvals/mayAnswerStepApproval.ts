/**
 * Who may answer a step approval request (WP-37). The one decision: every
 * answering path, and the check of an approver's standing just before an
 * approved step runs, go through `mayAnswerStepApproval`.
 *
 * A principal may answer when it is signed in, acts from the run's client
 * (its current client is the request's), has an enabled membership there,
 * and either:
 *
 * - is the workflow's owner; or
 * - holds ADMIN or WORKFLOW_ADMIN at client level in that client.
 *
 * Nobody else: not the starter (unless they are such an administrator, which
 * the answer then records as `samePerson`), not someone the workflow is
 * shared with, not an administrator of another client, and not a platform
 * role (SYSADMIN, SYSTEM) that does not also hold one of those roles in the
 * client. The last is the same rule as promotion to the trusted tier and the
 * same open question: who may act across clients on a server with several.
 *
 * The principal is the workflow access principal (`access/principal.ts`),
 * which holds only the enabled memberships of its current client.
 */
import { holdsAnyClientRole, isCurrentClient, WORKFLOW_ADMIN_ROLES } from '../access/policy';
import type { IWorkflowPrincipal } from '../access/types';
import type { IStepApprovalRequest, StepApprovalGrant } from './types';

export type StepApprovalAnswerRight =
  | { allowed: true; grant: StepApprovalGrant; samePerson: boolean }
  | { allowed: false };

const idText = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim().toLowerCase());

export function mayAnswerStepApproval(
  request: Pick<IStepApprovalRequest, 'clientKey' | 'ownerId' | 'starter'>,
  principal: IWorkflowPrincipal | null | undefined,
): StepApprovalAnswerRight {
  if (!principal) return { allowed: false };
  const userId = idText(principal.userId);
  if (!userId) return { allowed: false };
  if (!request.clientKey || !isCurrentClient(principal, request.clientKey)) return { allowed: false };
  if (!Array.isArray(principal.memberships) || principal.memberships.length === 0) return { allowed: false };
  const samePerson = userId === idText(request.starter?.id);
  if (userId === idText(request.ownerId)) return { allowed: true, grant: 'owner', samePerson };
  if (holdsAnyClientRole(principal, WORKFLOW_ADMIN_ROLES)) return { allowed: true, grant: 'client_admin', samePerson };
  return { allowed: false };
}

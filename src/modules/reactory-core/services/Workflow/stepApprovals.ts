/**
 * The step approval doors of the workflow service (WP-37): the open requests
 * the caller may answer, one request with what the approver is shown, and
 * the answer. GraphQL reaches them through `ReactoryWorkflowService`.
 *
 * - Every door refuses while user-owned workflows are off for the caller's
 *   client (`workflow.definitions.enabled`), like every other door of the
 *   feature. A request can only be answered from the run's client, and that
 *   client's switch is the caller's.
 * - Who may answer is `mayAnswerStepApproval`, the one decision; the service
 *   applies it for every door. A caller who may not answer a request is told
 *   it does not exist, the same as for a request that does not exist.
 * - What a request shows: the workflow and version, who started the run, the
 *   step id and type, the step's resolved configuration with every secret by
 *   name only, the version's privileged steps, and the request's own state.
 *   Not the run id, and nothing else of the run.
 */
import type Reactory from '@reactorynet/reactory-core';
import { BadRequestError } from '@reactory/server-core/exceptions';
import { assertUserWorkflowsEnabled } from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowsSwitch';
import { getStepApprovals } from '@reactory/server-modules/reactory-core/workflow/approvals/runtime';
import { StepApprovalNotFoundError } from '@reactory/server-modules/reactory-core/workflow/approvals/StepApprovalService';
import type {
  IStepApprovalRequest,
  StepApprovalDecision,
} from '@reactory/server-modules/reactory-core/workflow/approvals/types';
import type { IWorkflowPrincipal } from '@reactory/server-modules/reactory-core/workflow/access/types';

/** A request as the GraphQL type `WorkflowStepApproval` presents it. */
export interface IStepApprovalView {
  id: string;
  status: string;
  nameSpace: string;
  name: string;
  version: string;
  contentHash: string;
  startedBy: { id: string; email: string | null; name: string | null };
  step: { id: string; type: string };
  configuration: unknown;
  configurationTruncated: boolean;
  fingerprint: string;
  privilegedSteps: Array<{ id: string; type: string }>;
  requestedAt: Date;
  expiresAt: Date;
  callerStartedRun: boolean;
  answeredAt: Date | null;
  answeredById: string | null;
  decision: 'APPROVE_ONCE' | 'APPROVE_FOR_RUN' | 'REJECT' | null;
  scope: 'ONCE' | 'RUN' | null;
  reason: string | null;
}

const DECISIONS: Readonly<Record<string, StepApprovalDecision>> = Object.freeze({
  APPROVE_ONCE: 'approve_once',
  APPROVE_FOR_RUN: 'approve_for_run',
  REJECT: 'reject',
});

export function presentStepApproval(request: IStepApprovalRequest, principal: IWorkflowPrincipal | null): IStepApprovalView {
  const answer = request.answer;
  let decision: IStepApprovalView['decision'] = null;
  if (answer?.decision === 'reject') decision = 'REJECT';
  else if (answer?.decision === 'approve') decision = answer.scope === 'run' ? 'APPROVE_FOR_RUN' : 'APPROVE_ONCE';
  return {
    id: request.id,
    status: request.status.toUpperCase(),
    nameSpace: request.workflow.nameSpace,
    name: request.workflow.name,
    version: request.workflow.version,
    contentHash: request.workflow.contentHash,
    startedBy: { id: request.starter.id, email: request.starter.email, name: request.starter.name },
    step: { id: request.step.id, type: request.step.type },
    configuration: request.view.configuration,
    configurationTruncated: request.view.truncated,
    fingerprint: request.fingerprint,
    privilegedSteps: request.privilegedSteps.map((step) => ({ id: step.id, type: step.type })),
    requestedAt: request.requestedAt,
    expiresAt: request.expiresAt,
    callerStartedRun: !!principal?.userId && String(principal.userId).toLowerCase() === request.starter.id.toLowerCase(),
    answeredAt: answer?.at ?? null,
    answeredById: answer?.by ?? null,
    decision,
    scope: answer?.scope === 'run' ? 'RUN' : answer?.scope === 'once' ? 'ONCE' : null,
    reason: answer?.reason ?? null,
  };
}

const service = () => getStepApprovals();

/** The open requests the caller may answer. */
export async function listStepApprovals(
  context: Reactory.Server.IReactoryContext,
  principal: IWorkflowPrincipal,
): Promise<IStepApprovalView[]> {
  await assertUserWorkflowsEnabled(context as any);
  const approvals = service();
  if (!approvals) return [];
  return (await approvals.listFor(principal)).map((request) => presentStepApproval(request, principal));
}

/** One request the caller may answer, or null (also for one that does not exist). */
export async function getStepApproval(
  context: Reactory.Server.IReactoryContext,
  principal: IWorkflowPrincipal,
  requestId: string,
): Promise<IStepApprovalView | null> {
  await assertUserWorkflowsEnabled(context as any);
  const approvals = service();
  if (!approvals) return null;
  const request = await approvals.getFor(requestId, principal);
  return request ? presentStepApproval(request, principal) : null;
}

/** Answer a request. Throws `StepApprovalNotFoundError` for a request the caller may not answer. */
export async function answerStepApproval(
  context: Reactory.Server.IReactoryContext,
  principal: IWorkflowPrincipal,
  requestId: string,
  decisionInput: string,
  reason?: string | null,
): Promise<{ request: IStepApprovalView }> {
  await assertUserWorkflowsEnabled(context as any);
  const approvals = service();
  if (!approvals) throw new StepApprovalNotFoundError();
  const decision = DECISIONS[String(decisionInput || '').toUpperCase()];
  if (!decision) throw new BadRequestError(`Unknown answer "${String(decisionInput)}"`);
  const answered = await approvals.answer({
    requestId,
    principal,
    callerEmail: (context as any)?.user?.email ?? null,
    decision,
    reason,
  });
  return { request: presentStepApproval(answered, principal) };
}

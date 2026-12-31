/**
 * What happens to one execution of a privileged step of a promoted
 * user-owned version in a shared run (WP-37, decision D12), once
 * `decideStepTrust` has answered `approval`.
 *
 * The answer comes only from the server's approval record for this execution
 * (`workflow/approvals/`), never from the wake event or from instance data:
 *
 * - no request yet: one is made, and the step waits (`wait`);
 * - pending: the step waits again; a pending request whose time ran out is
 *   expired here as well as by the sweep (one atomic change decides);
 * - rejected, expired or closed: the run ends (`end`) with the reason;
 * - approved: the step is resolved again and its fingerprint compared with
 *   the approved one; the approver's standing is checked again (exists, not
 *   deleted, enabled in the run's client, still allowed to approve) and the
 *   version's promotion must still hold. Then, and only then, a context is
 *   built from the approver's identity in the run's client (`run`), and
 *   registered as lent (`context/lentContexts.ts`): the approver's keychain
 *   refuses it. If the
 *   fingerprint differs or the standing fails, the approval is superseded and
 *   a new request is made.
 * - an approval "for the rest of this run" in force on the same run covers
 *   the version's listed privileged steps the same way, without a
 *   fingerprint of its own, its approver's standing checked at each one. It
 *   also covers an execution whose own request is still open: that request
 *   is superseded, naming the run's approval.
 *
 * A run may have only as many open requests as its client allows
 * (`workflow.approvals.limits`). An execution over the limit makes no
 * request, task or notification: it waits (`queue`) until one of the run's
 * requests changes state, and is looked at again then.
 *
 * One execution is one engine execution pointer: a loop iteration is its own
 * pointer, and so its own request; a retry or a resume of the same pointer is
 * the same execution.
 */
import type { IStepApprovalRequest, IStepRef } from '../../approvals/types';
import { STEP_APPROVAL_EVENT, STEP_APPROVAL_QUEUE_EVENT } from '../../approvals/types';
import { getStepApprovals } from '../../approvals/runtime';
import { previewStepForApproval, type IStepApprovalPreview } from '../../approvals/StepApprovalPreview';
import { findStepTrustViolations } from '../validators/StepTrustValidator';
import type { IStepTrustLookup } from '../types/StepTrust';
import { lendContext } from '@reactory/server-core/context/lentContexts';
import { createWorkflowContext } from './YamlFlowRuntime';
import type { IDefinitionOwner } from './RunAuthority';

const ENGINE_DEFAULT_TENANT = 'default';

export type StepApprovalGateResult =
  | { kind: 'wait'; request: IStepApprovalRequest }
  /** The run has as many open requests as its client allows: wait for room, with no request made. */
  | { kind: 'queue'; limit: number }
  | { kind: 'end'; reason: string }
  | { kind: 'run'; request: IStepApprovalRequest; approverContext: any };

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Why a request that ended ends the run, worded to follow "Step "x" (type) was refused: ". */
export function endReasonOf(request: IStepApprovalRequest): string {
  switch (request.status) {
    case 'rejected':
      return `the request to approve it was rejected by ${request.answer?.byEmail || request.answer?.by || 'an approver'}: `
        + `${request.answer?.reason || 'no reason given'}`;
    case 'expired':
      return `nobody approved it before its approval request expired at ${request.expiresAt.toISOString()}`;
    case 'closed':
      return `its approval request was closed: ${request.closed?.reason || 'it can no longer be answered'}`;
    default:
      return `its approval request is ${request.status}`;
  }
}

/** The privileged steps of a bound definition, by id and type. */
export function privilegedStepsOf(steps: ReadonlyArray<unknown>, registry: IStepTrustLookup & { hasStep?(type: string): boolean }): IStepRef[] {
  const seen = new Set<string>();
  return findStepTrustViolations({ steps: steps as unknown[] }, 'restricted', registry)
    .filter((violation) => violation.reason === 'privileged')
    .map((violation) => ({ id: violation.stepId, type: violation.stepType }))
    .filter((step) => {
      const key = `${step.id}\u0000${step.type}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

const covers = (request: IStepApprovalRequest, step: IStepRef): boolean =>
  request.privilegedSteps.some((listed) => listed.id === step.id && listed.type === step.type);

export async function gateStepApproval(args: {
  /** The engine instance (`StepExecutionContext.workflow`). */
  instance: any;
  /** The engine execution pointer. */
  pointer: any;
  def: any;
  data: { __identity?: { userId?: unknown; partnerKey?: unknown } | null; inputs?: any; variables?: any; stepResults?: any };
  owner: IDefinitionOwner | null | undefined;
  tier: string | undefined;
  registry: IStepTrustLookup & { hasStep?(type: string): boolean };
}): Promise<StepApprovalGateResult> {
  const service = getStepApprovals();
  if (!service) {
    return { kind: 'end', reason: 'it needs an approval in a run by someone other than the workflow\'s owner, and approvals are not available on this server' };
  }
  const bound = args.owner?.definition;
  const ownerId = text(args.owner?.ownerId);
  if (!bound || !ownerId || !text(bound.contentHash)) {
    return { kind: 'end', reason: 'it needs an approval, and the workflow version it belongs to cannot be identified' };
  }
  const instanceId = text(args.instance?.id);
  const executionId = text(args.pointer?.id);
  if (!instanceId || !executionId) {
    return { kind: 'end', reason: 'it needs an approval, and this execution of it cannot be identified' };
  }
  const identity = args.data?.__identity || {};
  const starterId = text(identity.userId);
  const tenant = text(args.instance?.tenantId);
  const clientKey = text(identity.partnerKey) || (tenant && tenant !== ENGINE_DEFAULT_TENANT ? tenant : null);
  if (!starterId || !clientKey) {
    return { kind: 'end', reason: 'it needs an approval, and the run names no starter or no client to ask in' };
  }

  const step: IStepRef = { id: String(args.def?.id ?? ''), type: String(args.def?.type ?? '') };
  let preview: IStepApprovalPreview | null = null;
  const previewNow = (): IStepApprovalPreview => {
    if (!preview) preview = previewStepForApproval({ def: args.def, data: args.data, contentHash: bound.contentHash, trustTier: args.tier });
    return preview;
  };

  /** Use an approval for this execution, or answer null when it no longer holds (superseded; ask again). */
  const useApproval = async (request: IStepApprovalRequest, exact: boolean): Promise<StepApprovalGateResult | null> => {
    if (exact && previewNow().fingerprint !== request.fingerprint) {
      await service.supersede(request, 'What the step would run changed while the request waited; a new request was made.');
      return null;
    }
    const standing = await service.approverStanding(request);
    if ('reason' in standing) {
      await service.supersede(request, `${standing.reason}; a new request was made.`);
      return null;
    }
    if (!(await service.promotionHoldsQuietly(request.workflow))) {
      const label = `${request.workflow.nameSpace}.${request.workflow.name}@${request.workflow.version}`;
      await service.close(request, `The promotion of ${label} was withdrawn, so the step cannot run.`);
      return { kind: 'end', reason: `it was approved, but the promotion of ${label} was withdrawn` };
    }
    let approverContext: any;
    try {
      approverContext = await createWorkflowContext({ userId: standing.approverId, partnerKey: request.clientKey }, { fresh: true });
      // Lent to this one execution: services that act on the approver's own
      // data (their keychain) refuse it and anything derived from it.
      if (approverContext && typeof approverContext === 'object') {
        lendContext(approverContext, {
          approverId: String(standing.approverId),
          clientId: approverContext.partner?._id ? String(approverContext.partner._id) : null,
          clientKey: request.clientKey,
          requestId: request.id,
          instanceId,
          executionId,
          stepId: step.id,
          stepType: step.type,
        });
      }
    } catch (error) {
      await service.supersede(request, 'The approver\'s identity could not be resolved; a new request was made.');
      return null;
    }
    if (!approverContext?.user) {
      await service.supersede(request, 'The approver\'s identity could not be resolved; a new request was made.');
      return null;
    }
    await service.recordExecution(request, step, executionId);
    return { kind: 'run', request, approverContext };
  };

  /** The approval for the rest of this run that covers this step, if one is in force. */
  const coveringRunApproval = async (excludeId?: string): Promise<IStepApprovalRequest | null> => {
    const forRun = await service.store.runScopeApproval(instanceId);
    return forRun && forRun.id !== excludeId && forRun.clientKey === clientKey && covers(forRun, step) ? forRun : null;
  };
  /** Run this execution under the run's approval, superseding its own open request. Null when the approval no longer holds. */
  const underRunApproval = async (forRun: IStepApprovalRequest, open: IStepApprovalRequest | null): Promise<StepApprovalGateResult | null> => {
    const used = await useApproval(forRun, false);
    if (used && open) {
      if (used.kind === 'run') await service.supersede(open, `Covered by approval ${forRun.id} for the rest of the run.`);
      else if (used.kind === 'end') await service.close(open, used.reason);
    }
    return used;
  };

  let latest = await service.store.latestForExecution(instanceId, executionId);
  if (latest && latest.status === 'pending') {
    const forRun = await coveringRunApproval(latest.id);
    if (forRun) {
      const used = await underRunApproval(forRun, latest);
      if (used) return used;
    }
  }
  if (latest && latest.status === 'pending' && latest.expiresAt.getTime() <= service.now().getTime()) {
    // Overdue: expire it here as the sweep would. Another server may have
    // answered, or expired it, first; one conditional write decided which.
    // Act on whatever state won, exactly as on any other wake.
    await service.expire(latest);
    latest = (await service.store.getById(latest.id)) ?? latest;
  }
  if (latest) {
    switch (latest.status) {
      case 'pending':
        return { kind: 'wait', request: latest };
      case 'rejected':
      case 'expired':
      case 'closed':
        return { kind: 'end', reason: endReasonOf(latest) };
      case 'approved': {
        const used = await useApproval(latest, true);
        if (used) return used;
        break;
      }
      default:
        break;
    }
  }

  const forRun = await coveringRunApproval(latest?.id);
  if (forRun) {
    const used = await useApproval(forRun, false);
    if (used) return used;
  }

  const limit = await service.openRequestLimit(clientKey);
  if ((await service.store.listPendingForInstance(instanceId, limit)).length >= limit) return { kind: 'queue', limit };

  const view = previewNow();
  const request = await service.request({
    instanceId,
    executionId,
    tenantId: tenant,
    clientKey,
    workflow: { nameSpace: bound.nameSpace, name: bound.name, version: bound.version, contentHash: bound.contentHash },
    ownerId,
    starterId,
    step,
    fingerprint: view.fingerprint,
    view: { configuration: view.configuration, truncated: view.truncated },
    privilegedSteps: privilegedStepsOf(bound.steps, args.registry),
  });
  // An approval for the rest of the run written while this request was made
  // did not see it among the run's open requests: look once more.
  const lateForRun = await coveringRunApproval(request.id);
  if (lateForRun) {
    const used = await underRunApproval(lateForRun, request);
    if (used) return used;
  }
  return { kind: 'wait', request };
}

/** The event names a waiting step subscribes to. */
export { STEP_APPROVAL_EVENT, STEP_APPROVAL_QUEUE_EVENT };

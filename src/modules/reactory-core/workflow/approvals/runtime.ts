/**
 * The step approval service this process uses. The WorkflowRunner configures
 * it at start (`WorkflowRunner.ts`), the step body reads it at run time, and
 * the workflow service and the task resolver read it for their doors. Tests
 * configure their own.
 *
 * With none configured, a step that needs an approval does not run: its run
 * ends with a reason, and nothing can be answered.
 */
import type { StepApprovalService } from './StepApprovalService';

let current: StepApprovalService | null = null;

export function configureStepApprovals(service: StepApprovalService | null): void {
  current = service;
}

export function getStepApprovals(): StepApprovalService | null {
  return current;
}

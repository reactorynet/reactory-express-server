import mongoose from 'mongoose';

const { Mixed } = mongoose.Schema.Types;

/**
 * A request to approve one privileged step in a shared run of a promoted
 * workflow (WP-37, decision D12), in `reactory_workflow_step_approvals`.
 *
 * The server makes every field. `workflow/approvals/MongoStepApprovalStore.ts`
 * is the only writer, and it changes `status` only with a conditional update
 * on the current status, so an answer and an expiry cannot both win.
 * See `workflow/approvals/types.ts` for the meaning of each field.
 */
export interface IWorkflowStepApprovalDocument extends mongoose.Document {
  clientKey: string;
  clientId?: string | null;
  tenantId?: string | null;
  instanceId: string;
  executionId: string;
  workflow: { nameSpace: string; name: string; version: string; contentHash: string };
  ownerId: string;
  starter: { id: string; email?: string | null; name?: string | null };
  step: { id: string; type: string };
  requestedAt: Date;
  expiresAt: Date;
  fingerprint: string;
  view: { configuration?: unknown; truncated: boolean };
  privilegedSteps: Array<{ id: string; type: string }>;
  status: string;
  answer?: {
    by: string;
    byEmail?: string | null;
    at: Date;
    decision: string;
    scope?: string | null;
    reason?: string | null;
    samePerson: boolean;
    grant: string;
  } | null;
  closed?: { reason: string; at: Date } | null;
  taskId?: string | null;
  wake: { pending: boolean; requestedAt?: Date | null };
  uses: number;
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const StepRefSchema = new mongoose.Schema({ id: { type: String, required: true }, type: { type: String, required: true } }, { _id: false });

const WorkflowStepApprovalSchema = new mongoose.Schema<IWorkflowStepApprovalDocument>(
  {
    clientKey: { type: String, required: true },
    clientId: { type: String, default: null },
    tenantId: { type: String, default: null },
    instanceId: { type: String, required: true },
    executionId: { type: String, required: true },
    workflow: {
      nameSpace: { type: String, required: true },
      name: { type: String, required: true },
      version: { type: String, required: true },
      contentHash: { type: String, required: true },
    },
    ownerId: { type: String, required: true },
    starter: {
      id: { type: String, required: true },
      email: { type: String, default: null },
      name: { type: String, default: null },
    },
    step: { type: StepRefSchema, required: true },
    requestedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    fingerprint: { type: String, required: true },
    view: {
      configuration: { type: Mixed, default: null },
      truncated: { type: Boolean, default: false },
    },
    privilegedSteps: { type: [StepRefSchema], default: [] },
    status: {
      type: String,
      required: true,
      enum: ['pending', 'approved', 'rejected', 'expired', 'superseded', 'closed'],
      default: 'pending',
    },
    answer: {
      type: new mongoose.Schema(
        {
          by: { type: String, required: true },
          byEmail: { type: String, default: null },
          at: { type: Date, required: true },
          decision: { type: String, required: true, enum: ['approve', 'reject'] },
          scope: { type: String, default: null, enum: ['once', 'run', null] },
          reason: { type: String, default: null },
          samePerson: { type: Boolean, default: false },
          grant: { type: String, required: true, enum: ['owner', 'client_admin'] },
        },
        { _id: false },
      ),
      default: null,
    },
    closed: {
      type: new mongoose.Schema({ reason: { type: String, required: true }, at: { type: Date, required: true } }, { _id: false }),
      default: null,
    },
    taskId: { type: String, default: null },
    wake: {
      pending: { type: Boolean, default: false },
      requestedAt: { type: Date, default: null },
    },
    uses: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);

// One execution's requests, newest first.
WorkflowStepApprovalSchema.index({ instanceId: 1, executionId: 1, requestedAt: -1 });
// Approvals for the rest of a run, and a run's open requests.
WorkflowStepApprovalSchema.index({ instanceId: 1, status: 1, 'answer.scope': 1 });
// Open requests of a client, and the expiry sweep.
WorkflowStepApprovalSchema.index({ status: 1, clientKey: 1, requestedAt: -1 });
WorkflowStepApprovalSchema.index({ status: 1, expiresAt: 1 });
WorkflowStepApprovalSchema.index({ 'wake.pending': 1, 'wake.requestedAt': 1 });
WorkflowStepApprovalSchema.index({ taskId: 1 }, { sparse: true });

const WorkflowStepApprovalModel =
  (mongoose.models.WorkflowStepApproval as mongoose.Model<IWorkflowStepApprovalDocument>) ||
  mongoose.model<IWorkflowStepApprovalDocument>('WorkflowStepApproval', WorkflowStepApprovalSchema, 'reactory_workflow_step_approvals');

export default WorkflowStepApprovalModel;

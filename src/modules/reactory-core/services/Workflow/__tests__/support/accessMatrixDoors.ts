/**
 * How the access matrix opens each door (WP-62), and how it tells allow from
 * deny: by what the call did, never by what it says. A list allows when the
 * resource is in it; a read when it returns the resource; a start when the
 * runner was asked to start it; a change when the stored record changed; a
 * catalog write when the file appeared or went.
 *
 * Two drivers share these doors:
 *
 * - the service driver (`accessMatrix.test.ts`, runs in CI): the role gate
 *   is read from the resolver's source (`@roles` above each operation) and
 *   checked with the caller's `hasRole`, as the decorator does, then the
 *   service method the resolver calls is driven;
 * - the resolver driver (`resolvers/Workflow/__tests__/WorkflowResolver.accessMatrix.test.ts`,
 *   runs where the telemetry module is present): the resolver method itself.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { IAccessMatrixWorld, PrincipalName } from './accessMatrixWorld';
import type { MatrixResource } from './accessMatrixTable';
import { InvokeWorkflowStep } from '../../../../workflow/YamlFlow/steps/core/InvokeWorkflowStep';

/** What a door needs to know about a resource. */
export interface IResourceRef {
  nameSpace: string;
  name: string;
  version: string;
  /** `nameSpace.name@version`. */
  workflowId: string;
  runId: string;
  runDefinitionId: string;
  scheduleId: string;
}

export function resourceRef(world: IAccessMatrixWorld, resource: MatrixResource): IResourceRef {
  const ns = world.ids.ownerNamespace;
  const workflow = (nameSpace: string, name: string) => ({ nameSpace, name, version: '1.0.0', workflowId: `${nameSpace}.${name}@1.0.0` });
  const byResource: Record<string, ReturnType<typeof workflow>> = {
    openWorkflow: workflow('core', 'Open'),
    lockedWorkflow: workflow('core', 'Locked'),
    privateWorkflow: workflow(ns, 'Private'),
    sharedWorkflow: workflow(ns, 'Shared'),
    unitWorkflow: workflow(ns, 'SharedUnit'),
  };
  const runs: Record<string, { runId: string; runDefinitionId: string }> = {
    openRun: { runId: 'run-open', runDefinitionId: 'core.Open@1.0.0' },
    lockedRun: { runId: 'run-locked', runDefinitionId: 'core.Locked@1.0.0' },
    privateRun: { runId: 'run-private', runDefinitionId: `${ns}.Private@1.0.0` },
    sharedRun: { runId: 'run-shared', runDefinitionId: `${ns}.Shared@1.0.0` },
  };
  return {
    ...(byResource[resource] ?? workflow('none', 'None')),
    ...(runs[resource] ?? { runId: 'none', runDefinitionId: 'none.None@1.0.0' }),
    scheduleId: world.ids.personalScheduleId,
  };
}

/** Whether `value` holds a workflow `nameSpace.name`, as an object or an id. */
export function holdsWorkflow(value: unknown, ref: IResourceRef): boolean {
  const seen = new Set<unknown>();
  const visit = (node: unknown): boolean => {
    if (node === null || node === undefined) return false;
    if (typeof node === 'string') return node === ref.workflowId || node === `${ref.nameSpace}.${ref.name}`;
    if (typeof node !== 'object' || seen.has(node)) return false;
    seen.add(node);
    const record = node as Record<string, unknown>;
    if (record.nameSpace === ref.nameSpace && record.name === ref.name) return true;
    return Object.values(record).some(visit);
  };
  return visit(value);
}

/** Whether `value` holds the run or schedule with this id. */
export function holdsId(value: unknown, id: string): boolean {
  const seen = new Set<unknown>();
  const visit = (node: unknown): boolean => {
    if (node === null || node === undefined) return false;
    if (typeof node !== 'object' || seen.has(node)) return false;
    seen.add(node);
    const record = node as Record<string, unknown>;
    if (record.id === id || record._id === id || record.instanceId === id) return true;
    return Object.values(record).some(visit);
  };
  return visit(value);
}

const settles = async (call: () => Promise<unknown>): Promise<{ ok: boolean; value?: any }> => {
  try {
    return { ok: true, value: await call() };
  } catch {
    return { ok: false };
  }
};

const MATRIX_YAML = (title: string) => `nameSpace: anything
name: anything
version: 1.0.0
steps:
  - id: greet
    type: log
    config:
      message: "${title}"
`;

/** A scratch REACTORY_DATA for the catalog doors, removed afterwards. */
export function withScratchCatalog<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'access-matrix-'));
  const before = process.env.REACTORY_DATA;
  process.env.REACTORY_DATA = root;
  return run(root).finally(() => {
    if (before === undefined) delete process.env.REACTORY_DATA;
    else process.env.REACTORY_DATA = before;
    (fs as any).rmSync(root, { recursive: true, force: true });
  });
}

const catalogFile = (root: string, ref: IResourceRef) => path.join(root, 'workflows', 'catalog', ref.nameSpace, ref.name, ref.version, `${ref.name}.yaml`);

/**
 * Calls one operation and tells whether it allowed the principal. `call`
 * invokes the operation with the given arguments; the service driver maps it
 * to a service method, the resolver driver to a resolver method. Returns
 * whether the world was changed (and must be rebuilt) too.
 */
export type OperationCall = (operation: string, args: Record<string, any>) => Promise<any>;

export interface IDoorOutcome {
  allowed: boolean;
  changed: boolean;
}

let counter = 0;

/** Opens a GraphQL door. */
export async function openGraphQLDoor(
  world: IAccessMatrixWorld,
  principal: PrincipalName,
  door: string,
  resource: MatrixResource,
  call: OperationCall,
): Promise<IDoorOutcome> {
  const ref = resourceRef(world, resource);
  const allowedIf = (allowed: boolean, changed = allowed): IDoorOutcome => ({ allowed, changed });
  const resolves = async (operation: string, args: Record<string, any>, changes = false) => {
    const outcome = await settles(() => call(operation, args));
    return allowedIf(outcome.ok, changes && outcome.ok);
  };
  const lists = async (operation: string, args: Record<string, any>, holds: (value: any) => boolean) => {
    const outcome = await settles(() => call(operation, args));
    return allowedIf(outcome.ok && holds(outcome.value), false);
  };
  const started = () => world.runner.startWorkflow.mock.calls.some((args: any[]) => `${args[0]}` === ref.workflowId
    || `${args[0]}@${args[1]}` === ref.workflowId);
  const runGone = () => !world.runs.some((doc) => doc._id === ref.runId);

  switch (door) {
    // Workflows: reads
    case 'workflows':
      return lists('workflows', { filter: {}, pagination: { page: 1, limit: 100 } }, (v) => holdsWorkflow(v, ref));
    case 'workflowRegistry':
      return lists('workflowRegistry', {}, (v) => holdsWorkflow(v, ref));
    case 'workflow':
      return lists('workflow', { nameSpace: ref.nameSpace, name: ref.name }, (v) => holdsWorkflow(v, ref));
    case 'workflowWithId':
      return lists('workflowWithId', { id: ref.workflowId }, (v) => holdsWorkflow(v, ref));
    case 'workflowYamlDefinition':
      return lists('workflowYamlDefinition', { nameSpace: ref.nameSpace, name: ref.name, version: ref.version },
        (v) => !!v && !(v.errors || []).some((error: any) => error?.code === 'WORKFLOW_NOT_FOUND'));
    case 'workflowStatus': {
      // A workflow the caller may not view answers exactly like an unknown
      // one; only a visible one asks the runner for its version's
      // configuration, which the world's runner echoes.
      const known = await settles(() => call('workflowStatus', { name: ref.workflowId }));
      return allowedIf(known.ok && known.value?.configuration?.version === ref.version, false);
    }
    // Starts
    case 'startWorkflow': {
      world.runner.startWorkflow.mockClear();
      await settles(() => call('startWorkflow', { workflowId: ref.workflowId, input: { input: {} } }));
      return allowedIf(started(), false);
    }
    case 'startWorkflowLegacy': {
      world.runner.startWorkflow.mockClear();
      await settles(() => call('startWorkflowLegacy', { name: ref.workflowId, data: {} }));
      return allowedIf(started(), false);
    }
    // The platform catalog
    case 'saveWorkflowYaml':
      return withScratchCatalog(async (root) => {
        await settles(() => call('saveWorkflowYaml', {
          nameSpace: ref.nameSpace, name: ref.name, version: ref.version,
          yamlContent: MATRIX_YAML('catalog').replace('nameSpace: anything', `nameSpace: ${ref.nameSpace}`).replace('name: anything', `name: ${ref.name}`),
        }));
        return allowedIf(fs.existsSync(catalogFile(root, ref)), false);
      });
    case 'saveWorkflowDefinition':
      return withScratchCatalog(async (root) => {
        await settles(() => call('saveWorkflowDefinition', {
          definition: { nameSpace: ref.nameSpace, name: ref.name, version: ref.version, steps: [{ id: 'greet', type: 'log', config: { message: 'catalog' } }] },
        }));
        return allowedIf(fs.existsSync(catalogFile(root, ref)), false);
      });
    case 'deleteWorkflowDefinition':
      return withScratchCatalog(async (root) => {
        const file = catalogFile(root, ref);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, MATRIX_YAML('catalog'));
        await settles(() => call('deleteWorkflowDefinition', { nameSpace: ref.nameSpace, name: ref.name, version: ref.version }));
        return allowedIf(!fs.existsSync(file), false);
      });
    case 'validateWorkflowDefinition':
      return resolves('validateWorkflowDefinition', { definition: { nameSpace: 'core', name: 'Check', version: '1.0.0', steps: [{ id: 'a', type: 'log', config: { message: 'x' } }] } });
    // User-owned definitions
    case 'createUserWorkflow': {
      counter += 1;
      return resolves('createUserWorkflow', { input: { name: `Matrix${counter}`, yaml: MATRIX_YAML('new') } }, true);
    }
    case 'userWorkflows':
      return lists('userWorkflows', { filter: {}, pagination: { page: 1, limit: 100 } }, (v) => holdsWorkflow(v, ref));
    case 'userWorkflows(allOwners)':
      return lists('userWorkflows', { filter: { allOwners: true }, pagination: { page: 1, limit: 100 } }, (v) => holdsWorkflow(v, ref));
    case 'userWorkflow':
      return lists('userWorkflow', { nameSpace: ref.nameSpace, name: ref.name }, (v) => holdsWorkflow(v, ref));
    case 'saveUserWorkflowDraft':
      return resolves('saveUserWorkflowDraft', { nameSpace: ref.nameSpace, name: ref.name, input: { yaml: MATRIX_YAML(`changed by ${principal}`) } }, true);
    case 'publishUserWorkflow':
      return resolves('publishUserWorkflow', { nameSpace: ref.nameSpace, name: ref.name }, true);
    case 'disableUserWorkflow':
      return resolves('disableUserWorkflow', { nameSpace: ref.nameSpace, name: ref.name }, true);
    case 'enableUserWorkflow':
      return resolves('enableUserWorkflow', { nameSpace: ref.nameSpace, name: ref.name }, true);
    case 'setUserWorkflowAccess':
      return resolves('setUserWorkflowAccess', { nameSpace: ref.nameSpace, name: ref.name, access: { visibility: 'PRIVATE' } }, true);
    case 'deleteUserWorkflow': {
      const outcome = await settles(() => call('deleteUserWorkflow', { nameSpace: ref.nameSpace, name: ref.name }));
      const done = outcome.ok && outcome.value?.success !== false;
      return allowedIf(done, done);
    }
    // Promotion (WP-34): allowed when a trusted version holding the draft's content was written.
    case 'promoteUserWorkflow': {
      const store = world.runner.definitions!.getStore();
      const draft = await store.getDraft({ ownerId: world.users.owner._id, name: ref.name });
      await settles(() => call('promoteUserWorkflow', { nameSpace: ref.nameSpace, name: ref.name, contentHash: draft?.contentHash, note: `by ${principal}` }));
      const promoted = (await store.listVersions(ref.nameSpace, ref.name))
        .some((record) => record.trustTier === 'trusted' && record.promotion?.contentHash === draft?.contentHash);
      return allowedIf(promoted, promoted);
    }
    // Withdrawal (WP-34): a promoted version is withdrawn when its record says so.
    // The version is promoted through the store once per world and reused
    // while nobody has withdrawn it; a promoted version changes no other door.
    case 'withdrawUserWorkflowPromotion': {
      const store = world.runner.definitions!.getStore();
      const owned = { ownerId: world.users.owner._id, name: ref.name };
      const live = (await store.listVersions(ref.nameSpace, ref.name))
        .find((record) => record.trustTier === 'trusted' && record.promotion && !record.promotion.withdrawnAt);
      let version = live?.version as string | undefined;
      if (!version) {
        const draft = await store.getDraft(owned);
        version = (await store.promote(owned, { contentHash: draft!.contentHash!, actorId: world.users.admin._id })).definition.version as string;
      }
      await settles(() => call('withdrawUserWorkflowPromotion', { nameSpace: ref.nameSpace, name: ref.name, version, reason: `by ${principal}` }));
      const after = (await store.listVersions(ref.nameSpace, ref.name)).find((record) => record.version === version);
      const withdrawn = !!after?.promotion?.withdrawnAt;
      return allowedIf(withdrawn, withdrawn);
    }
    // Step approval (WP-37): a list or a read allows when it holds the request;
    // an answer when the stored request is approved.
    case 'workflowStepApprovals':
      return lists(door, {}, (v) => Array.isArray(v) && v.some((request: any) => request?.id === world.ids.approvalRequestId));
    case 'workflowStepApproval':
      return lists(door, { id: world.ids.approvalRequestId }, (v) => v?.id === world.ids.approvalRequestId);
    case 'answerWorkflowStepApproval': {
      await settles(() => call(door, { id: world.ids.approvalRequestId, decision: 'APPROVE_ONCE', reason: `by ${principal}` }));
      const approved = (await world.approvals.getById(world.ids.approvalRequestId))?.status === 'approved';
      return allowedIf(approved, approved);
    }
    // Runs: reads
    case 'workflowInstances':
      return lists('workflowInstances', { filter: {}, pagination: { page: 1, limit: 100 } }, (v) => holdsId(v, ref.runId));
    case 'workflowInstance':
      return lists('workflowInstance', { id: ref.runId }, (v) => holdsId(v, ref.runId));
    case 'workflowExecutionHistory':
      return lists('workflowExecutionHistory', { filter: {}, pagination: { page: 1, limit: 100 } }, (v) => holdsId(v, ref.runId));
    case 'workflowExecutionHistoryById':
      return lists('workflowExecutionHistoryById', { instanceId: ref.runId }, (v) => holdsId(v, ref.runId));
    case 'workflowExecutionHistoryByDefinitionId':
      return lists('workflowExecutionHistoryByDefinitionId', { workflowDefinitionId: ref.runDefinitionId, pagination: { page: 1, limit: 100 } }, (v) => holdsId(v, ref.runId));
    case 'searchWorkflowExecutionHistory':
      return lists('searchWorkflowExecutionHistory', { searchTerm: ref.runDefinitionId, pagination: { page: 1, limit: 100 } }, (v) => holdsId(v, ref.runId));
    case 'recentWorkflowExecutions':
      return lists('recentWorkflowExecutions', { limit: 100 }, (v) => holdsId(v, ref.runId));
    case 'workflowInstanceLogFileUrl':
      return lists('workflowInstanceLogFileUrl', { instanceId: ref.runId }, (v) => !!v && v !== false && v?.permitted !== false);
    // Runs: control
    case 'pauseWorkflowInstance':
    case 'resumeWorkflowInstance':
    case 'cancelWorkflowInstance': {
      const runnerMethod = door as 'pauseWorkflowInstance' | 'resumeWorkflowInstance' | 'cancelWorkflowInstance';
      (world.runner as any)[runnerMethod].mockClear();
      await settles(() => call(door, { id: ref.runId }));
      return allowedIf((world.runner as any)[runnerMethod].mock.calls.some((args: any[]) => args[0] === ref.runId), false);
    }
    case 'signalWorkflowInstance':
    case 'publishWorkflowEvent':
    case 'recordWorkflowInstanceSalvage':
    case 'acknowledgeWorkflowInstanceSalvage': {
      // Each reaches the runner only when allowed: publishing the event the
      // run waits on (with the run's key, in the run's client), or recording
      // the salvage. An event published into another client does not reach
      // the run, so it does not count.
      const [args, runnerMethod]: [Record<string, any>, string] = ({
        signalWorkflowInstance: [{ instanceId: ref.runId, eventData: { ok: true } }, 'publishEvent'],
        publishWorkflowEvent: [{ eventName: 'matrix.event', eventKey: ref.runId, eventData: {}, tenantId: 'client-a' }, 'publishEvent'],
        recordWorkflowInstanceSalvage: [{ instanceId: ref.runId, input: { worktreePath: '/tmp/matrix-worktree' } }, 'recordWorktreeSalvage'],
        acknowledgeWorkflowInstanceSalvage: [{ instanceId: ref.runId, input: { acknowledgedBy: principal } }, 'acknowledgeWorktreeSalvage'],
      } as Record<string, [Record<string, any>, string]>)[door];
      const spy = (world.runner as any)[runnerMethod] as jest.Mock;
      spy.mockClear();
      await settles(() => call(door, args));
      const reachesRun = (callArgs: any[]) => callArgs.includes(ref.runId)
        && (runnerMethod !== 'publishEvent' || callArgs[4] === undefined || callArgs[4] === 'client-a');
      return allowedIf(spy.mock.calls.some(reachesRun), false);
    }
    case 'deleteWorkflowExecutionHistory':
      await settles(() => call(door, { instanceId: ref.runId }));
      return allowedIf(runGone());
    case 'deleteWorkflowExecutionHistoryBatch':
      await settles(() => call(door, { instanceIds: [ref.runId] }));
      return allowedIf(runGone());
    case 'clearWorkflowExecutionHistory':
      await settles(() => call(door, { workflowDefinitionId: ref.runDefinitionId }));
      return allowedIf(runGone());
    case 'workflowExecutionStats':
    case 'workflowSystemStatus':
    case 'workflowMetrics':
    case 'workflowConfigurations':
    case 'workflowAuditLog':
    case 'workflowStepCatalog':
      return resolves(door, {});
    case 'sweepWorkflowInstances':
      return resolves(door, { input: { dryRun: true } });
    // Schedules
    case 'createWorkflowSchedule': {
      counter += 1;
      const outcome = await settles(() => call(door, {
        input: { kind: 'personal', name: `Matrix ${counter}`, workflow: { id: `${ref.nameSpace}.${ref.name}` }, schedule: { cron: '0 3 * * *' }, properties: {} },
      }));
      return allowedIf(outcome.ok && !!outcome.value);
    }
    case 'workflowSchedules':
      return lists(door, { pagination: { page: 1, limit: 100 } }, (v) => holdsId(v, ref.scheduleId));
    case 'workflowSchedule':
      return lists(door, { id: `${world.ids.ownerNamespace}.Private` }, (v) => holdsId(v, ref.scheduleId));
    case 'myWorkflowSchedules':
      return lists(door, { pagination: { page: 1, limit: 100 } }, (v) => holdsId(v, ref.scheduleId));
    case 'myWorkflowSchedule':
      return lists(door, { id: ref.scheduleId }, (v) => holdsId(v, ref.scheduleId));
    case 'updateWorkflowSchedule':
      return resolves(door, { id: ref.scheduleId, input: { name: `Renamed by ${principal}` } }, true);
    case 'startSchedule':
    case 'stopSchedule':
    case 'deleteWorkflowSchedule':
    case 'reloadSchedules': {
      const outcome = await settles(() => call(door, { id: ref.scheduleId }));
      const done = outcome.ok && outcome.value?.success === true;
      return allowedIf(done, done && door !== 'reloadSchedules');
    }
    // The keychain
    case 'userSecrets':
      return lists(door, {}, (v) => Array.isArray(v) && v.some((secret: any) => secret?.name === world.ids.secretName)
        && principal === 'owner' /* a caller's list is their own; only the owner's holds the owner's secret */);
    case 'setUserSecret': {
      const description = `set by ${principal} ${counter += 1}`;
      await settles(() => call(door, { input: { name: world.ids.secretName, value: `matrix-value-${counter}-not-secret`, description } }));
      return allowedIf((await world.ownerSecret())?.description === description);
    }
    case 'deleteUserSecret':
      await settles(() => call(door, { name: world.ids.secretName }));
      return allowedIf(!(await world.ownerSecret()));
    default:
      throw new Error(`The matrix has no driver for the door ${door}`);
  }
}

/** Starts a workflow from a run the principal started, through the `invoke_workflow` step. */
export async function openInvokeDoor(world: IAccessMatrixWorld, principal: PrincipalName, resource: MatrixResource): Promise<IDoorOutcome> {
  const ref = resourceRef(world, resource);
  world.runner.startWorkflow.mockClear();
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  await new InvokeWorkflowStep('child', { workflowId: ref.workflowId }).execute({
    inputs: {}, workflowInputs: {}, variables: {}, env: {}, stepResults: {}, outputs: {}, logger,
    workflow: { id: 'core.Parent@1.0.0', instanceId: 'parent-run', nameSpace: 'core', name: 'Parent', version: '1.0.0' },
    reactoryContext: world.contextFor(principal),
  } as any);
  return { allowed: world.runner.startWorkflow.mock.calls.some((args: any[]) => `${args[0]}` === ref.workflowId), changed: false };
}

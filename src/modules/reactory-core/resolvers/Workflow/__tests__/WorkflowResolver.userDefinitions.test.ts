/**
 * WP-32: user-owned workflow definitions through the GraphQL resolvers.
 *
 * The role gate on the new queries and mutations is open to every signed-in
 * user; the decision is the real ReactoryWorkflowService's, here over the
 * user definition world (definition store on the in-memory model, the
 * runner's loader, real access service). The new fields of RegisteredWorkflow,
 * UserWorkflow, WorkflowAccess and WorkflowStepCatalogEntry are resolved by
 * the real property resolvers.
 *
 * This suite imports the resolver, whose imports reach the telemetry module;
 * a checkout without that module cannot load it (CI skips it for that reason).
 */
jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import { RecordNotFoundError, InsufficientPermissions } from '@reactory/server-core/exceptions';
import WorkflowResolver, { USER_WORKFLOW_ROLES } from '../WorkflowResolver';
import { WorkflowRunner } from '../../../workflow/WorkflowRunner/WorkflowRunner';
import { createInMemoryWorkflowDefinitionModel } from '../../../workflow/definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import {
  IDS,
  IUserDefinitionWorld,
  ITestUser,
  PLATFORM_WORKFLOW,
  createUserDefinitionWorld,
  privilegedYaml,
  safeYaml,
} from '../../../services/Workflow/__tests__/support/userDefinitionHarness';

describe('WorkflowResolver: user-owned workflow definitions', () => {
  let world: IUserDefinitionWorld;
  let resolver: WorkflowResolver;
  let ns: string;

  const ctx = (user: ITestUser, client = world.clientA) => world.contextFor(user, client);
  /** Call a resolver; the role gate may throw synchronously, so wrap it. */
  const call = async <T>(fn: () => Promise<T> | T): Promise<T> => fn();

  const createAsAlice = (input: Record<string, any> = {}) => call(() => resolver.createUserWorkflow({}, {
    input: { name: 'Greeter', yaml: safeYaml(), ...input },
  }, ctx(world.users.alice)));
  const publishAsAlice = () => call(() => resolver.publishUserWorkflow({}, { nameSpace: ns, name: 'Greeter' }, ctx(world.users.alice)));

  /** The new RegisteredWorkflow fields, as GraphQL resolves them for `user`. */
  const registeredFields = async (workflow: any, user: ITestUser) => {
    const context = ctx(user);
    return {
      origin: resolver.registeredWorkflowOrigin(workflow),
      trustTier: resolver.registeredWorkflowTrustTier(workflow),
      owner: (await resolver.registeredWorkflowOwner(workflow, {}, context))?._id ?? null,
      myPermissions: await resolver.registeredWorkflowPermissions(workflow, {}, context),
      requiredSecrets: resolver.registeredWorkflowSecrets(workflow),
      access: await resolver.registeredWorkflowAccess(workflow, {}, context),
    };
  };

  beforeEach(() => {
    world = createUserDefinitionWorld(createInMemoryWorkflowDefinitionModel());
    resolver = new WorkflowResolver();
    ns = `user-${world.users.alice._id}`;
  });

  afterEach(() => {
    world.stop();
    jest.restoreAllMocks();
  });

  it('opens the new operations to signed-in users; the service decides', () => {
    expect(USER_WORKFLOW_ROLES).toEqual(['USER', 'ADMIN', 'WORKFLOW_ADMIN']);
  });

  it('creates, saves, publishes, disables, enables, shares and deletes through the mutations', async () => {
    const created: any = await createAsAlice();
    expect(created).toMatchObject({ nameSpace: ns, status: 'DRAFT', trustTier: 'RESTRICTED', origin: 'USER' });
    expect((await resolver.userWorkflowOwner(created, {}, ctx(world.users.alice)))?._id).toBe(world.users.alice._id);

    const saved: any = await call(() => resolver.saveUserWorkflowDraft({}, {
      nameSpace: ns, name: 'Greeter', input: { yaml: privilegedYaml },
    }, ctx(world.users.alice)));
    expect(saved.problems).toEqual([expect.objectContaining({ code: 'STEP_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW', stepId: 'shell' })]);
    expect(await publishAsAlice()).toMatchObject({ published: false, problems: saved.problems });

    await call(() => resolver.saveUserWorkflowDraft({}, { nameSpace: ns, name: 'Greeter', input: { yaml: safeYaml() } }, ctx(world.users.alice)));
    expect(await publishAsAlice()).toMatchObject({ published: true, version: '1.0.0', registered: true });

    expect(await call(() => resolver.disableUserWorkflow({}, { nameSpace: ns, name: 'Greeter' }, ctx(world.users.alice))))
      .toMatchObject({ status: 'DISABLED' });
    expect(await call(() => resolver.enableUserWorkflow({}, { nameSpace: ns, name: 'Greeter', version: '1.0.0' }, ctx(world.users.alice))))
      .toMatchObject({ status: 'PUBLISHED' });

    const shared: any = await call(() => resolver.setUserWorkflowAccess({}, {
      nameSpace: ns, name: 'Greeter', access: { visibility: 'SHARED', teams: [IDS.T1], users: [world.users.carol._id] },
    }, ctx(world.users.alice)));
    expect(shared.access).toMatchObject({ visibility: 'SHARED', teams: [IDS.T1] });
    expect(resolver.accessTeamIds(shared.access)).toEqual([IDS.T1]);
    expect(resolver.accessUserIds(shared.access)).toEqual([world.users.carol._id]);
    expect((await resolver.accessUsers(shared.access, {}, ctx(world.users.alice))).map((u: any) => u._id)).toEqual([world.users.carol._id]);
    expect(await resolver.accessOrganizations({ organizations: [] })).toEqual([]);

    const listed: any = await call(() => resolver.getUserWorkflows({}, {}, ctx(world.users.alice)));
    expect(listed.definitions.map((d: any) => d.name)).toEqual(['Greeter']);
    expect(await call(() => resolver.getUserWorkflow({}, { nameSpace: ns, name: 'Greeter' }, ctx(world.users.alice))))
      .toMatchObject({ latestVersion: '1.0.0' });

    expect(await call(() => resolver.deleteUserWorkflow({}, { nameSpace: ns, name: 'Greeter' }, ctx(world.users.alice))))
      .toMatchObject({ success: true });
    await expect(call(() => resolver.getUserWorkflow({}, { nameSpace: ns, name: 'Greeter' }, ctx(world.users.alice))))
      .rejects.toBeInstanceOf(RecordNotFoundError);
  });

  it('passes refusals and "not found" through to the caller', async () => {
    await expect(call(() => resolver.createUserWorkflow({}, { input: { name: 'Mine', yaml: safeYaml() } }, ctx(world.users.carol))))
      .rejects.toBeInstanceOf(InsufficientPermissions);
    await createAsAlice();
    await expect(call(() => resolver.getUserWorkflow({}, { nameSpace: ns, name: 'Greeter' }, ctx(world.users.bob))))
      .rejects.toBeInstanceOf(RecordNotFoundError);
    await expect(call(() => resolver.setUserWorkflowAccess({}, { nameSpace: ns, name: 'Greeter', access: { visibility: 'PRIVATE' } }, ctx(world.users.adminB, world.clientB))))
      .rejects.toBeInstanceOf(RecordNotFoundError);
    await expect(call(() => resolver.createUserWorkflow({}, { input: { name: 'X', yaml: safeYaml(), nameSpace: 'core' } }, ctx(world.users.alice))))
      .rejects.toThrow(/nameSpace is set by the server/);
  });

  it('resolves ownership and sharing on registered workflows, for the owner and for a member', async () => {
    await createAsAlice();
    await publishAsAlice();
    await call(() => resolver.setUserWorkflowAccess({}, { nameSpace: ns, name: 'Greeter', access: { visibility: 'SHARED', teams: [IDS.T1] } }, ctx(world.users.alice)));

    const asDave: any = await call(() => resolver.getWorkflows({}, { filter: { scope: 'SHARED_WITH_ME' } as any }, ctx(world.users.dave)));
    expect(asDave.workflows).toHaveLength(1);
    const entry = asDave.workflows[0];
    expect(await registeredFields(entry, world.users.dave)).toEqual({
      origin: 'USER',
      trustTier: 'RESTRICTED',
      owner: world.users.alice._id,
      myPermissions: ['VIEW', 'EXECUTE', 'SCHEDULE'],
      requiredSecrets: [
        { name: 'report.token', description: 'Token for the report service', required: true },
        { name: 'report.extra', description: null, required: false },
      ],
      access: null,
    });
    expect(await registeredFields(entry, world.users.alice)).toMatchObject({
      myPermissions: ['VIEW', 'EXECUTE', 'SCHEDULE', 'EDIT', 'MANAGE'],
      access: { visibility: 'SHARED', clients: ['client-a'], teams: [IDS.T1] },
    });

    const platform: any = (await call(() => resolver.getWorkflows({}, { filter: { scope: 'PLATFORM' } as any }, ctx(world.users.dave)))).workflows;
    expect(platform.map((w: any) => w.name)).toEqual([PLATFORM_WORKFLOW.name]);
    expect(await registeredFields(platform[0], world.users.dave)).toEqual({
      origin: 'MODULE', trustTier: 'TRUSTED', owner: null, myPermissions: ['VIEW', 'EXECUTE'], requiredSecrets: [], access: null,
    });
  });

  it('gives each step catalog entry its trust level', async () => {
    const registry = world.runner.getStepRegistry();
    jest.spyOn(WorkflowRunner, 'getInstance').mockReturnValue({ getStepRegistry: () => registry } as any);
    const catalog: any[] = await resolver.workflowStepCatalog({}, {}, ctx(world.users.alice));
    const byType = Object.fromEntries(catalog.map((entry) => [entry.stepType, entry]));
    expect(resolver.stepCatalogTrust(byType.log)).toBe('SAFE');
    expect(resolver.stepCatalogTrust(byType.cli_command)).toBe('PRIVILEGED');
    expect(resolver.stepCatalogAcceptsSecrets(byType.api_call)).toBe(true);
    expect(resolver.stepCatalogAcceptsSecrets(byType.log)).toBe(false);
  });
});

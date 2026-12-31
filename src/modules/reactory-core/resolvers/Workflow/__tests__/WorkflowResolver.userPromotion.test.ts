/**
 * WP-34: promotion to the trusted tier through the GraphQL resolvers. The
 * gate is ADMIN or WORKFLOW_ADMIN; the real ReactoryWorkflowService then
 * checks the client, over the user definition world (definition store on the
 * in-memory model, the runner's loader, the real access service).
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

import { RecordNotFoundError } from '@reactory/server-core/exceptions';
import WorkflowResolver, { PROMOTION_ROLES } from '../WorkflowResolver';
import { createInMemoryWorkflowDefinitionModel } from '../../../workflow/definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import {
  IUserDefinitionWorld,
  ITestUser,
  createUserDefinitionWorld,
  privilegedYaml,
} from '../../../services/Workflow/__tests__/support/userDefinitionHarness';

describe('WorkflowResolver: promotion to the trusted tier', () => {
  let world: IUserDefinitionWorld;
  let resolver: WorkflowResolver;
  let ns: string;

  const ctx = (user: ITestUser, client = world.clientA) => world.contextFor(user, client);
  const call = async <T>(fn: () => Promise<T> | T): Promise<T> => fn();
  const reviewedHash = async (): Promise<string> => {
    await call(() => resolver.createUserWorkflow({}, { input: { name: 'Shell', yaml: privilegedYaml } }, ctx(world.users.alice)));
    const read: any = await call(() => resolver.getUserWorkflow({}, { nameSpace: ns, name: 'Shell' }, ctx(world.users.wfAdmin)));
    return read.contentHash;
  };
  const promoteAs = (user: ITestUser, hash: string, client = world.clientA) =>
    call(() => resolver.promoteUserWorkflow({}, { nameSpace: ns, name: 'Shell', contentHash: hash, note: 'ok' }, ctx(user, client)));

  beforeEach(() => {
    world = createUserDefinitionWorld(createInMemoryWorkflowDefinitionModel());
    resolver = new WorkflowResolver();
    ns = `user-${world.users.alice._id}`;
  });

  afterEach(() => {
    world.stop();
    jest.restoreAllMocks();
  });

  it('gates both mutations to workflow administrators', () => {
    expect(PROMOTION_ROLES).toEqual(['ADMIN', 'WORKFLOW_ADMIN']);
  });

  it('refuses the owner, a user without roles and another client\'s administrator', async () => {
    const hash = await reviewedHash();
    await expect(promoteAs(world.users.alice, hash)).rejects.toThrow();
    await expect(promoteAs(world.users.carol, hash)).rejects.toThrow();
    await expect(promoteAs(world.users.adminB, hash, world.clientB)).rejects.toBeInstanceOf(RecordNotFoundError);
  });

  it('promotes, resolves who promoted it, reports the tier on the registered workflow, and withdraws', async () => {
    const hash = await reviewedHash();
    const result: any = await promoteAs(world.users.wfAdmin, hash);
    expect(result).toMatchObject({ promoted: true, version: '1.0.0', trustTier: 'TRUSTED' });

    const promotion = result.definition.versions[0].promotion;
    expect((await resolver.promotionPromotedBy(promotion, {}, ctx(world.users.wfAdmin)))?._id).toBe(world.users.wfAdmin._id);
    expect(await resolver.promotionWithdrawnBy(promotion, {}, ctx(world.users.wfAdmin))).toBeNull();

    const entry = world.runner.workflows.find((w: any) => `${w.nameSpace}.${w.name}@${w.version}` === `${ns}.Shell@1.0.0`);
    expect(resolver.registeredWorkflowTrustTier(entry)).toBe('TRUSTED');

    const withdrawn: any = await call(() => resolver.withdrawUserWorkflowPromotion({}, {
      nameSpace: ns, name: 'Shell', version: '1.0.0', reason: 'no longer needed',
    }, ctx(world.users.wfAdmin)));
    expect(withdrawn.versions[0]).toMatchObject({ status: 'DISABLED', trustTier: 'RESTRICTED' });
    expect((await resolver.promotionWithdrawnBy(withdrawn.versions[0].promotion, {}, ctx(world.users.wfAdmin)))?._id)
      .toBe(world.users.wfAdmin._id);
  });
});

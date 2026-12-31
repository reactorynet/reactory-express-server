/**
 * WP-32 scenarios: user-owned workflow definitions through ReactoryWorkflowService.
 *
 * Run twice: on the in-memory definition model
 * (`ReactoryWorkflowService.userDefinitions.test.ts`) and on MongoDB
 * (`ReactoryWorkflowService.userDefinitions.mongo.test.ts`). See
 * `userDefinitionHarness.ts` for the world and its callers.
 */
import { BadRequestError, InsufficientPermissions, RecordNotFoundError } from '@reactory/server-core/exceptions';
import { STEP_NOT_ALLOWED_CODE } from '../../../../workflow/YamlFlow/validators/StepTrustValidator';
import { DRAFT_PROBLEM_CODES } from '../../../../workflow/definitions/draftChecks';
import { USER_WORKFLOW_PROBLEM_CODES } from '../../../../workflow/definitions/userWorkflowValidation';
import { isRetiredWorkflowEntry } from '../../../../workflow/definitions/userWorkflowEntry';
import {
  IDS,
  IUserDefinitionWorld,
  ITestUser,
  createUserDefinitionWorld,
  manyStepsYaml,
  privilegedYaml,
  safeYaml,
} from './userDefinitionHarness';

export interface IUserDefinitionModelHarness {
  /** The WorkflowDefinition model the store writes to. */
  model: () => any;
  /** Empty the collection. */
  reset: () => Promise<void>;
  /** Every stored document, deleted ones included. */
  all: () => Promise<any[]>;
}

const nsOf = (user: ITestUser) => `user-${user._id}`;

export function describeUserDefinitions(title: string, harness: IUserDefinitionModelHarness) {
  describe(title, () => {
    let world: IUserDefinitionWorld;

    beforeEach(async () => {
      await harness.reset();
      world = createUserDefinitionWorld(harness.model());
    });

    afterEach(() => {
      world.stop();
    });

    const as = (user: ITestUser, client = world.clientA) => world.serviceFor(user, client);
    const aliceCreates = (overrides: Record<string, any> = {}) => as(world.users.alice).createUserWorkflow({
      name: 'Greeter', yaml: safeYaml(), title: 'Greeter', tags: ['demo'], ...overrides,
    });
    const alicePublishes = (name = 'Greeter', version?: string) => as(world.users.alice).publishUserWorkflow(nsOf(world.users.alice), name, version);
    const registered = (id: string) => world.runner.workflows.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id);
    const live = async () => (await harness.all()).filter((doc) => !doc.deletedAt);

    describe('an author', () => {
      it('creates a draft owned by them, in their client, in their namespace, restricted', async () => {
        const created = await aliceCreates();
        expect(created).toMatchObject({
          id: `${nsOf(world.users.alice)}.Greeter`,
          nameSpace: nsOf(world.users.alice),
          name: 'Greeter',
          ownerId: world.users.alice._id,
          clientKey: 'client-a',
          origin: 'USER',
          trustTier: 'RESTRICTED',
          status: 'DRAFT',
          latestVersion: null,
          hasUnpublishedChanges: true,
          versions: [],
          problems: [],
          access: { visibility: 'PRIVATE', clients: ['client-a'] },
          secrets: [
            { name: 'report.token', description: 'Token for the report service', required: true },
            { name: 'report.extra', description: null, required: false },
          ],
        });
        expect(created.myPermissions).toEqual(['VIEW', 'EXECUTE', 'SCHEDULE', 'EDIT', 'MANAGE']);

        const [doc] = await live();
        expect(doc).toMatchObject({ nameSpace: nsOf(world.users.alice), status: 'draft', trustTier: 'restricted', clientKey: 'client-a' });
        expect(String(doc.ownerId)).toBe(world.users.alice._id);
        expect(String(doc.clientId)).toBe(world.clientA._id);
        expect(world.auditEvents('workflow_definition.create')).toEqual([expect.objectContaining({
          resourceType: 'workflow_definition',
          resourceId: `${nsOf(world.users.alice)}.Greeter`,
          actorId: world.users.alice._id,
          user: world.users.alice._id,
          organizationId: world.clientA._id,
          eventType: 'create',
        })]);
      });

      it('saves, publishes, disables, enables and deletes, keeping the registry in step', async () => {
        await aliceCreates();
        const ns = nsOf(world.users.alice);
        const alice = as(world.users.alice);

        const saved = await alice.saveUserWorkflowDraft(ns, 'Greeter', { yaml: safeYaml('hello again'), description: 'Says hello' });
        expect(saved).toMatchObject({ description: 'Says hello', problems: [], status: 'DRAFT' });
        expect(saved.yaml).toContain('hello again');

        const first = await alicePublishes();
        expect(first).toMatchObject({ published: true, created: true, version: '1.0.0', workflowId: `${ns}.Greeter@1.0.0`, registered: true, problems: [] });
        expect(first.definition).toMatchObject({ status: 'PUBLISHED', latestVersion: '1.0.0', hasUnpublishedChanges: false });
        expect(first.definition.versions).toEqual([expect.objectContaining({ version: '1.0.0', status: 'PUBLISHED', registration: 'REGISTERED' })]);
        // Usable at once on this server, by its owner.
        expect(registered(`${ns}.Greeter@1.0.0`)).toMatchObject({ origin: 'user', ownerId: world.users.alice._id, trustTier: 'restricted' });
        await alice.startWorkflow(`${ns}.Greeter@1.0.0`, { input: {} } as any);
        expect(world.runner.startWorkflow).toHaveBeenCalledTimes(1);

        // The same content publishes nothing new.
        expect(await alicePublishes()).toMatchObject({ published: true, created: false, version: '1.0.0' });
        await alice.saveUserWorkflowDraft(ns, 'Greeter', { yaml: safeYaml('third') });
        expect(await alicePublishes()).toMatchObject({ created: true, version: '1.0.1' });
        expect(world.auditEvents('workflow_definition.publish').map((event) => event.metadata.version)).toEqual(['1.0.0', '1.0.1']);

        const disabled = await alice.disableUserWorkflow(ns, 'Greeter');
        expect(disabled.status).toBe('DISABLED');
        expect(isRetiredWorkflowEntry(registered(`${ns}.Greeter@1.0.1`) as any)).toBe(true);
        await expect(alice.startWorkflow(`${ns}.Greeter@1.0.1`, { input: {} } as any)).rejects.toThrow(/not registered/);

        const enabled = await alice.enableUserWorkflow(ns, 'Greeter', '1.0.1');
        expect(enabled.versions.map((v: any) => [v.version, v.status])).toEqual([['1.0.1', 'PUBLISHED'], ['1.0.0', 'DISABLED']]);
        expect(isRetiredWorkflowEntry(registered(`${ns}.Greeter@1.0.1`) as any)).toBe(false);

        expect(await alice.deleteUserWorkflow(ns, 'Greeter')).toMatchObject({ success: true });
        expect(isRetiredWorkflowEntry(registered(`${ns}.Greeter@1.0.1`) as any)).toBe(true);
        await expect(alice.getUserWorkflow(ns, 'Greeter')).rejects.toBeInstanceOf(RecordNotFoundError);
        expect(await live()).toEqual([]);

        expect(world.auditEvents().map((event) => event.action)).toEqual([
          'workflow_definition.create',
          'workflow_definition.publish',
          'workflow_definition.publish',
          'workflow_definition.disable',
          'workflow_definition.enable',
          'workflow_definition.delete',
        ]);
      });

      it('lists their own workflows in every state, and nobody else\'s', async () => {
        await aliceCreates({ name: 'Drafty' });
        await aliceCreates({ name: 'Live' });
        await alicePublishes('Live');
        await as(world.users.bob).createUserWorkflow({ name: 'BobsOwn', yaml: safeYaml() });

        const mine = await as(world.users.alice).getUserWorkflows();
        expect(mine.definitions.map((d: any) => [d.name, d.status])).toEqual([['Drafty', 'DRAFT'], ['Live', 'PUBLISHED']]);
        expect((await as(world.users.alice).getUserWorkflows({ status: 'PUBLISHED' })).definitions.map((d: any) => d.name)).toEqual(['Live']);
        // Asking for someone else's, without being a workflow administrator: nothing.
        expect((await as(world.users.bob).getUserWorkflows({ ownerId: world.users.alice._id })).definitions).toEqual([]);
        expect((await as(world.users.bob).getUserWorkflows({ allOwners: true })).definitions).toEqual([]);
        // The same owner in another client sees none of these.
        expect((await as(world.users.adminB, world.clientB).getUserWorkflows()).definitions).toEqual([]);
      });
    });

    describe('the author role', () => {
      it('is needed to create: a user without it is refused and nothing is stored', async () => {
        await expect(as(world.users.carol).createUserWorkflow({ name: 'Mine', yaml: safeYaml() }))
          .rejects.toBeInstanceOf(InsufficientPermissions);
        expect(await harness.all()).toEqual([]);
      });

      it('is needed to save and publish; without it the owner can still read, disable, enable, share and delete', async () => {
        await aliceCreates();
        await alicePublishes();
        const ns = nsOf(world.users.alice);
        world.users.alice.memberships[0].roles = ['USER'];
        const alice = as(world.users.alice);

        await expect(alice.saveUserWorkflowDraft(ns, 'Greeter', { yaml: safeYaml('x') })).rejects.toBeInstanceOf(InsufficientPermissions);
        await expect(alice.publishUserWorkflow(ns, 'Greeter')).rejects.toBeInstanceOf(InsufficientPermissions);
        const read = await alice.getUserWorkflow(ns, 'Greeter');
        expect(read.myPermissions).toEqual(['VIEW', 'EXECUTE', 'SCHEDULE', 'MANAGE']);
        await alice.disableUserWorkflow(ns, 'Greeter');
        await alice.enableUserWorkflow(ns, 'Greeter');
        await alice.setUserWorkflowAccess(ns, 'Greeter', { visibility: 'SHARED', teams: [IDS.T1] });
        await alice.deleteUserWorkflow(ns, 'Greeter');
        expect(await live()).toEqual([]);
      });
    });

    describe('anyone else', () => {
      const everyOperation = (service: any, ns: string, name: string) => [
        () => service.getUserWorkflow(ns, name),
        () => service.saveUserWorkflowDraft(ns, name, { yaml: safeYaml('stolen') }),
        () => service.publishUserWorkflow(ns, name),
        () => service.disableUserWorkflow(ns, name),
        () => service.enableUserWorkflow(ns, name),
        () => service.setUserWorkflowAccess(ns, name, { visibility: 'PRIVATE' }),
        () => service.deleteUserWorkflow(ns, name),
      ];

      it.each([
        ['another author in the same client', 'bob', 'clientA'],
        ['a user it is not shared with', 'carol', 'clientA'],
        ['a workflow administrator of another client', 'adminB', 'clientB'],
      ])('%s gets "not found" for every operation, whether the workflow exists or not', async (_label, who, clientName) => {
        await aliceCreates();
        await alicePublishes();
        const before = JSON.stringify(await harness.all());
        const caller = (world.users as any)[who] as ITestUser;
        const service = as(caller, (world as any)[clientName]);
        const ns = nsOf(world.users.alice);

        for (const operation of everyOperation(service, ns, 'Greeter')) {
          const existing = await operation().then((): unknown => null, (error: unknown) => error);
          expect(existing).toBeInstanceOf(RecordNotFoundError);
          expect((existing as Error).message).toBe(`Workflow definition ${ns}.Greeter not found`);
        }
        for (const operation of everyOperation(service, ns, 'NoSuchWorkflow')) {
          const missing = await operation().then((): unknown => null, (error: unknown) => error);
          expect(missing).toBeInstanceOf(RecordNotFoundError);
          expect((missing as Error).message).toBe(`Workflow definition ${ns}.NoSuchWorkflow not found`);
        }
        // Nothing was changed. The only events written for them are refusals
        // (WP-62): one per refused operation on the workflow that exists, none
        // for the unknown name, and none at all across clients, so the log
        // never tells an unknown workflow from a hidden one.
        expect(JSON.stringify(await harness.all())).toBe(before);
        const theirs = world.auditEvents().filter((event) => event.actorId === caller._id);
        expect(theirs.every((event) => event.action === 'workflow_access.denied')).toBe(true);
        expect(theirs.every((event) => event.resourceId === `${ns}.Greeter`)).toBe(true);
        expect(theirs).toHaveLength(clientName === 'clientA' ? everyOperation(service, ns, 'Greeter').length : 0);

        // Every read of the registry hides it as well.
        expect((await service.getWorkflows({ scope: 'ALL' } as any, { page: 1, limit: 100 })).workflows
          .map((w: any) => w.nameSpace)).not.toContain(ns);
        await expect(service.getWorkflow(ns, 'Greeter')).rejects.toThrow(/not found/);
        await expect(service.getWorkflowWithId(`${ns}.Greeter@1.0.0`)).rejects.toThrow(/not found/);
        expect((await service.getWorkflowYamlDefinition(ns, 'Greeter')).loadStatus).toBe('NOT_FOUND');
        await expect(service.startWorkflow(`${ns}.Greeter@1.0.0`, { input: {} } as any)).rejects.toThrow(/not registered/);
        expect(world.runner.startWorkflow).not.toHaveBeenCalled();
      });
    });

    describe('a workflow administrator of the same client', () => {
      it('reads and manages a private workflow that is not theirs, and each read is audited', async () => {
        await aliceCreates();
        await alicePublishes();
        const ns = nsOf(world.users.alice);
        const admin = as(world.users.wfAdmin);

        const read = await admin.getUserWorkflow(ns, 'Greeter');
        expect(read).toMatchObject({ ownerId: world.users.alice._id, status: 'PUBLISHED' });
        expect(read.myPermissions).toEqual(['VIEW', 'EXECUTE', 'SCHEDULE', 'EDIT', 'MANAGE']);
        expect(world.auditEvents('workflow_definition.admin_read')).toEqual([expect.objectContaining({
          actorId: world.users.wfAdmin._id,
          user: world.users.alice._id,
          eventType: 'access',
          metadata: expect.objectContaining({ via: 'userWorkflow', rule: 'workflow-admin' }),
        })]);
        expect((await admin.getUserWorkflows({ ownerId: world.users.alice._id })).definitions.map((d: any) => d.name)).toEqual(['Greeter']);
        expect((await admin.getUserWorkflows({ allOwners: true })).definitions.map((d: any) => d.name)).toEqual(['Greeter']);
        expect((await admin.getWorkflowYamlDefinition(ns, 'Greeter')).loadStatus).toBe('SUCCESS');
        expect(world.auditEvents('workflow_definition.admin_read').map((event) => event.metadata.via))
          .toEqual(['userWorkflow', 'userWorkflows', 'userWorkflows', 'workflowYamlDefinition']);

        // Alice reading her own is not an administrator read.
        await as(world.users.alice).getUserWorkflow(ns, 'Greeter');
        expect(world.auditEvents('workflow_definition.admin_read')).toHaveLength(4);

        await admin.saveUserWorkflowDraft(ns, 'Greeter', { yaml: safeYaml('admin edit') });
        expect(await admin.publishUserWorkflow(ns, 'Greeter')).toMatchObject({ created: true, version: '1.0.1' });
        await admin.disableUserWorkflow(ns, 'Greeter', '1.0.0');
        await admin.enableUserWorkflow(ns, 'Greeter', '1.0.0');
        await admin.setUserWorkflowAccess(ns, 'Greeter', { visibility: 'SHARED', teams: [IDS.T2] });
        expect(await admin.deleteUserWorkflow(ns, 'Greeter')).toMatchObject({ success: true });
        // The owner stays the owner; the administrator is the actor.
        expect(world.auditEvents('workflow_definition.delete')).toEqual([expect.objectContaining({
          actorId: world.users.wfAdmin._id, user: world.users.alice._id,
        })]);
      });
    });

    describe('what a caller cannot set', () => {
      it.each([
        ['nameSpace', { nameSpace: 'core' }],
        ['clientId', { clientId: 'cb2000000000000000000000' }],
        ['clientKey', { clientKey: 'client-b' }],
        ['ownerId', { ownerId: 'a20000000000000000000002' }],
        ['trustTier', { trustTier: 'trusted' }],
        ['startFromSharedRuns', { startFromSharedRuns: true }],
      ])('refuses %s on create and on save, and stores nothing', async (field, extra) => {
        await expect(aliceCreates(extra)).rejects.toThrow(new RegExp(`${field} is set by the server`));
        expect(await harness.all()).toEqual([]);

        await aliceCreates();
        const before = JSON.stringify(await harness.all());
        await expect(as(world.users.alice).saveUserWorkflowDraft(nsOf(world.users.alice), 'Greeter', { yaml: safeYaml('x'), ...extra } as any))
          .rejects.toBeInstanceOf(BadRequestError);
        expect(JSON.stringify(await harness.all())).toBe(before);
      });

      it('refuses YAML that names the operator\'s mark for shared runs, on create and on save, and stores nothing', async () => {
        const markedYaml = safeYaml().replace('steps:', 'metadata:\n  security:\n    startFromSharedRuns: true\nsteps:');
        await expect(aliceCreates({ yaml: markedYaml })).rejects.toThrow(/metadata\.security\.startFromSharedRuns: startFromSharedRuns is set only on platform workflows/);
        expect(await harness.all()).toEqual([]);

        await aliceCreates();
        const before = JSON.stringify(await harness.all());
        for (const yaml of [markedYaml, safeYaml().replace('steps:', 'startFromSharedRuns: false\nsteps:')]) {
          await expect(as(world.users.alice).saveUserWorkflowDraft(nsOf(world.users.alice), 'Greeter', { yaml }))
            .rejects.toBeInstanceOf(BadRequestError);
        }
        expect(JSON.stringify(await harness.all())).toBe(before);
      });

      it('ignores the namespace, name and version written in the YAML', async () => {
        await aliceCreates({ yaml: safeYaml().replace('nameSpace: anything', 'nameSpace: core') });
        const result = await alicePublishes();
        expect(result.workflowId).toBe(`${nsOf(world.users.alice)}.Greeter@1.0.0`);
        expect(world.runner.workflows.filter((w) => w.nameSpace === 'core').map((w) => w.name)).toEqual(['Open']);
        const [version] = (await harness.all()).filter((doc) => doc.status === 'published');
        expect(version.yaml).toContain(`nameSpace: ${nsOf(world.users.alice)}`);
        expect(version.trustTier).toBe('restricted');
      });

      it('exposes the trust tier read-only: every user workflow is restricted', async () => {
        await aliceCreates();
        await alicePublishes();
        const entry = registered(`${nsOf(world.users.alice)}.Greeter@1.0.0`);
        expect(entry?.trustTier).toBe('restricted');
        expect(world.runner.built.get(`${nsOf(world.users.alice)}.Greeter@1.0.0`)).toBeDefined();
      });
    });

    it('refuses a namespace a module or the catalog uses', async () => {
      world.runner.workflows.push({ nameSpace: nsOf(world.users.alice), name: 'Squatter', version: '1.0.0', category: 'workflow', component: { id: 'x' } } as any);
      await expect(aliceCreates()).rejects.toThrow(/reserved/);
      expect(await harness.all()).toEqual([]);
    });

    describe('checks', () => {
      it('saves a draft with a privileged step, with its problems, and refuses to publish it', async () => {
        await aliceCreates();
        const ns = nsOf(world.users.alice);
        const saved = await as(world.users.alice).saveUserWorkflowDraft(ns, 'Greeter', { yaml: privilegedYaml });
        expect(saved.yaml).toBe(privilegedYaml);
        expect(saved.problems).toEqual([expect.objectContaining({ code: STEP_NOT_ALLOWED_CODE, stepId: 'shell' })]);

        const before = JSON.stringify(await harness.all());
        const refused = await alicePublishes();
        expect(refused).toMatchObject({ published: false, created: false, version: null, registered: false });
        expect(refused.problems).toEqual(saved.problems);
        expect(JSON.stringify(await harness.all())).toBe(before);
        expect(world.runner.workflows.filter((w) => w.nameSpace === ns)).toEqual([]);
      });

      it('keeps a draft whose YAML does not parse, and reports it', async () => {
        await aliceCreates();
        const saved = await as(world.users.alice).saveUserWorkflowDraft(nsOf(world.users.alice), 'Greeter', { yaml: 'steps: [unclosed' });
        expect(saved.yaml).toBe('steps: [unclosed');
        expect(saved.problems[0].code).toBe(DRAFT_PROBLEM_CODES.YAML_PARSE_ERROR);
        // The declared secrets stay as they were.
        expect(saved.secrets.map((s: any) => s.name)).toEqual(['report.token', 'report.extra']);
      });

      it('shows the owner why the runner refused a version', async () => {
        await aliceCreates();
        const ns = nsOf(world.users.alice);
        // A version published past the service (rules can tighten after a publish).
        const store = world.definitions.getStore();
        await store.saveDraft({ ownerId: world.users.alice._id, name: 'Greeter' }, { yaml: privilegedYaml });
        const { definition } = await store.publish({ ownerId: world.users.alice._id, name: 'Greeter' });
        await world.definitions.registerPublished(definition);

        const read = await as(world.users.alice).getUserWorkflow(ns, 'Greeter');
        expect(read.versions).toEqual([expect.objectContaining({
          version: '1.0.0',
          registration: 'REJECTED',
          problems: [expect.objectContaining({ code: STEP_NOT_ALLOWED_CODE })],
        })]);
      });
    });

    describe('limits for authors who are not workflow administrators', () => {
      it('caps the workflows one user owns in the client', async () => {
        world.setLimits(world.clientA, { maxDefinitionsPerUser: 1 });
        await aliceCreates();
        await expect(aliceCreates({ name: 'Second' })).rejects.toThrow(/limit is 1/);
        expect((await live()).map((doc) => doc.name)).toEqual(['Greeter']);
        // Deleting one frees its place.
        await as(world.users.alice).deleteUserWorkflow(nsOf(world.users.alice), 'Greeter');
        await aliceCreates({ name: 'Second' });
        // A workflow administrator is not limited.
        const admin = as(world.users.wfAdmin);
        await admin.createUserWorkflow({ name: 'One', yaml: safeYaml() });
        await admin.createUserWorkflow({ name: 'Two', yaml: safeYaml() });
      });

      it('refuses a source over the size limit, on create and on save, storing nothing', async () => {
        world.setLimits(world.clientA, { maxSourceBytes: 400 });
        await expect(aliceCreates({ yaml: manyStepsYaml(20) })).rejects.toThrow(/limit is 400/);
        expect(await harness.all()).toEqual([]);
        await aliceCreates();
        const before = JSON.stringify(await harness.all());
        await expect(as(world.users.alice).saveUserWorkflowDraft(nsOf(world.users.alice), 'Greeter', { designer: 'x'.repeat(400) }))
          .rejects.toThrow(/Nothing was saved/);
        expect(JSON.stringify(await harness.all())).toBe(before);
      });

      it('stores a draft over the step limit with a problem, and refuses to publish it', async () => {
        world.setLimits(world.clientA, { maxSteps: 3 });
        const created = await aliceCreates({ yaml: manyStepsYaml(4) });
        expect(created.problems).toEqual([expect.objectContaining({ code: DRAFT_PROBLEM_CODES.TOO_MANY_STEPS })]);
        expect(await alicePublishes()).toMatchObject({ published: false });
        await as(world.users.alice).saveUserWorkflowDraft(nsOf(world.users.alice), 'Greeter', { yaml: manyStepsYaml(3) });
        expect(await alicePublishes()).toMatchObject({ published: true, version: '1.0.0' });
      });

      it('keeps at most the version limit: the oldest version is deleted and retired', async () => {
        world.setLimits(world.clientA, { maxVersionsPerWorkflow: 2 });
        const ns = nsOf(world.users.alice);
        await aliceCreates();
        await alicePublishes();
        for (const message of ['two', 'three']) {
          await as(world.users.alice).saveUserWorkflowDraft(ns, 'Greeter', { yaml: safeYaml(message) });
          await alicePublishes();
        }
        const third = await as(world.users.alice).getUserWorkflow(ns, 'Greeter');
        expect(third.versions.map((v: any) => v.version)).toEqual(['1.0.2', '1.0.1']);
        expect(isRetiredWorkflowEntry(registered(`${ns}.Greeter@1.0.0`) as any)).toBe(true);
        expect(world.auditEvents('workflow_definition.publish').map((e) => e.metadata.removedVersions)).toEqual([[], [], ['1.0.0']]);
        // The version number stays taken.
        await as(world.users.alice).saveUserWorkflowDraft(ns, 'Greeter', { yaml: safeYaml('four') });
        expect(await alicePublishes()).toMatchObject({ version: '1.0.3', removedVersions: ['1.0.1'] });
      });

      it('reads the defaults when the client sets nothing', async () => {
        for (let index = 0; index < 20; index += 1) await aliceCreates({ name: `W${index}` });
        await expect(aliceCreates({ name: 'W20' })).rejects.toThrow(/limit is 20/);
      });
    });

    describe('sharing', () => {
      it('shares with a team: members see, start and may schedule it, but never edit it or read the draft', async () => {
        await aliceCreates();
        await alicePublishes();
        const ns = nsOf(world.users.alice);
        const id = `${ns}.Greeter@1.0.0`;
        const dave = () => as(world.users.dave);
        expect((await dave().getWorkflows({ scope: 'SHARED_WITH_ME' } as any)).workflows).toEqual([]);

        const shared = await as(world.users.alice).setUserWorkflowAccess(ns, 'Greeter', { visibility: 'SHARED', teams: [IDS.T1] });
        expect(shared.access).toMatchObject({ visibility: 'SHARED', teams: [IDS.T1] });
        // No new version: the entry already registered is refreshed.
        expect(shared.versions.map((v: any) => v.version)).toEqual(['1.0.0']);
        expect(registered(id)?.access).toMatchObject({ visibility: 'shared', teams: [IDS.T1] });
        expect(world.auditEvents('workflow_definition.share')).toEqual([expect.objectContaining({
          metadata: expect.objectContaining({
            before: expect.objectContaining({ visibility: 'PRIVATE' }),
            after: expect.objectContaining({ visibility: 'SHARED', teams: [IDS.T1] }),
          }),
        })]);

        const listed = (await dave().getWorkflows({ scope: 'SHARED_WITH_ME' } as any)).workflows;
        expect(listed.map((w: any) => w.nameSpace)).toEqual([ns]);
        expect(await dave().getRegisteredWorkflowPermissions(listed[0])).toEqual(['VIEW', 'EXECUTE', 'SCHEDULE']);
        expect(await dave().getRegisteredWorkflowAccess(listed[0])).toBeNull();
        expect(await as(world.users.alice).getRegisteredWorkflowAccess(listed[0])).toMatchObject({ visibility: 'SHARED', teams: [IDS.T1] });
        expect((await dave().getWorkflowYamlDefinition(ns, 'Greeter')).loadStatus).toBe('SUCCESS');
        await dave().startWorkflow(id, { input: {} } as any);
        expect(world.runner.startWorkflow).toHaveBeenCalledTimes(1);

        // Never the draft, never a change.
        await expect(dave().getUserWorkflow(ns, 'Greeter')).rejects.toBeInstanceOf(RecordNotFoundError);
        await expect(dave().saveUserWorkflowDraft(ns, 'Greeter', { yaml: safeYaml('x') })).rejects.toBeInstanceOf(RecordNotFoundError);
        await expect(dave().publishUserWorkflow(ns, 'Greeter')).rejects.toBeInstanceOf(RecordNotFoundError);
        await expect(dave().setUserWorkflowAccess(ns, 'Greeter', { visibility: 'PRIVATE' })).rejects.toBeInstanceOf(RecordNotFoundError);
        await expect(dave().deleteUserWorkflow(ns, 'Greeter')).rejects.toBeInstanceOf(RecordNotFoundError);

        // Unshared: gone for Dave, at once, without a new version.
        await as(world.users.alice).setUserWorkflowAccess(ns, 'Greeter', { visibility: 'PRIVATE' });
        expect((await dave().getWorkflows({ scope: 'ALL' } as any, { page: 1, limit: 100 })).workflows.map((w: any) => w.nameSpace)).not.toContain(ns);
        await expect(dave().startWorkflow(id, { input: {} } as any)).rejects.toThrow(/not registered/);
        expect(world.runner.startWorkflow).toHaveBeenCalledTimes(1);
      });

      it('refuses what does not exist in the client, and an owner naming groups they are not in', async () => {
        await aliceCreates();
        const ns = nsOf(world.users.alice);
        const share = (access: any) => as(world.users.alice).setUserWorkflowAccess(ns, 'Greeter', access);
        await expect(share({ visibility: 'SHARED', teams: [IDS.TB] })).rejects.toThrow(/team .* not found in this client/);
        await expect(share({ visibility: 'SHARED', teams: [IDS.T2] })).rejects.toThrow(/only with teams you belong to/);
        await expect(share({ visibility: 'SHARED', users: [world.users.eve._id] })).rejects.toThrow(/person .* not found/);
        await expect(share({ visibility: 'SHARED' })).rejects.toThrow(/names at least one/);
        expect(world.auditEvents('workflow_definition.share')).toEqual([]);
        // A workflow administrator may name any team of the client.
        await as(world.users.wfAdmin).setUserWorkflowAccess(ns, 'Greeter', { visibility: 'SHARED', teams: [IDS.T2] });
      });
    });

    describe('the scope and owner filters', () => {
      it('selects mine, shared with me and platform workflows', async () => {
        await aliceCreates();
        await alicePublishes();
        await as(world.users.bob).createUserWorkflow({ name: 'Bobs', yaml: safeYaml() });
        await as(world.users.bob).publishUserWorkflow(nsOf(world.users.bob), 'Bobs');
        await as(world.users.bob).setUserWorkflowAccess(nsOf(world.users.bob), 'Bobs', { visibility: 'SHARED', users: [world.users.alice._id] });

        const names = async (filter: any, user = world.users.alice) =>
          (await as(user).getWorkflows(filter, { page: 1, limit: 100 })).workflows.map((w: any) => `${w.nameSpace}.${w.name}`).sort();
        const alices = `${nsOf(world.users.alice)}.Greeter`;
        const bobs = `${nsOf(world.users.bob)}.Bobs`;
        expect(await names({ scope: 'ALL' })).toEqual([alices, 'core.Open', bobs].sort());
        expect(await names({ scope: 'MINE' })).toEqual([alices]);
        expect(await names({ scope: 'SHARED_WITH_ME' })).toEqual([bobs]);
        expect(await names({ scope: 'PLATFORM' })).toEqual(['core.Open']);
        expect(await names({ ownerId: world.users.bob._id })).toEqual([]);
        expect(await names({ ownerId: world.users.alice._id })).toEqual([alices]);
        // A workflow administrator may filter by any owner.
        expect(await names({ ownerId: world.users.bob._id }, world.users.wfAdmin)).toEqual([bobs]);
        await expect(names({ scope: 'EVERYTHING' })).rejects.toThrow(/Unknown workflow scope/);
      });
    });
  });
}

export { USER_WORKFLOW_PROBLEM_CODES };

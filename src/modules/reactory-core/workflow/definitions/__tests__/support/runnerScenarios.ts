/**
 * Behaviour of `UserWorkflowDefinitions` (WP-31), written once and run twice:
 * against the in-memory model (`UserWorkflowDefinitions.test.ts`, unit pass)
 * and against a real MongoDB (`UserWorkflowDefinitions.mongo.test.ts`,
 * integration pass), the way the definition store's scenarios are.
 *
 * The runner is a stand-in that keeps a registry and builds each entry the
 * way `WorkflowRunner.registerYamlWorkflowOnHost` does (`buildYamlWorkflowClass`
 * with `workflowBuildTier`). The engine-level tests live in
 * `workflow/WorkflowRunner/__tests__/WorkflowRunner.userDefinitions.engine.test.ts`.
 *
 * Every document a scenario writes has an owner and client generated for the
 * run, and assertions look only at those, so a shared database cannot change
 * the outcome.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import type { IWorkflow } from '../../../WorkflowRunner/WorkflowRunner';
import { buildYamlWorkflowClass } from '../../../YamlFlow/YamlFlowBuilder';
import { YamlStepRegistry } from '../../../YamlFlow/steps/registry/YamlStepRegistry';
import { STEP_NOT_ALLOWED_CODE } from '../../../YamlFlow/validators/StepTrustValidator';
import { EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE } from '../../../YamlFlow/validators/ExpressionSafetyValidator';
import { SECRET_REFERENCE_INVALID_CODE } from '../../../YamlFlow/validators/SecretReferenceValidator';
import {
  DEFINITION_SYNC_FULL_PASS_EVERY,
  DEFINITION_SYNC_OVERLAP_MS,
  UserWorkflowDefinitions,
  type IUserDefinitionRunner,
} from '../../UserWorkflowDefinitions';
import { workflowBuildTier } from '../../userWorkflowEntry';
import { USER_WORKFLOW_PROBLEM_CODES } from '../../userWorkflowValidation';
import type { StoreHarness, StoreScope } from './storeScenarios';

const hex = () => new mongoose.Types.ObjectId().toHexString();

/** A registry and engine stand-in with the runner's registration rules. */
export class FakeDefinitionRunner implements IUserDefinitionRunner {
  readonly workflows: IWorkflow[] = [];
  readonly built = new Map<string, any>();
  readonly registry = new YamlStepRegistry();

  getRegisteredWorkflows(): IWorkflow[] {
    return [...this.workflows];
  }

  registerWorkflow(workflow: IWorkflow): void {
    const WorkflowClass = buildYamlWorkflowClass(workflow.props, workflowBuildTier(workflow));
    this.built.set(`${workflow.nameSpace}.${workflow.name}@${workflow.version}`, WorkflowClass);
    this.workflows.push(workflow);
  }

  getStepRegistry() {
    return this.registry;
  }

  entry(id: string): IWorkflow | undefined {
    return this.workflows.find((workflow) => `${workflow.nameSpace}.${workflow.name}@${workflow.version}` === id);
  }
}

/** A minimal workflow of safe steps. The store sets nameSpace, name and version. */
export const safeYaml = (message = 'hello'): string => `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: greet
    type: log
    config:
      message: "${message}"
`;

/** A workflow with a privileged step. */
export const privilegedYaml = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: shell
    type: cli_command
    config:
      command: echo
`;

/** A workflow whose condition calls a function, which the safe evaluator refuses. */
export const refusedExpressionYaml = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: check
    type: condition
    config:
      condition: "inputs.list.push(1) > 0"
      thenSteps:
        - id: yes
          type: log
          config:
            message: yes
`;

/** A workflow that refers to an undeclared secret from a step that cannot take one. */
export const secretYaml = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: leak
    type: log
    config:
      message: "\${secrets.TOKEN_VALUE}"
`;

export const describeUserWorkflowDefinitions = (label: string, getHarness: () => StoreHarness) => {
  describe(label, () => {
    let harness: StoreHarness;
    let tick: number;
    const base = Date.UTC(2026, 11, 12, 9, 0, 0);
    /** A clock the test owns: one second per reading. */
    const clock = () => new Date(base + 1000 * tick++);

    let ownerId: string;
    let otherOwnerId: string;
    let clientId: string;
    let scope: StoreScope;
    const clientKey = 'test-client';

    const loaderFor = (runner: FakeDefinitionRunner, extra: Record<string, unknown> = {}) =>
      new UserWorkflowDefinitions(runner, { model: harness.model, now: clock, syncIntervalMs: 0, catalogRoot: null, ...extra });

    /** Create and publish a workflow through the store. Returns the published record. */
    const publish = async (loader: UserWorkflowDefinitions, name: string, yaml: string, owner = ownerId) => {
      const store = loader.getStore();
      if (!(await store.getDraft({ ownerId: owner, name }))) {
        await store.createDraft({ ownerId: owner, clientId, clientKey, name, yaml });
      } else {
        await store.saveDraft({ ownerId: owner, name }, { yaml });
      }
      return (await store.publish({ ownerId: owner, name })).definition;
    };

    const idOf = (name: string, version: string, owner = ownerId) => `user-${owner}.${name}@${version}`;

    beforeEach(async () => {
      harness = getHarness();
      tick = 0;
      ownerId = hex();
      otherOwnerId = hex();
      clientId = hex();
      scope = { clientIds: [clientId] };
      await harness.reset(scope);
    });

    it('registers every published version at start, and no draft, disabled or deleted one', async () => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      await publish(loader, 'Flow', safeYaml('one'));
      await publish(loader, 'Flow', safeYaml('two'));
      await loader.getStore().createDraft({ ownerId, clientId, clientKey, name: 'DraftOnly', yaml: safeYaml() });
      await publish(loader, 'Disabled', safeYaml());
      await loader.getStore().disable({ ownerId, name: 'Disabled' });
      await publish(loader, 'Deleted', safeYaml());
      await loader.getStore().softDelete({ ownerId, name: 'Deleted' });

      const result = await loader.loadAtStart();
      expect(result?.full).toBe(true);
      const mine = runner.workflows.filter((workflow) => workflow.ownerId === ownerId).map((workflow) => `${workflow.name}@${workflow.version}`);
      expect(mine.sort()).toEqual(['Flow@1.0.0', 'Flow@1.0.1']);
    });

    it('marks each entry with its origin, owner, client and sharing settings', async () => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      const colleague = hex();
      const unit = hex();
      const published = await publish(loader, 'Shared', safeYaml());
      await loader.getStore().setAccess({ ownerId, name: 'Shared' }, { visibility: 'shared', users: [colleague], businessUnits: [unit] });
      await loader.loadAtStart();

      const entry = runner.entry(idOf('Shared', '1.0.0')) as any;
      expect(entry).toMatchObject({
        origin: 'user',
        ownerId,
        clientId,
        clientKey,
        trustTier: 'restricted',
        workflowType: 'YAML',
        definitionId: String(published._id),
        retired: null,
        access: {
          ownerId,
          clients: [clientKey],
          visibility: 'shared',
          users: [colleague],
          businessUnits: [unit],
          roles: [],
          organizations: [],
          teams: [],
        },
      });
      // The source is the store: nothing can copy it into the catalog or read it from disk.
      expect(entry.location).toBeUndefined();
      expect(entry.props.steps[0].type).toBe('log');
    });

    it('builds a user-owned definition restricted, even when the document says trusted', async () => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      const published = await publish(loader, 'Claims', safeYaml());
      await harness.model.updateMany({ _id: published._id }, { $set: { trustTier: 'trusted' } });
      await loader.loadAtStart();

      const id = idOf('Claims', '1.0.0');
      expect(runner.entry(id)?.trustTier).toBe('restricted');
      expect(new (runner.built.get(id))().trustTier).toBe('restricted');
    });

    it.each([
      ['a privileged step', privilegedYaml, STEP_NOT_ALLOWED_CODE],
      ['a refused expression', refusedExpressionYaml, EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE],
      ['an invalid secret reference', secretYaml, SECRET_REFERENCE_INVALID_CODE],
    ])('does not register a definition with %s, and records why', async (_label, yaml, code) => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      await publish(loader, 'Bad', yaml);
      await publish(loader, 'Good', safeYaml());

      const result = await loader.loadAtStart();
      const id = idOf('Bad', '1.0.0');
      expect(runner.entry(id)).toBeUndefined();
      expect(runner.entry(idOf('Good', '1.0.0'))).toBeDefined();
      expect(result?.rejected).toContain(id);

      const rejection = loader.getRejection(`user-${ownerId}`, 'Bad', '1.0.0');
      expect(rejection).toMatchObject({ id, ownerId, clientId, name: 'Bad', version: '1.0.0' });
      expect(rejection?.problems.length).toBeGreaterThan(0);
      expect(rejection?.problems.every((problem) => problem.code === code)).toBe(true);
      expect(loader.listRejections({ ownerId }).map((entry) => entry.id)).toEqual([id]);
      expect(loader.listRejections({ ownerId: otherOwnerId })).toEqual([]);

      // Checked once per document: a later pass does not count it again.
      const again = await loader.sync({ full: true });
      expect(again.rejected).not.toContain(id);
      expect(loader.getRejection(`user-${ownerId}`, 'Bad', '1.0.0')).not.toBeNull();
    });

    it('does not register a document outside its owner\'s namespace', async () => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      const published = await publish(loader, 'Moved', safeYaml());
      await harness.model.updateMany({ _id: published._id }, { $set: { ownerId: new mongoose.Types.ObjectId(otherOwnerId) } });

      await loader.loadAtStart();
      expect(runner.entry(idOf('Moved', '1.0.0'))).toBeUndefined();
      expect(loader.getRejection(`user-${ownerId}`, 'Moved', '1.0.0')?.problems[0].code)
        .toBe(USER_WORKFLOW_PROBLEM_CODES.NOT_A_STORE_DOCUMENT);
    });

    it('never takes an id a platform workflow already holds', async () => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      await publish(loader, 'Taken', safeYaml());
      const platform: IWorkflow = {
        nameSpace: `user-${ownerId}`, name: 'Taken', version: '1.0.0', category: 'catalog', workflowType: 'YAML',
        component: null, location: '/catalog/file.yaml', props: {},
      };
      runner.workflows.push(platform);

      await loader.loadAtStart();
      expect(runner.workflows.filter((workflow) => workflow.name === 'Taken')).toEqual([platform]);
      expect(loader.getRejection(`user-${ownerId}`, 'Taken', '1.0.0')?.problems[0].code)
        .toBe(USER_WORKFLOW_PROBLEM_CODES.ID_TAKEN);
    });

    it('registers a version on the server that published it at once, and on another after a sync pass', async () => {
      const serverA = new FakeDefinitionRunner();
      const serverB = new FakeDefinitionRunner();
      const loaderA = loaderFor(serverA);
      const loaderB = loaderFor(serverB);
      await publish(loaderA, 'Flow', safeYaml('one'));
      await loaderA.loadAtStart();
      await loaderB.loadAtStart();

      const next = await publish(loaderA, 'Flow', safeYaml('two'));
      expect(await loaderA.registerPublished(next)).toEqual({ id: idOf('Flow', '1.0.1'), change: 'registered' });
      expect(serverA.entry(idOf('Flow', '1.0.1'))).toBeDefined();
      expect(serverB.entry(idOf('Flow', '1.0.1'))).toBeUndefined();

      const pass = await loaderB.sync();
      expect(pass.full).toBe(false);
      expect(pass.registered).toContain(idOf('Flow', '1.0.1'));
      expect(serverB.entry(idOf('Flow', '1.0.1'))?.origin).toBe('user');

      // Registering again changes nothing.
      expect((await loaderA.registerPublished(next)).change).toBe('unchanged');
      expect(serverA.workflows.filter((workflow) => workflow.version === '1.0.1' && workflow.ownerId === ownerId)).toHaveLength(1);
    });

    it('carries a disable, an enable and a delete to other servers, keeping the entry marked', async () => {
      const serverA = new FakeDefinitionRunner();
      const serverB = new FakeDefinitionRunner();
      const loaderA = loaderFor(serverA);
      const loaderB = loaderFor(serverB);
      await publish(loaderA, 'Flow', safeYaml());
      await loaderA.loadAtStart();
      await loaderB.loadAtStart();
      const id = idOf('Flow', '1.0.0');

      await loaderA.getStore().disable({ ownerId, name: 'Flow' });
      expect((await loaderA.refreshWorkflow(`user-${ownerId}`, 'Flow')).map((result) => result.change)).toEqual(['retired']);
      expect(serverA.entry(id)?.retired?.reason).toBe('disabled');
      expect(serverB.entry(id)?.retired).toBeFalsy();
      expect((await loaderB.sync()).retired).toContain(id);
      expect(serverB.entry(id)?.retired?.reason).toBe('disabled');

      await loaderA.getStore().enable({ ownerId, name: 'Flow' });
      expect((await loaderB.sync()).restored).toContain(id);
      expect(serverB.entry(id)?.retired).toBeNull();

      await loaderA.getStore().softDelete({ ownerId, name: 'Flow' });
      expect((await loaderB.sync()).retired).toContain(id);
      expect(serverB.entry(id)?.retired?.reason).toBe('deleted');
      // The engine cannot forget a definition, so the entry stays, marked.
      expect(serverB.workflows.filter((workflow) => workflow.ownerId === ownerId)).toHaveLength(1);
    });

    it('carries a change of sharing settings to other servers', async () => {
      const serverA = new FakeDefinitionRunner();
      const serverB = new FakeDefinitionRunner();
      const loaderA = loaderFor(serverA);
      const loaderB = loaderFor(serverB);
      await publish(loaderA, 'Flow', safeYaml());
      await loaderB.loadAtStart();
      expect(serverB.entry(idOf('Flow', '1.0.0'))?.access?.visibility).toBe('private');

      const colleague = hex();
      await loaderA.getStore().setAccess({ ownerId, name: 'Flow' }, { visibility: 'shared', users: [colleague] });
      expect((await loaderB.sync()).updated).toContain(idOf('Flow', '1.0.0'));
      expect(serverB.entry(idOf('Flow', '1.0.0'))?.access).toMatchObject({ visibility: 'shared', users: [colleague] });
    });

    it('catches on a full pass a change the incremental pass cannot see', async () => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      const published = await publish(loader, 'Flow', safeYaml());
      await loader.loadAtStart();
      const id = idOf('Flow', '1.0.0');

      // Disabled by a server whose clock is far behind: older than the overlap.
      const stale = new Date(base - DEFINITION_SYNC_OVERLAP_MS - 60_000);
      await harness.model.updateMany({ _id: published._id }, { $set: { status: 'disabled', updatedAt: stale } });

      for (let pass = 1; pass < DEFINITION_SYNC_FULL_PASS_EVERY; pass += 1) {
        const result = await loader.sync();
        expect(result.full).toBe(false);
        expect(runner.entry(id)?.retired).toBeFalsy();
      }
      const full = await loader.sync();
      expect(full.full).toBe(true);
      expect(full.retired).toContain(id);
      expect(runner.entry(id)?.retired?.reason).toBe('disabled');
    });

    it('drops a rejection once the version is no longer published', async () => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      await publish(loader, 'Bad', privilegedYaml);
      await loader.loadAtStart();
      expect(loader.getRejection(`user-${ownerId}`, 'Bad', '1.0.0')).not.toBeNull();

      await loader.getStore().disable({ ownerId, name: 'Bad' });
      await loader.sync();
      expect(loader.getRejection(`user-${ownerId}`, 'Bad', '1.0.0')).toBeNull();
    });

    it('reserves the namespaces of platform workflows and catalog folders, never a user namespace', async () => {
      const catalog = fs.mkdtempSync(path.join(os.tmpdir(), 'wp31-catalog-'));
      try {
        fs.mkdirSync(path.join(catalog, 'team'));
        // A user namespace belongs to the definition store, even as a catalog folder.
        fs.mkdirSync(path.join(catalog, `user-${otherOwnerId}`));
        fs.writeFileSync(path.join(catalog, 'not-a-folder.yaml'), '');
        const runner = new FakeDefinitionRunner();
        const loader = loaderFor(runner, { catalogRoot: catalog });
        runner.workflows.push({
          nameSpace: 'core', name: 'Platform', version: '1.0.0', category: 'workflow', component: null, workflowType: 'YAML', props: {},
        });

        await publish(loader, 'Mine', safeYaml());
        await loader.loadAtStart();
        expect(runner.entry(idOf('Mine', '1.0.0'))).toBeDefined();

        const reserved = loader.reservedNamespaces();
        expect(reserved).toEqual(expect.arrayContaining(['core', 'team']));
        expect(reserved).not.toContain(`user-${ownerId}`);
        expect(reserved).not.toContain(`user-${otherOwnerId}`);
        expect(reserved).not.toContain('not-a-folder.yaml');

        // The owner keeps writing to their namespace after it is registered,
        // and so does the other owner, whatever the catalog folder says.
        await expect(publish(loader, 'Mine', safeYaml('again'))).resolves.toMatchObject({ version: '1.0.1' });
        await expect(loader.getStore().createDraft({ ownerId: otherOwnerId, clientId, clientKey, name: 'X', yaml: safeYaml() }))
          .resolves.toMatchObject({ nameSpace: `user-${otherOwnerId}`, name: 'X' });
      } finally {
        // `rmSync` is missing from the @types/node this repository pins.
        (fs as any).rmSync(catalog, { recursive: true, force: true });
      }
    });

    it('reads the published version back for the definition view, and nothing once it is disabled', async () => {
      const runner = new FakeDefinitionRunner();
      const loader = loaderFor(runner);
      await publish(loader, 'Flow', safeYaml('read me'));
      const read = await loader.readPublished(`user-${ownerId}`, 'Flow', '1.0.0');
      expect(read?.yaml).toContain('read me');
      expect(read?.version).toBe('1.0.0');

      await loader.getStore().disable({ ownerId, name: 'Flow' });
      expect(await loader.readPublished(`user-${ownerId}`, 'Flow', '1.0.0')).toBeNull();
    });
  });
};

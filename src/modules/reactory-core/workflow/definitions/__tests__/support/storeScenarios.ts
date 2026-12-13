/**
 * Behaviour of `WorkflowDefinitionStore`, written once and run twice:
 * against the in-memory model (`WorkflowDefinitionStore.test.ts`, unit pass)
 * and against a real MongoDB (`WorkflowDefinitionStore.mongo.test.ts`,
 * integration pass). The second run is what shows the in-memory model behaves
 * like MongoDB for every query the store makes.
 */
import mongoose from 'mongoose';
import YAML from 'yaml';
import type { IWorkflowDefinitionAccess } from '../../../../models/WorkflowDefinition';
import {
  WorkflowDefinitionStore,
  WorkflowDefinitionStoreError,
  WorkflowDefinitionStoreOptions,
  WorkflowDefinitionRecord,
} from '../../WorkflowDefinitionStore';

/**
 * Every document a scenario writes belongs to one of these clients, which are
 * random per run. A harness on a real database cleans up by them, so it never
 * touches documents it did not write.
 */
export interface StoreScope {
  clientIds: string[];
}

export interface StoreHarness {
  /** The model the store under test should use. */
  model: any;
  /** Remove the scope's documents. Called before each test. */
  reset(scope: StoreScope): Promise<void>;
  /** The scope's documents, deleted ones included. */
  documents(scope: StoreScope): Promise<Record<string, any>[]>;
}

const hex = () => new mongoose.Types.ObjectId().toHexString();

/** A minimal valid workflow. The store overwrites nameSpace, name and version. */
export const workflowYaml = (
  options: { message?: string; nameSpace?: string; version?: string; name?: string; comment?: string } = {},
): string => `${options.comment ?? ''}nameSpace: ${options.nameSpace ?? 'user'}
name: ${options.name ?? 'name-in-yaml'}
version: ${options.version ?? '1.0.0'}
description: A test workflow
steps:
  - id: greet
    type: log
    config:
      message: "${options.message ?? 'hello'}"
`;

const expectStoreError = async (promise: Promise<unknown>, code: string) => {
  await expect(promise).rejects.toBeInstanceOf(WorkflowDefinitionStoreError);
  await expect(promise).rejects.toMatchObject({ code });
};

/** A comparable snapshot of the immutable part of a version. */
const frozen = (doc: WorkflowDefinitionRecord | null) =>
  doc && {
    id: String(doc._id),
    version: doc.version,
    yaml: doc.yaml,
    designer: doc.designer,
    contentHash: doc.contentHash,
    status: doc.status,
    updatedAt: new Date(doc.updatedAt).getTime(),
  };

export const describeWorkflowDefinitionStore = (label: string, getHarness: () => StoreHarness) => {
  describe(label, () => {
    let harness: StoreHarness;
    let tick: number;
    const clock = () => new Date(Date.UTC(2026, 11, 4, 9, 0, tick++));

    const ownerId = hex();
    const otherOwnerId = hex();
    const clientId = hex();
    const otherClientId = hex();
    const clientKey = 'test-client';
    const nameSpace = `user-${ownerId}`;
    const scope: StoreScope = { clientIds: [clientId, otherClientId] };

    const makeStore = (options: Partial<WorkflowDefinitionStoreOptions> = {}) =>
      new WorkflowDefinitionStore({ model: harness.model, now: clock, reservedNamespaces: ['core', 'reactory-dev'], ...options });

    const createDraft = (store: WorkflowDefinitionStore, name: string, extra: Record<string, unknown> = {}) =>
      store.createDraft({ ownerId, clientId, clientKey, name, yaml: workflowYaml(), ...extra });

    beforeEach(async () => {
      harness = getHarness();
      tick = 0;
      await harness.reset(scope);
    });

    describe('namespace', () => {
      it('assigns user-<ownerId> to a new workflow', async () => {
        const store = makeStore();
        const draft = await createDraft(store, 'greeter');

        expect(draft.nameSpace).toBe(nameSpace);
        expect(WorkflowDefinitionStore.namespaceFor(ownerId)).toBe(nameSpace);
        expect(WorkflowDefinitionStore.namespaceFor(new mongoose.Types.ObjectId(ownerId))).toBe(nameSpace);
        expect(draft.nameSpace).not.toContain('.');
      });

      it('ignores a namespace passed by the caller or written in the YAML', async () => {
        const store = makeStore();
        await store.createDraft({
          ownerId,
          clientId,
          clientKey,
          name: 'greeter',
          yaml: workflowYaml({ nameSpace: 'core', name: 'something-else' }),
          // Not part of the input type: a caller passing it anyway gets no effect.
          nameSpace: 'core',
        } as any);
        const { definition } = await store.publish({ ownerId, name: 'greeter' });

        const stored = YAML.parse(definition.yaml);
        expect(definition.nameSpace).toBe(nameSpace);
        expect(stored.nameSpace).toBe(nameSpace);
        expect(stored.name).toBe('greeter');
        expect(await store.getByName('core', 'greeter')).toBeNull();
        expect((await harness.documents(scope)).every((doc) => doc.nameSpace === nameSpace)).toBe(true);
      });

      it('refuses to write to a reserved namespace, compared without case', async () => {
        const store = makeStore({ reservedNamespaces: ['core', nameSpace.toUpperCase()] });

        await expectStoreError(createDraft(store, 'greeter'), 'RESERVED_NAMESPACE');
        expect(await harness.documents(scope)).toHaveLength(0);
      });

      it('reads the reserved list on every write, so namespaces reserved later are refused too', async () => {
        const reserved = new Set<string>(['core']);
        const store = makeStore({ reservedNamespaces: async () => reserved });
        await createDraft(store, 'greeter');

        reserved.add(nameSpace);

        await expectStoreError(store.saveDraft({ ownerId, name: 'greeter' }, { title: 'x' }), 'RESERVED_NAMESPACE');
        await expectStoreError(store.publish({ ownerId, name: 'greeter' }), 'RESERVED_NAMESPACE');
        await expectStoreError(store.setAccess({ ownerId, name: 'greeter' }, { visibility: 'shared' }), 'RESERVED_NAMESPACE');
        await expectStoreError(store.disable({ ownerId, name: 'greeter' }), 'RESERVED_NAMESPACE');
        await expectStoreError(store.softDelete({ ownerId, name: 'greeter' }), 'RESERVED_NAMESPACE');
        // Reads are not writes.
        expect(await store.getDraft({ ownerId, name: 'greeter' })).not.toBeNull();
      });

      it.each([
        ['a dotted id', 'abc.def'],
        ['an empty id', ''],
        ['a non-ObjectId', 'not-an-object-id-at-all!'],
      ])('refuses %s as the owner', async (_label, badOwner) => {
        const store = makeStore();
        await expectStoreError(
          store.createDraft({ ownerId: badOwner, clientId, clientKey, name: 'greeter', yaml: workflowYaml() }),
          'INVALID_OWNER',
        );
      });
    });

    describe('name', () => {
      it.each(['greeter', 'G', 'my-flow_2', 'Flow-V2'])('accepts %p', async (name) => {
        const store = makeStore();
        await expect(createDraft(store, name)).resolves.toMatchObject({ name });
      });

      it.each(['', '1flow', '-flow', '_flow', 'my.flow', 'my flow', 'flow/x', 'flöw', 'flow@1.0.0'])(
        'refuses %p',
        async (name) => {
          const store = makeStore();
          await expectStoreError(createDraft(store, name), 'INVALID_NAME');
        },
      );

      it('refuses a second workflow with the same name', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await expectStoreError(createDraft(store, 'greeter'), 'NAME_TAKEN');
      });

      it('lets two owners use the same name', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        const other = await store.createDraft({ ownerId: otherOwnerId, clientId, clientKey, name: 'greeter', yaml: workflowYaml() });
        expect(other.nameSpace).toBe(`user-${otherOwnerId}`);
      });
    });

    describe('drafts', () => {
      it('creates a private, restricted draft with no version', async () => {
        const store = makeStore();
        const draft = await createDraft(store, 'greeter', { tags: ['ops', 'ops', ' daily '] });

        expect(draft).toMatchObject({
          name: 'greeter',
          version: null,
          status: 'draft',
          trustTier: 'restricted',
          title: 'greeter',
          clientKey,
          tags: ['ops', 'daily'],
          deletedAt: null,
        });
        expect(String(draft.ownerId)).toBe(ownerId);
        expect(String(draft.clientId)).toBe(clientId);
        expect(String(draft.updatedBy)).toBe(ownerId);
        expect(draft.access).toMatchObject({ ownerId, clients: [clientKey], visibility: 'private', users: [], teams: [] });
        expect(draft.contentHash).toMatch(/^[0-9a-f]{64}$/);
      });

      it('accepts a draft whose YAML does not parse, with no content hash', async () => {
        const store = makeStore();
        const draft = await createDraft(store, 'greeter', { yaml: 'steps: [unclosed' });
        expect(draft.contentHash).toBeNull();
      });

      it('saving the draft leaves the published version untouched', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        const { definition: published } = await store.publish({ ownerId, name: 'greeter' });
        const before = frozen(await store.getByName(nameSpace, 'greeter'));

        const draft = await store.saveDraft(
          { ownerId, name: 'greeter' },
          { yaml: workflowYaml({ message: 'changed' }), designer: 'layout: v2', title: 'Greeter v2' },
        );

        expect(draft.yaml).toContain('changed');
        expect(draft.designer).toBe('layout: v2');
        expect(draft.contentHash).not.toBe(published.contentHash);
        expect(frozen(await store.getByName(nameSpace, 'greeter'))).toEqual(before);
        expect((await store.getByName(nameSpace, 'greeter'))?.title).toBe('greeter');
        expect(await store.listByOwner(ownerId)).toHaveLength(2);
      });

      it('fails to save a draft that does not exist', async () => {
        const store = makeStore();
        await expectStoreError(store.saveDraft({ ownerId, name: 'missing' }, { title: 'x' }), 'NOT_FOUND');
      });
    });

    describe('publish', () => {
      it('publishes the first version as 1.0.0 and stamps the YAML from the document', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter', { yaml: workflowYaml({ version: '7.7.7', comment: '# kept\n' }) });

        const result = await store.publish({ ownerId, name: 'greeter' });

        expect(result.created).toBe(true);
        expect(result.definition).toMatchObject({ nameSpace, name: 'greeter', version: '1.0.0', status: 'published' });
        expect(YAML.parse(result.definition.yaml)).toMatchObject({ nameSpace, name: 'greeter', version: '1.0.0' });
        expect(result.definition.yaml).toContain('# kept');
        // The draft stays a draft.
        expect(await store.getDraft({ ownerId, name: 'greeter' })).toMatchObject({ status: 'draft', version: null });
      });

      it('creates a new immutable version with the patch number bumped', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        const { definition: first } = await store.publish({ ownerId, name: 'greeter' });
        const firstSnapshot = frozen(first);

        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'second' }) });
        const { definition: second, created } = await store.publish({ ownerId, name: 'greeter' });

        expect(created).toBe(true);
        expect(second.version).toBe('1.0.1');
        expect(String(second._id)).not.toBe(String(first._id));
        expect(YAML.parse(second.yaml).version).toBe('1.0.1');
        expect(frozen(await store.getByName(nameSpace, 'greeter', '1.0.0'))).toEqual(firstSnapshot);
        expect((await store.getByName(nameSpace, 'greeter'))?.version).toBe('1.0.1');
      });

      it('uses a higher version the caller asks for, and bumps from it afterwards', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await store.publish({ ownerId, name: 'greeter' });
        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'two' }) });

        const { definition } = await store.publish({ ownerId, name: 'greeter' }, { version: '2.0.0' });
        expect(definition.version).toBe('2.0.0');

        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'three' }) });
        expect((await store.publish({ ownerId, name: 'greeter' })).definition.version).toBe('2.0.1');
      });

      it('refuses a requested version that is not higher than every existing one, or is malformed', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await store.publish({ ownerId, name: 'greeter' }, { version: '1.2.0' });
        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'next' }) });

        await expectStoreError(store.publish({ ownerId, name: 'greeter' }, { version: '1.2.0' }), 'VERSION_NOT_HIGHER');
        await expectStoreError(store.publish({ ownerId, name: 'greeter' }, { version: '1.1.9' }), 'VERSION_NOT_HIGHER');
        await expectStoreError(store.publish({ ownerId, name: 'greeter' }, { version: '01.2.00' }), 'VERSION_NOT_HIGHER');
        await expectStoreError(store.publish({ ownerId, name: 'greeter' }, { version: '1.3' }), 'INVALID_VERSION');
        await expectStoreError(store.publish({ ownerId, name: 'greeter' }, { version: 'v1.3.0' }), 'INVALID_VERSION');
        expect(await store.listByOwner(ownerId, { status: 'published' })).toHaveLength(1);
      });

      it('does nothing when the content equals the newest published version', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        const { definition: first } = await store.publish({ ownerId, name: 'greeter' });

        const again = await store.publish({ ownerId, name: 'greeter' });
        expect(again.created).toBe(false);
        expect(String(again.definition._id)).toBe(String(first._id));

        // Comments, layout, key order and the YAML's own version are not content.
        await store.saveDraft(
          { ownerId, name: 'greeter' },
          {
            yaml: `# a comment\nversion: 9.9.9\nsteps:\n  - type: log\n    id: greet\n    config: { message: "hello" }\ndescription: A test workflow\nname: x\nnameSpace: y\n`,
            designer: 'moved boxes around',
          },
        );
        const cosmetic = await store.publish({ ownerId, name: 'greeter' });
        expect(cosmetic.created).toBe(false);
        expect(String(cosmetic.definition._id)).toBe(String(first._id));

        expect(await store.listByOwner(ownerId, { status: 'published' })).toHaveLength(1);
      });

      it('refuses a draft that is not a valid workflow definition and writes nothing', async () => {
        const store = makeStore();
        await createDraft(store, 'broken', { yaml: 'steps: [unclosed' });
        await createDraft(store, 'listy', { yaml: '- just\n- a list\n' });
        await createDraft(store, 'stepless', { yaml: 'nameSpace: user\nname: x\nversion: 1.0.0\ndescription: no steps\n' });
        await createDraft(store, 'unknown-step', {
          yaml: workflowYaml().replace('type: log', 'type: not_a_step'),
        });

        for (const name of ['broken', 'listy', 'stepless', 'unknown-step']) {
          const attempt = store.publish({ ownerId, name });
          await expectStoreError(attempt, 'INVALID_DEFINITION');
          const error = await attempt.catch((caught: WorkflowDefinitionStoreError) => caught);
          expect((error as WorkflowDefinitionStoreError).errors.length).toBeGreaterThan(0);
        }
        expect(await store.listByOwner(ownerId, { status: 'published' })).toHaveLength(0);
      });

      it('never reuses a version number, counting disabled and deleted versions', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await store.publish({ ownerId, name: 'greeter' });
        await store.disable({ ownerId, name: 'greeter' });
        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'after disable' }) });
        expect((await store.publish({ ownerId, name: 'greeter' })).definition.version).toBe('1.0.1');

        await store.softDelete({ ownerId, name: 'greeter' });
        await createDraft(store, 'greeter', { yaml: workflowYaml({ message: 'reborn' }) });
        expect((await store.publish({ ownerId, name: 'greeter' })).definition.version).toBe('1.0.2');
      });

      it('reports a version taken by a concurrent publish as a conflict', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await store.publish({ ownerId, name: 'greeter' });
        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'race' }) });

        // A model whose version listing misses the existing 1.0.0, as a
        // concurrent publish would make it. The unique index catches it.
        const model = harness.model;
        const racing = new Proxy(model, {
          get(target, property) {
            if (property === 'find') {
              return (filter: Record<string, unknown>) =>
                filter && 'status' in filter && (filter.status as any)?.$ne === 'draft'
                  ? target.find({ nameSpace: '__nothing__' })
                  : target.find(filter);
            }
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const racingStore = new WorkflowDefinitionStore({ model: racing, now: clock });

        await expectStoreError(racingStore.publish({ ownerId, name: 'greeter' }), 'VERSION_CONFLICT');
        expect(await store.listByOwner(ownerId, { status: 'published' })).toHaveLength(1);
      });
    });

    describe('unique index', () => {
      it('refuses a second document with the same nameSpace, name and version, drafts included', async () => {
        const fields = {
          nameSpace,
          name: 'direct',
          version: '1.0.0',
          status: 'published',
          yaml: workflowYaml(),
          ownerId,
          clientId,
          clientKey,
        };
        await harness.model.create(fields);
        await expect(harness.model.create(fields)).rejects.toMatchObject({ code: 11000 });
        await expect(harness.model.create({ ...fields, version: '1.0.1' })).resolves.toBeDefined();

        const draft = { ...fields, version: null as string | null, status: 'draft' };
        await harness.model.create(draft);
        await expect(harness.model.create(draft)).rejects.toMatchObject({ code: 11000 });
        await expect(harness.model.create({ ...draft, name: 'other' })).resolves.toBeDefined();
      });
    });

    describe('lookup by nameSpace and name', () => {
      const publishAs = async (store: WorkflowDefinitionStore, version: string, message: string) => {
        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message }) });
        return store.publish({ ownerId, name: 'greeter' }, { version });
      };

      it('compares versions number by number: 1.10.0 is newer than 1.9.0', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await publishAs(store, '1.9.0', 'nine');
        await publishAs(store, '1.10.0', 'ten');

        expect((await store.getByName(nameSpace, 'greeter'))?.version).toBe('1.10.0');
        expect((await store.getByName(nameSpace, 'greeter', '1.9.0'))?.version).toBe('1.9.0');

        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'eleven' }) });
        expect((await store.publish({ ownerId, name: 'greeter' })).definition.version).toBe('1.10.1');
      });

      it('skips disabled versions and returns them again once enabled', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await publishAs(store, '1.9.0', 'nine');
        await publishAs(store, '1.10.0', 'ten');

        expect(await store.disable({ ownerId, name: 'greeter' }, { version: '1.10.0' })).toBe(1);
        expect((await store.getByName(nameSpace, 'greeter'))?.version).toBe('1.9.0');
        expect(await store.getByName(nameSpace, 'greeter', '1.10.0')).toBeNull();

        expect(await store.enable({ ownerId, name: 'greeter' }, { version: '1.10.0' })).toBe(1);
        expect((await store.getByName(nameSpace, 'greeter'))?.version).toBe('1.10.0');

        expect(await store.disable({ ownerId, name: 'greeter' })).toBe(2);
        expect(await store.getByName(nameSpace, 'greeter')).toBeNull();
        await expectStoreError(store.disable({ ownerId, name: 'greeter' }, { version: '3.0.0' }), 'NOT_FOUND');
      });

      it('never returns a draft', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        expect(await store.getByName(nameSpace, 'greeter')).toBeNull();
        expect(await store.getByName(nameSpace, 'missing')).toBeNull();
        expect(await store.getByName(nameSpace, 'greeter', 'not-a-version')).toBeNull();
      });
    });

    describe('access block', () => {
      it('sets the block on the draft and every version; owner and client stay the store\'s', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await store.publish({ ownerId, name: 'greeter' });
        const colleague = hex();
        const businessUnit = hex();

        const draft = await store.setAccess(
          { ownerId, name: 'greeter' },
          {
            visibility: 'shared',
            businessUnits: [businessUnit],
            users: [colleague, colleague.toUpperCase(), new mongoose.Types.ObjectId(colleague)],
            roles: [' USER ', 'USER'],
            // Not settable: the store writes these from the workflow.
            ownerId: otherOwnerId,
            clients: ['another-client'],
          } as any,
        );

        const expected: IWorkflowDefinitionAccess = {
          ownerId,
          clients: [clientKey],
          visibility: 'shared',
          roles: ['USER'],
          organizations: [],
          businessUnits: [businessUnit],
          users: [colleague],
          teams: [],
        };
        expect(draft.access).toEqual(expected);
        expect((await store.getByName(nameSpace, 'greeter'))?.access).toEqual(expected);

        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'v2' }) });
        expect((await store.publish({ ownerId, name: 'greeter' })).definition.access).toEqual(expected);

        const shared = await store.listByClient(clientId, { visibility: 'shared' });
        expect(shared).toHaveLength(3);
      });

      it('refuses a block with an unknown visibility or ids that are not ObjectIds', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await expectStoreError(store.setAccess({ ownerId, name: 'greeter' }, { visibility: 'public' } as any), 'INVALID_ACCESS');
        await expectStoreError(
          store.setAccess({ ownerId, name: 'greeter' }, { visibility: 'shared', users: ['someone@example.com'] }),
          'INVALID_ACCESS',
        );
        expect((await store.getDraft({ ownerId, name: 'greeter' }))?.access.visibility).toBe('private');
      });
    });

    describe('soft delete', () => {
      it('marks the draft and every version deleted and hides them from reads', async () => {
        const store = makeStore();
        const draft = await createDraft(store, 'greeter');
        const { definition } = await store.publish({ ownerId, name: 'greeter' });

        expect(await store.softDelete({ ownerId, name: 'greeter' })).toBe(2);

        const stored = await harness.documents(scope);
        expect(stored).toHaveLength(2);
        expect(stored.every((doc) => doc.deletedAt instanceof Date)).toBe(true);
        expect(await store.getByName(nameSpace, 'greeter')).toBeNull();
        expect(await store.getDraft({ ownerId, name: 'greeter' })).toBeNull();
        expect(await store.getById(definition._id)).toBeNull();
        expect(await store.getById(definition._id, { includeDeleted: true })).not.toBeNull();
        expect(await store.listByOwner(ownerId)).toHaveLength(0);
        expect(await store.listByOwner(ownerId, { includeDeleted: true })).toHaveLength(2);
        expect(await store.listByClient(clientId)).toHaveLength(0);

        await expectStoreError(store.softDelete({ ownerId, name: 'greeter' }), 'NOT_FOUND');
        await expectStoreError(store.saveDraft({ ownerId, name: 'greeter' }, { title: 'x' }), 'NOT_FOUND');
        await expectStoreError(store.publish({ ownerId, name: 'greeter' }), 'NOT_FOUND');

        // The name can be used again: the old draft document is reused, reset.
        const reborn = await createDraft(store, 'greeter', { yaml: workflowYaml({ message: 'reborn' }) });
        expect(String(reborn._id)).toBe(String(draft._id));
        expect(reborn).toMatchObject({ deletedAt: null, status: 'draft', version: null });
        expect(reborn.access.visibility).toBe('private');
      });

      it('deletes one version, leaving the draft and the other versions, and never reuses its number', async () => {
        const store = makeStore();
        await createDraft(store, 'greeter');
        await store.publish({ ownerId, name: 'greeter' });
        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'second' }) });
        await store.publish({ ownerId, name: 'greeter' });
        await store.disable({ ownerId, name: 'greeter' }, { version: '1.0.1' });

        expect(await store.softDeleteVersion({ ownerId, name: 'greeter' }, '1.0.0')).toBe(1);
        expect(await store.softDeleteVersion({ ownerId, name: 'greeter' }, '1.0.0')).toBe(0);
        // A disabled version can be deleted too; the draft never is.
        expect(await store.softDeleteVersion({ ownerId, name: 'greeter' }, '01.0.1')).toBe(1);
        await expectStoreError(store.softDeleteVersion({ ownerId, name: 'greeter' }, 'latest'), 'INVALID_VERSION');

        const stored = await harness.documents(scope);
        expect(stored.filter((doc) => !doc.deletedAt).map((doc) => doc.status)).toEqual(['draft']);
        expect(await store.getByName(nameSpace, 'greeter', '1.0.0')).toBeNull();
        expect(await store.getDraft({ ownerId, name: 'greeter' })).not.toBeNull();

        await store.saveDraft({ ownerId, name: 'greeter' }, { yaml: workflowYaml({ message: 'third' }) });
        expect((await store.publish({ ownerId, name: 'greeter' })).definition.version).toBe('1.0.2');
      });
    });

    describe('listing', () => {
      it('lists a client\'s documents with simple filters and paging', async () => {
        const store = makeStore();
        await createDraft(store, 'alpha', { tags: ['daily'] });
        await createDraft(store, 'beta');
        await store.publish({ ownerId, name: 'alpha' });
        await store.createDraft({ ownerId: otherOwnerId, clientId, clientKey, name: 'gamma', yaml: workflowYaml() });
        await store.createDraft({ ownerId: hex(), clientId: otherClientId, clientKey: 'other', name: 'delta', yaml: workflowYaml() });
        await store.softDelete({ ownerId, name: 'beta' });

        const all = await store.listByClient(clientId);
        expect(all.map((doc) => `${doc.name}:${doc.status}`).sort()).toEqual(['alpha:draft', 'alpha:published', 'gamma:draft']);

        expect(await store.listByClient(clientId, { status: 'published' })).toHaveLength(1);
        expect(await store.listByClient(clientId, { status: ['draft', 'published'] })).toHaveLength(3);
        expect(await store.listByClient(clientId, { ownerId: otherOwnerId })).toHaveLength(1);
        expect(await store.listByClient(clientId, { tag: 'daily' })).toHaveLength(2);
        expect(await store.listByClient(clientId, { visibility: 'private' })).toHaveLength(3);
        expect(await store.listByClient(clientId, { name: 'alpha', nameSpace })).toHaveLength(2);
        expect(await store.listByClient(clientId, { limit: 2 })).toHaveLength(2);
        expect(await store.listByClient(clientId, { skip: 2 })).toHaveLength(1);
        expect(await store.listByClient(otherClientId)).toHaveLength(1);
      });

      it('lists an owner\'s documents', async () => {
        const store = makeStore();
        await createDraft(store, 'alpha');
        await store.publish({ ownerId, name: 'alpha' });
        await createDraft(store, 'beta');

        expect((await store.listByOwner(ownerId)).map((doc) => doc.name)).toEqual(['alpha', 'alpha', 'beta']);
        expect(await store.listByOwner(ownerId, { name: 'beta' })).toHaveLength(1);
        expect(await store.listByOwner(ownerId, { status: 'draft' })).toHaveLength(2);
        expect(await store.listByOwner(otherOwnerId)).toHaveLength(0);
      });
    });
  });
};

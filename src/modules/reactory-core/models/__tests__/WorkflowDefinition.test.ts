import mongoose from 'mongoose';
import WorkflowDefinition, {
  WORKFLOW_DEFINITION_ACCESS_LISTS,
  WORKFLOW_DEFINITION_STATUSES,
  WORKFLOW_DEFINITION_TRUST_TIERS,
} from '../WorkflowDefinition';
import { ModelDefinitions } from '../index';

const objectId = (): mongoose.Types.ObjectId => new mongoose.Types.ObjectId();

type SchemaIndex = [Record<string, 1 | -1>, { unique?: boolean }];

/** See OrganizationModels.test.ts: a JSON round-trip gives the runtime tuple shape. */
const schemaIndexes = <T>(model: mongoose.Model<T>): SchemaIndex[] =>
  JSON.parse(JSON.stringify(model.schema.indexes()));

const indexFor = <T>(model: mongoose.Model<T>, fields: Record<string, 1 | -1>) => {
  const wanted = JSON.stringify(fields);
  return schemaIndexes(model).find(([indexFields]) => JSON.stringify(indexFields) === wanted);
};

const base = () => ({
  nameSpace: 'user-64b000000000000000000001',
  name: 'greeter',
  ownerId: objectId(),
  clientId: objectId(),
  clientKey: 'test-client',
});

describe('WorkflowDefinition model (WP-30)', () => {
  it('stores in reactory_workflow_definitions and is registered with the core models', () => {
    expect(WorkflowDefinition.collection.collectionName).toBe('reactory_workflow_definitions');
    const definition = ModelDefinitions.find((entry) => entry.name === 'WorkflowDefinition');
    expect(definition).toBeDefined();
    expect(definition?.nameSpace).toBe('core');
    expect(definition?.component).toBe(WorkflowDefinition);
  });

  it('defaults a new document to a private, restricted draft with no version', () => {
    const doc = new WorkflowDefinition(base());

    expect(doc.validateSync()).toBeUndefined();
    expect(doc.get('status')).toBe('draft');
    expect(doc.get('version')).toBeNull();
    expect(doc.get('trustTier')).toBe('restricted');
    expect(doc.get('deletedAt')).toBeNull();
    expect(doc.get('tags')).toEqual([]);
    expect(doc.get('secrets')).toEqual([]);
    expect(doc.toObject().access).toEqual({
      ownerId: null,
      clients: [],
      visibility: 'private',
      roles: [],
      organizations: [],
      businessUnits: [],
      users: [],
      teams: [],
    });

    expect(WORKFLOW_DEFINITION_STATUSES).toEqual(['draft', 'published', 'disabled']);
    expect(WORKFLOW_DEFINITION_TRUST_TIERS).toEqual(['restricted', 'trusted']);
  });

  it('round-trips every field from section 3.3', () => {
    const updatedBy = objectId();
    const doc = new WorkflowDefinition({
      ...base(),
      version: '1.2.3',
      status: 'published',
      title: 'Greeter',
      description: 'Says hello',
      tags: ['ops'],
      yaml: 'nameSpace: x\n',
      designer: 'layout: {}\n',
      contentHash: 'abc',
      trustTier: 'trusted',
      secrets: [{ name: 'API_TOKEN', description: 'Service token' }],
      access: {
        ownerId: 'owner',
        clients: ['test-client'],
        visibility: 'shared',
        roles: ['USER'],
        organizations: ['org'],
        businessUnits: ['bu'],
        users: ['u1'],
        teams: ['t1'],
      },
      updatedBy,
      deletedAt: new Date(0),
    });

    expect(doc.validateSync()).toBeUndefined();
    const plain = JSON.parse(JSON.stringify(doc.toObject()));
    expect(plain).toMatchObject({
      version: '1.2.3',
      status: 'published',
      title: 'Greeter',
      contentHash: 'abc',
      trustTier: 'trusted',
      secrets: [{ name: 'API_TOKEN', description: 'Service token', required: true }],
      access: { visibility: 'shared', users: ['u1'], teams: ['t1'], businessUnits: ['bu'] },
    });
    expect(String(plain.updatedBy)).toBe(String(updatedBy));
    expect(plain.createdAt).toBeDefined();
    expect(plain.updatedAt).toBeDefined();
  });

  it('requires a draft to have no version and every other document to have MAJOR.MINOR.PATCH', () => {
    expect(new WorkflowDefinition({ ...base(), status: 'draft', version: '1.0.0' }).validateSync()?.errors.version).toBeDefined();
    expect(new WorkflowDefinition({ ...base(), status: 'published' }).validateSync()?.errors.version).toBeDefined();
    expect(new WorkflowDefinition({ ...base(), status: 'published', version: '1.0' }).validateSync()?.errors.version).toBeDefined();
    expect(new WorkflowDefinition({ ...base(), status: 'disabled', version: '1.0.0' }).validateSync()).toBeUndefined();
  });

  it('requires an owner, a client and a known status, visibility and trust tier', () => {
    const errors = new WorkflowDefinition({
      nameSpace: 'n',
      name: 'x',
      status: 'archived',
      trustTier: 'root',
      access: { visibility: 'public' },
    }).validateSync()?.errors;

    expect(Object.keys(errors || {})).toEqual(
      expect.arrayContaining(['ownerId', 'clientId', 'clientKey', 'status', 'trustTier', 'access.visibility']),
    );
  });

  it('declares nameSpace, name and version unique together', () => {
    const index = indexFor(WorkflowDefinition, { nameSpace: 1, name: 1, version: 1 });
    expect(index).toBeDefined();
    expect(index?.[1].unique).toBe(true);
  });

  it('declares the lookup indexes from section 3.3', () => {
    expect(indexFor(WorkflowDefinition, { ownerId: 1, status: 1 })).toBeDefined();
    expect(indexFor(WorkflowDefinition, { clientId: 1, 'access.visibility': 1 })).toBeDefined();
    // The runner's sync pass (WP-31).
    expect(indexFor(WorkflowDefinition, { updatedAt: 1 })).toBeDefined();
    for (const list of WORKFLOW_DEFINITION_ACCESS_LISTS) {
      expect(indexFor(WorkflowDefinition, { [`access.${list}`]: 1 })).toBeDefined();
    }
    expect(WORKFLOW_DEFINITION_ACCESS_LISTS).toEqual(['clients', 'roles', 'organizations', 'businessUnits', 'users', 'teams']);
  });
});

/**
 * WP-31: `getWorkflowYamlDefinition` for a user-owned definition reads the
 * source and the designer sidecar from the definition store, never from disk.
 */
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import ReactoryWorkflowService from '../ReactoryWorkflowService';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../workflow/access/WorkflowAccessService';

const OWNER = { _id: 'a00000000000000000000001', email: 'owner@example.test', memberships: [{ clientId: 'ca0000000000000000000000', organizationId: null as any, businessUnitId: null as any, roles: ['USER'], enabled: true }] };
const CLIENT = { _id: 'ca0000000000000000000000', key: 'tenant-a' };
const NAMESPACE = `user-${OWNER._id}`;

const SOURCE = `nameSpace: ${NAMESPACE}
name: Flow
version: 1.0.0
description: Stored
steps:
  - id: greet
    type: log
    config:
      message: hi
`;

const DESIGNER = `designer:
  connections:
    - from: greet
      to: __end__
steps:
  greet:
    position: { x: 10, y: 20 }
`;

const entry: any = {
  nameSpace: NAMESPACE, name: 'Flow', version: '1.0.0', workflowType: 'YAML', category: 'user-definition', component: null,
  origin: 'user', ownerId: OWNER._id, clientId: CLIENT._id, clientKey: CLIENT.key, trustTier: 'restricted',
  access: { ownerId: OWNER._id, clients: [CLIENT.key], visibility: 'private' }, retired: null,
  // A location must never be read for a user-owned entry.
  location: '/nonexistent/should-not-be-read.yaml',
  props: { nameSpace: NAMESPACE, name: 'Flow', version: '1.0.0', steps: [{ id: 'greet', type: 'log' }] },
};

const serviceWith = (definitions: any) => {
  const context: any = { user: OWNER, partner: CLIENT, log: jest.fn(), colors: { green: (t: string) => t } };
  context.getService = (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
    // User-owned workflows are on in this client (WP-62).
    ? new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [], isUserWorkflowsEnabled: async () => true }, context)
    : undefined);
  const service = new ReactoryWorkflowService({}, context);
  (service as any).workflowRunner = {
    isInitialized: () => true,
    getWorkflowByName: (nameSpace: string, name: string, version?: string) =>
      (nameSpace === NAMESPACE && name === 'Flow' && (!version || version === '1.0.0') ? entry : undefined),
    getRegisteredWorkflows: () => [entry],
    getUserDefinitions: () => definitions,
  };
  return service;
};

describe('getWorkflowYamlDefinition for a user-owned definition', () => {
  it('returns the stored source and designer, with source type USER and no file', async () => {
    const readPublished = jest.fn(async () => ({ yaml: SOURCE, designer: DESIGNER }));
    const result = await serviceWith({ readPublished }).getWorkflowYamlDefinition(NAMESPACE, 'Flow', '1.0.0');

    expect(readPublished).toHaveBeenCalledWith(NAMESPACE, 'Flow', '1.0.0');
    expect(result).toMatchObject({
      loadStatus: 'SUCCESS',
      sourceType: 'USER',
      nameSpace: NAMESPACE,
      name: 'Flow',
      version: '1.0.0',
      description: 'Stored',
      yamlSource: SOURCE,
    });
    expect(result.location).toBeUndefined();
    expect(result.errors).toBeUndefined();
    expect(result.designer).toEqual({ connections: [{ from: 'greet', to: '__end__' }] });
    expect(result.steps.find((step: any) => step.id === 'greet')?.designer).toEqual({ position: { x: 10, y: 20 } });
  });

  it('reads the registered version when none is asked for', async () => {
    const readPublished = jest.fn(async () => ({ yaml: SOURCE, designer: null }));
    const result = await serviceWith({ readPublished }).getWorkflowYamlDefinition(NAMESPACE, 'Flow');
    expect(readPublished).toHaveBeenCalledWith(NAMESPACE, 'Flow', '1.0.0');
    expect(result.loadStatus).toBe('SUCCESS');
    expect(result.designer).toBeNull();
  });

  it('is NOT_FOUND once the version is no longer published', async () => {
    const result = await serviceWith({ readPublished: async (): Promise<null> => null }).getWorkflowYamlDefinition(NAMESPACE, 'Flow', '1.0.0');
    expect(result.loadStatus).toBe('NOT_FOUND');
    expect(result.yamlSource).toBeUndefined();
    expect(result.errors).toEqual([expect.objectContaining({ code: 'DEFINITION_NOT_PUBLISHED' })]);
  });

  it('is an IO error when the store cannot be read, or the runner has no store', async () => {
    const failing = await serviceWith({ readPublished: async () => { throw new Error('not connected'); } })
      .getWorkflowYamlDefinition(NAMESPACE, 'Flow', '1.0.0');
    expect(failing.loadStatus).toBe('IO_ERROR');
    expect(failing.errors).toEqual([expect.objectContaining({ code: 'STORE_READ_ERROR', message: 'not connected' })]);

    const off = await serviceWith(null).getWorkflowYamlDefinition(NAMESPACE, 'Flow', '1.0.0');
    expect(off.loadStatus).toBe('IO_ERROR');
  });

  it('is a parse error when the stored YAML does not parse', async () => {
    const result = await serviceWith({ readPublished: async () => ({ yaml: 'steps: [', designer: null as string | null }) })
      .getWorkflowYamlDefinition(NAMESPACE, 'Flow', '1.0.0');
    expect(result.loadStatus).toBe('PARSE_ERROR');
    expect(result.yamlSource).toBe('steps: [');
  });
});

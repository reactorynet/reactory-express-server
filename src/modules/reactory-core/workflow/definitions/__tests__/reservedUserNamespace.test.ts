/**
 * The user namespace belongs to the definition store (plan section 3.3).
 * Nothing but the store writes, deletes or registers a definition in a
 * `user-` namespace: not the platform catalog API, not the catalog scan, not
 * a direct registration with the runner.
 */
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));

import fs from 'fs';
import os from 'os';
import path from 'path';
import logger from '../../../../../logging';
import {
  isUserWorkflowNamespace,
  USER_NAMESPACE_RESERVED_CODE,
  userNamespaceRefusal,
} from '../reservedUserNamespace';
import { UserWorkflowDefinitions } from '../UserWorkflowDefinitions';
import { FakeDefinitionRunner } from './support/runnerScenarios';
import { createInMemoryWorkflowDefinitionModel } from './support/inMemoryWorkflowDefinitionModel';
import { WorkflowRunner } from '../../WorkflowRunner/WorkflowRunner';
import { createUserDefinitionWorld, type IUserDefinitionWorld } from '../../../services/Workflow/__tests__/support/userDefinitionHarness';

const OWNER = 'a62600000000000000000001';
const CLIENT = 'ca6260000000000000000000';
const YAML = (nameSpace = 'x', name = 'x') =>
  `nameSpace: ${nameSpace}\nname: ${name}\nversion: 1.0.0\nsteps:\n  - id: greet\n    type: log\n    config:\n      message: hi\n`;

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'user-namespace-'));
const remove = (folder: string) => (fs as any).rmSync(folder, { recursive: true, force: true });
const writeCatalogFile = (root: string, nameSpace: string, name: string) => {
  const dir = path.join(root, 'workflows', 'catalog', nameSpace, name, '1.0.0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.yaml`), YAML(nameSpace, name));
  return path.join(dir, `${name}.yaml`);
};

describe('the user namespace', () => {
  it.each([
    ['user-abc', true], ['User-abc', true], ['USER-abc', true], [' user-abc', true],
    ['users', false], ['core', false], ['reactory-dev', false], ['', false], [null, false],
  ])('%p is a user namespace: %p', (nameSpace, expected) => {
    expect(isUserWorkflowNamespace(nameSpace)).toBe(expected);
  });

  it('is refused with a plain message', () => {
    expect(userNamespaceRefusal('user-abc')).toEqual({
      code: USER_NAMESPACE_RESERVED_CODE,
      message: "The namespace 'user-abc' is reserved for user-owned workflows, which change only through the user workflow API",
    });
    expect(userNamespaceRefusal('core')).toBeNull();
  });
});

describe('the platform catalog API', () => {
  let world: IUserDefinitionWorld;
  let data: string;
  const before = process.env.REACTORY_DATA;

  beforeEach(() => {
    data = scratch();
    process.env.REACTORY_DATA = data;
    world = createUserDefinitionWorld(createInMemoryWorkflowDefinitionModel());
  });

  afterEach(() => {
    world.stop();
    if (before === undefined) delete process.env.REACTORY_DATA;
    else process.env.REACTORY_DATA = before;
    remove(data);
  });

  const ns = () => `user-${world.users.alice._id}`;
  const catalogFile = (nameSpace: string, name: string) => path.join(data, 'workflows', 'catalog', nameSpace, name, '1.0.0', `${name}.yaml`);
  const callers = () => [
    ['a workflow administrator of the owner\'s client', world.users.wfAdmin, world.clientA],
    ['a workflow administrator of another client', world.users.adminB, world.clientB],
  ] as const;

  it.each([0, 1])('refuses saveWorkflowYaml in a user namespace, any case (caller %#)', async (index) => {
    const [, who, client] = callers()[index];
    for (const nameSpace of [ns(), ns().toUpperCase()]) {
      const result: any = await world.serviceFor(who, client).saveWorkflowYaml(nameSpace, 'Greeter', '1.0.0', YAML(nameSpace, 'Greeter'));
      expect(result.errors).toEqual([expect.objectContaining({ code: USER_NAMESPACE_RESERVED_CODE })]);
      expect(fs.existsSync(catalogFile(nameSpace, 'Greeter'))).toBe(false);
    }
  });

  it.each([0, 1])('refuses saveWorkflowDefinition in a user namespace (caller %#)', async (index) => {
    const [, who, client] = callers()[index];
    const result: any = await world.serviceFor(who, client).saveWorkflowDefinition({
      nameSpace: ns(), name: 'Greeter', version: '1.0.0', steps: [{ id: 'greet', type: 'log', config: { message: 'x' } }],
    } as any);
    expect(result.errors).toEqual([expect.objectContaining({ code: USER_NAMESPACE_RESERVED_CODE })]);
    expect(fs.existsSync(catalogFile(ns(), 'Greeter'))).toBe(false);
  });

  it.each([0, 1])('refuses deleteWorkflowDefinition in a user namespace and leaves the file (caller %#)', async (index) => {
    const [, who, client] = callers()[index];
    const file = writeCatalogFile(data, ns(), 'Greeter');
    const result = await world.serviceFor(who, client).deleteWorkflowDefinition(ns(), 'Greeter', '1.0.0');
    expect(result).toEqual({ success: false, message: expect.stringMatching(/reserved for user-owned workflows/) });
    expect(fs.existsSync(file)).toBe(true);
  });

  it('still saves and deletes platform workflows as before', async () => {
    const admin = world.serviceFor(world.users.wfAdmin);
    await admin.saveWorkflowYaml('team', 'Report', '1.0.0', YAML('team', 'Report'));
    expect(fs.existsSync(catalogFile('team', 'Report'))).toBe(true);
    await expect(admin.deleteWorkflowDefinition('team', 'Report', '1.0.0')).resolves.toMatchObject({ success: true });
    expect(fs.existsSync(catalogFile('team', 'Report'))).toBe(false);
  });
});

describe('the runner', () => {
  let data: string;
  const before = process.env.REACTORY_DATA;
  const runnerFor = () => {
    const runner = new WorkflowRunner({ workflows: [] } as any, { modules: [], user: { _id: 'system' }, partner: { key: 'system' } } as any);
    (runner as any).state.host = null;
    return runner;
  };

  beforeEach(() => {
    data = scratch();
    process.env.REACTORY_DATA = data;
    (logger.warn as jest.Mock).mockClear();
  });

  afterEach(() => {
    if (before === undefined) delete process.env.REACTORY_DATA;
    else process.env.REACTORY_DATA = before;
    remove(data);
  });

  it('never registers an entry in a user namespace that did not come from the store', () => {
    const runner = runnerFor();
    runner.registerWorkflow({ nameSpace: `user-${OWNER}`, name: 'Greeter', version: '1.0.0', workflowType: 'YAML', category: 'catalog', component: null, props: {} } as any);
    runner.registerWorkflow({ nameSpace: `User-${OWNER}`, name: 'Greeter', version: '1.0.0', workflowType: 'YAML', category: 'catalog', component: null, props: {} } as any);
    expect(runner.getRegisteredWorkflows()).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/reserved for user-owned workflows/));
  });

  it('registers the store\'s own entries', () => {
    const runner = runnerFor();
    runner.registerWorkflow({
      nameSpace: `user-${OWNER}`, name: 'Greeter', version: '1.0.0', workflowType: 'YAML', category: 'user-definition',
      component: null, origin: 'user', ownerId: OWNER, clientKey: 'client-a', props: { steps: [{ id: 'greet', type: 'log' }] },
    } as any);
    expect(runner.getRegisteredWorkflows().map((w: any) => w.nameSpace)).toEqual([`user-${OWNER}`]);
  });

  it('skips a catalog folder in a user namespace, with a warning, and still finds the others', async () => {
    writeCatalogFile(data, 'team', 'Report');
    writeCatalogFile(data, `user-${OWNER}`, 'Greeter');
    const runner = runnerFor();
    await (runner as any).discoverCatalogWorkflows();
    expect(runner.getRegisteredWorkflows().map((w: any) => `${w.nameSpace}.${w.name}`)).toEqual(['team.Report']);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Catalog folder .*user-a62600000000000000000001 is skipped/));
  });
});

describe('the definition loader, with a stray catalog folder in the owner\'s namespace', () => {
  it('neither reserves the namespace nor refuses the owner\'s stored version', async () => {
    const data = scratch();
    try {
      const catalogRoot = path.join(data, 'workflows', 'catalog');
      const model: any = createInMemoryWorkflowDefinitionModel();
      const first = new UserWorkflowDefinitions(new FakeDefinitionRunner() as any, { model, syncIntervalMs: 0, catalogRoot });
      await first.getStore().createDraft({ ownerId: OWNER, clientId: CLIENT, clientKey: 'client-a', name: 'Greeter', yaml: YAML() } as any);
      await first.getStore().publish({ ownerId: OWNER, name: 'Greeter' } as any, {} as any);
      const nameSpace = `user-${OWNER}`;
      writeCatalogFile(data, nameSpace, 'Greeter');

      // A restart: the catalog scan registers nothing there, then the loader runs.
      const runner = new FakeDefinitionRunner();
      const loader = new UserWorkflowDefinitions(runner as any, { model, syncIntervalMs: 0, catalogRoot });
      await loader.loadAtStart();

      expect(loader.reservedNamespaces()).not.toContain(nameSpace);
      expect(loader.getRejection(nameSpace, 'Greeter', '1.0.0')).toBeNull();
      expect(runner.workflows.map((w: any) => `${w.nameSpace}.${w.name}@${w.version}:${w.origin}`)).toEqual([`${nameSpace}.Greeter@1.0.0:user`]);
      await expect(loader.getStore().createDraft({ ownerId: OWNER, clientId: CLIENT, clientKey: 'client-a', name: 'Other', yaml: YAML() } as any))
        .resolves.toMatchObject({ nameSpace, name: 'Other' });
    } finally {
      remove(data);
    }
  });
});

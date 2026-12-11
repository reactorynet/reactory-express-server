/**
 * WP-31: the runner now passes a build tier when it registers a YAML
 * definition. Platform definitions must build exactly as before.
 *
 * Every shipped definition is registered through the runner's own
 * registration path (`registerYamlWorkflowOnHost`), as a module entry and as
 * a catalog entry, on a host that records the class. Each must build trusted,
 * with the same engine graph and fingerprint as the builder's default build;
 * the same definition as a user-owned entry builds restricted.
 */
jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('@reactorynet/workflow-es-mongodb', () => ({
  MongoDBPersistence: jest.fn(() => ({ connect: jest.fn(), close: jest.fn() })),
}));

import * as fs from 'fs';
import * as path from 'path';
import { WorkflowBuilder, canonicalDefinitionForm } from '@reactorynet/workflow-es';
import { WorkflowRunner, IWorkflow } from '../WorkflowRunner';
import { buildYamlWorkflowClass } from '../../YamlFlow/YamlFlowBuilder';
import { YamlFlowParser } from '../../YamlFlow/YamlFlowParser';
import { configureYamlFlowRuntime } from '../../YamlFlow/execution/YamlFlowRuntime';
import { YamlStepRegistry } from '../../YamlFlow/steps/registry/YamlStepRegistry';

function engineDefinition(WorkflowClass: new () => any) {
  const workflow = new WorkflowClass();
  const builder = new WorkflowBuilder<any>();
  workflow.build(builder);
  return { definition: builder.build(workflow.id, workflow.version, workflow.fingerprintSeed), workflow };
}

function yamlFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : yamlFiles(full);
    return /\.ya?ml$/.test(entry.name) ? [full] : [];
  });
}

const workflowsDir = path.resolve(__dirname, '../../../workflows');
const SHIPPED = [...yamlFiles(workflowsDir), path.resolve(__dirname, '../../YamlFlow/samples/user-onboarding.yaml')];

const parse = (file: string) => {
  const parsed = new YamlFlowParser({ validateSchema: false }).parseFromFile(file);
  if (!parsed.success) throw new Error(`${file}: ${parsed.errors.map((e) => e.message).join('; ')}`);
  return parsed.workflow as any;
};

/** Register `entry` through the runner and return the class the host received. */
const registeredClass = (entry: IWorkflow): any => {
  const runner = new WorkflowRunner({ workflows: [], userDefinitions: null }, { modules: [] } as any);
  const host = { registerWorkflow: jest.fn() };
  (runner as any).registerYamlWorkflowOnHost(entry, host);
  expect(host.registerWorkflow).toHaveBeenCalledTimes(1);
  return host.registerWorkflow.mock.calls[0][0];
};

beforeAll(() => {
  configureYamlFlowRuntime({ registry: new YamlStepRegistry(), systemContext: null });
});

describe('shipped definitions registered by the runner', () => {
  it('finds the shipped definitions', () => {
    expect(SHIPPED.length).toBeGreaterThan(30);
  });

  it.each(SHIPPED.map((file) => [path.relative(path.resolve(workflowsDir, '..'), file), file]))(
    '%s builds trusted with the same engine graph and fingerprint',
    (_name, file) => {
      const def = parse(file);
      const reference = engineDefinition(buildYamlWorkflowClass(def));
      const referenceForm = canonicalDefinitionForm(reference.definition.steps, reference.workflow.fingerprintSeed);

      const asModule = { nameSpace: def.nameSpace, name: def.name, version: def.version, category: 'workflow', workflowType: 'YAML', component: null as any, props: def };
      const asCatalog = { ...asModule, category: 'catalog', location: file };
      for (const entry of [asModule, asCatalog] as IWorkflow[]) {
        const built = engineDefinition(registeredClass(entry));
        expect(built.workflow.trustTier).toBe('trusted');
        expect(built.definition.fingerprint).toBe(reference.definition.fingerprint);
        expect(canonicalDefinitionForm(built.definition.steps, built.workflow.fingerprintSeed)).toBe(referenceForm);
      }

      const asUser = { ...asModule, nameSpace: 'user-a00000000000000000000001', origin: 'user', ownerId: 'a00000000000000000000001' };
      expect(new (registeredClass({ ...asUser, props: { ...def, nameSpace: asUser.nameSpace } } as IWorkflow))().trustTier).toBe('restricted');
    },
  );
});

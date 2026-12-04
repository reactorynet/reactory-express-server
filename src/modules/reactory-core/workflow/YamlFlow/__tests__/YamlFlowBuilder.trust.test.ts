/**
 * Trust tier in the YAML → workflow-es builder.
 *
 * The tier is an optional argument of buildYamlWorkflowClass, trusted by default,
 * and is bound into each leaf's input closure at build time. These tests pin
 * that every shipped definition still builds as trusted with the same engine
 * graph, and how a restricted build differs.
 */

import * as fs from 'fs';
import * as path from 'path';
import { WorkflowBuilder, canonicalDefinitionForm } from '@reactorynet/workflow-es';
import { buildYamlWorkflowClass } from '../YamlFlowBuilder';
import { YamlStepBody } from '../execution/YamlStepBody';
import { YamlFlowParser } from '../YamlFlowParser';
import { configureYamlFlowRuntime } from '../execution/YamlFlowRuntime';
import { YamlStepRegistry } from '../steps/registry/YamlStepRegistry';

const STRUCTURAL = ['condition', 'for_each', 'while', 'parallel', 'join', 'saga', 'wait_event'];

/** Build the engine definition exactly as the workflow host does on registration. */
function engineDefinition(WorkflowClass: new () => any) {
  const workflow = new WorkflowClass();
  const builder = new WorkflowBuilder<any>();
  workflow.build(builder);
  return builder.build(workflow.id, workflow.version, workflow.fingerprintSeed);
}

/** Apply each leaf's input closures to a blank body and report what they bind. */
function leafBindings(engineDef: any, data: any = {}) {
  return engineDef.steps
    .filter((s: any) => s.body === YamlStepBody)
    .map((s: any) => {
      const body: any = {};
      for (const input of s.inputs) input(body, { inputs: {}, variables: {}, stepResults: {}, env: {}, outputs: {}, ...data });
      return { id: body.def?.id, type: body.def?.type, tier: body.tier };
    });
}

function yamlFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : yamlFiles(full);
    return /\.ya?ml$/.test(entry.name) ? [full] : [];
  });
}

const workflowsDir = path.resolve(__dirname, '../../../workflows');
const SHIPPED = [...yamlFiles(workflowsDir), path.resolve(__dirname, '../samples/user-onboarding.yaml')];

function parse(file: string) {
  const parsed = new YamlFlowParser({ validateSchema: false }).parseFromFile(file);
  if (!parsed.success) throw new Error(`${file}: ${parsed.errors.map((e) => e.message).join('; ')}`);
  return parsed.workflow as any;
}

beforeAll(() => {
  configureYamlFlowRuntime({ registry: new YamlStepRegistry(), systemContext: null });
});

describe('buildYamlWorkflowClass trust tier', () => {
  const def = {
    nameSpace: 'test',
    name: 'tier',
    version: '1.0.0',
    steps: [{ id: 'a', type: 'log', config: { message: 'x' } }],
  };

  it('defaults to trusted', () => {
    expect(new (buildYamlWorkflowClass(def))().trustTier).toBe('trusted');
  });

  it('builds restricted when asked', () => {
    expect(new (buildYamlWorkflowClass(def, 'restricted'))().trustTier).toBe('restricted');
  });

  it('rejects an unknown tier', () => {
    expect(() => buildYamlWorkflowClass(def, 'admin' as any)).toThrow(/Unknown workflow trust tier "admin"/);
  });

  it('binds the tier in the leaf closure, so instance data cannot change it', () => {
    const restricted = engineDefinition(buildYamlWorkflowClass(def, 'restricted'));
    const claims = { trustTier: 'trusted', tier: 'trusted', __workflow: { tier: 'trusted' } };
    expect(leafBindings(restricted, claims)).toEqual([{ id: 'a', type: 'log', tier: 'restricted' }]);
  });
});

describe('every shipped definition, built with the default tier', () => {
  it('finds the shipped definitions', () => {
    expect(SHIPPED.length).toBeGreaterThan(30);
  });

  it.each(SHIPPED.map((f) => [path.relative(path.resolve(workflowsDir, '..'), f), f]))(
    '%s builds as trusted with the same engine graph',
    (_name, file) => {
      const def = parse(file);
      const byDefault = buildYamlWorkflowClass(def);
      const explicit = buildYamlWorkflowClass(def, 'trusted');
      expect(new byDefault().trustTier).toBe('trusted');

      const a = engineDefinition(byDefault);
      const b = engineDefinition(explicit);
      expect(canonicalDefinitionForm(a.steps, new byDefault().fingerprintSeed)).toBe(
        canonicalDefinitionForm(b.steps, new explicit().fingerprintSeed),
      );
      expect(a.fingerprint).toBe(b.fingerprint);

      // Every leaf runs trusted, and structural steps are still interpreted, never
      // attached as leaves.
      const leaves = leafBindings(a);
      for (const leaf of leaves) {
        expect(leaf.tier).toBe('trusted');
        expect(STRUCTURAL).not.toContain(leaf.type);
      }
    },
  );
});

describe('a restricted build', () => {
  it('attaches privileged structural steps as leaves and keeps safe containers structural', () => {
    const def = {
      nameSpace: 'test',
      name: 'restricted-shape',
      version: '1.0.0',
      steps: [
        { id: 'gate', type: 'condition', config: { condition: 'true', thenSteps: [{ id: 'then', type: 'log', config: { message: 't' } }] } },
        { id: 'loop', type: 'for_each', dependsOn: ['gate'], config: { items: [1], steps: [{ id: 'body', type: 'log', config: { message: 'b' } }] } },
        { id: 'spin', type: 'while', dependsOn: ['loop'], config: { condition: 'false', steps: [{ id: 'w', type: 'log', config: { message: 'w' } }] } },
        { id: 'wait', type: 'wait_event', dependsOn: ['spin'], config: { eventName: 'go' } },
        {
          id: 'fan',
          type: 'parallel',
          dependsOn: ['wait'],
          config: { branches: [{ name: 'x', steps: [{ id: 'px', type: 'log', config: { message: 'x' } }] }] },
        },
        { id: 'tx', type: 'saga', dependsOn: ['fan'], config: { steps: [{ id: 'sx', type: 'cli_command', config: { command: 'true' } }] } },
      ],
    };

    const leaves = leafBindings(engineDefinition(buildYamlWorkflowClass(def, 'restricted')));
    expect(leaves).toEqual([
      { id: 'gate', type: 'condition', tier: 'restricted' },
      { id: 'loop', type: 'for_each', tier: 'restricted' },
      { id: 'spin', type: 'while', tier: 'restricted' },
      { id: 'wait', type: 'wait_event', tier: 'restricted' },
      { id: 'px', type: 'log', tier: 'restricted' },
      { id: 'sx', type: 'cli_command', tier: 'restricted' },
    ]);

    // Trusted, the same definition interprets every structural step and its
    // children become the leaves.
    const trustedLeaves = leafBindings(engineDefinition(buildYamlWorkflowClass(def)));
    expect(trustedLeaves.map((l: any) => l.id)).toEqual(['then', 'body', 'w', 'px', 'sx']);
  });

  it('produces the same engine graph as trusted for a definition of safe steps', () => {
    const def = {
      nameSpace: 'test',
      name: 'same-shape',
      version: '1.0.0',
      steps: [
        { id: 'a', type: 'log', config: { message: 'a' } },
        { id: 'fan', type: 'parallel', dependsOn: ['a'], config: { branches: [{ name: 'x', steps: [{ id: 'b', type: 'set_variable', config: { action: 'set', key: 'k', value: 1 } }] }] } },
      ],
    };
    const trusted = engineDefinition(buildYamlWorkflowClass(def));
    const restricted = engineDefinition(buildYamlWorkflowClass(def, 'restricted'));
    expect(restricted.fingerprint).toBe(trusted.fingerprint);
  });
});

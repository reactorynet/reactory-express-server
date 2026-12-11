/**
 * Step trust levels on the registry and in the catalog.
 *
 * Pins the level of every core step, so adding a core step or changing a level
 * is a deliberate, reviewed decision; and pins the default for steps registered
 * without one (privileged), which is what keeps module steps closed until they
 * are reviewed.
 */

import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { StepExecutionResult } from '../../steps/interfaces/IYamlStep';
import {
  isStepAllowedInTier,
  mayReadServerEnvironment,
  normaliseStepTrust,
  normaliseWorkflowTier,
} from '../../types/StepTrust';

class ModuleStep extends BaseYamlStep {
  public readonly stepType = 'module_step';

  protected async executeStep(): Promise<StepExecutionResult> {
    return { success: true, outputs: {}, metadata: {} };
  }
}

/** Every core step and the level it must be registered with. */
const CORE_STEP_TRUST: Record<string, 'safe' | 'privileged'> = {
  // Safe: work on the run's own data only.
  log: 'safe',
  delay: 'safe',
  validation: 'safe',
  data_transformation: 'safe',
  start: 'safe',
  end: 'safe',
  task: 'safe',
  parallel: 'safe',
  join: 'safe',
  saga: 'safe',
  set_variable: 'safe',
  todo: 'safe',
  // Branching and loops: restricted definitions use the safe evaluator.
  condition: 'safe',
  for_each: 'safe',
  while: 'safe',
  // Another publisher's event payload.
  wait_event: 'privileged',
  // Shell, file system, scripts.
  cli_command: 'privileged',
  file_operation: 'privileged',
  python_script: 'privileged',
  // Databases and stores.
  mongo_query: 'privileged',
  mongo_write: 'privileged',
  mysql: 'privileged',
  postgres: 'privileged',
  mssql: 'privileged',
  cross_instance_variable: 'privileged',
  search: 'privileged',
  user_lookup: 'privileged',
  user_activity: 'privileged',
  // Network, services, other workflows. api_call, service_invoke and
  // invoke_workflow are safe under controls a restricted run applies (WP-21).
  api_call: 'safe',
  service_invoke: 'safe',
  graphql: 'privileged',
  graphql_mutate: 'privileged',
  graphql_query: 'privileged',
  grpc: 'privileged',
  email: 'privileged',
  telemetry: 'privileged',
  invoke_workflow: 'safe',
  custom: 'privileged',
};

describe('step trust on the registry', () => {
  it('registers every core step with a deliberate level, and no core step without one', () => {
    const registry = new YamlStepRegistry();
    const registered = registry.getRegisteredSteps();

    // A new core step must be added to the table above, with a reason in the registry.
    expect([...registered].sort()).toEqual(Object.keys(CORE_STEP_TRUST).sort());
    for (const stepType of registered) {
      expect({ stepType, trust: registry.getStepTrust(stepType) }).toEqual({
        stepType,
        trust: CORE_STEP_TRUST[stepType],
      });
      // Stated explicitly at registration, not inherited from the default.
      expect(registry.getStepMetadata(stepType).options.trust).toBe(CORE_STEP_TRUST[stepType]);
    }
  });

  it.each([
    'cli_command', 'python_script', 'file_operation', 'mongo_query', 'mongo_write', 'mysql',
    'postgres', 'mssql', 'grpc', 'cross_instance_variable', 'custom',
    'graphql', 'graphql_query', 'graphql_mutate',
  ])('keeps %s privileged', (stepType) => {
    expect(new YamlStepRegistry().getStepTrust(stepType)).toBe('privileged');
  });

  it('treats a module step registered without a level as privileged', () => {
    const registry = new YamlStepRegistry();
    registry.registerStep('module_step', ModuleStep as any, { description: 'from a module' }, undefined, 'module');

    expect(registry.getStepTrust('module_step')).toBe('privileged');
    expect(registry.getStepMetadata('module_step').trust).toBe('privileged');
  });

  it('treats a step registered with no options at all as privileged', () => {
    const registry = new YamlStepRegistry();
    registry.registerStep('module_step', ModuleStep as any);
    expect(registry.getStepTrust('module_step')).toBe('privileged');
  });

  it('honours a reviewed module step registered as safe', () => {
    const registry = new YamlStepRegistry();
    registry.registerStep('module_step', ModuleStep as any, { trust: 'safe' }, undefined, 'module');
    expect(registry.getStepTrust('module_step')).toBe('safe');
  });

  it.each([['SAFE'], ['yes'], [true], [1], [null]])('treats an unexpected level %p as privileged', (trust) => {
    const registry = new YamlStepRegistry();
    registry.registerStep('module_step', ModuleStep as any, { trust: trust as any });
    expect(registry.getStepTrust('module_step')).toBe('privileged');
  });

  it('takes the level of a forced re-registration', () => {
    const registry = new YamlStepRegistry();
    registry.registerStep('log', ModuleStep as any, { force: true });
    expect(registry.getStepTrust('log')).toBe('privileged');
  });

  it('treats a type that is not registered as privileged', () => {
    expect(new YamlStepRegistry().getStepTrust('no_such_step')).toBe('privileged');
  });
});

describe('step trust in the catalog', () => {
  it('carries the level of every core step', () => {
    const catalog = new YamlStepRegistry().getStepCatalog();
    expect(catalog).toHaveLength(Object.keys(CORE_STEP_TRUST).length);
    for (const entry of catalog) {
      expect(entry.trust).toBe(CORE_STEP_TRUST[entry.stepType]);
    }
  });

  it('carries the level of module steps, privileged unless registered safe', () => {
    const registry = new YamlStepRegistry();
    registry.registerStep('module_closed', ModuleStep as any, {}, { id: 'module_closed' }, 'module');
    registry.registerStep('module_open', ModuleStep as any, { trust: 'safe' }, undefined, 'module');

    const catalog = registry.getStepCatalog();
    expect(catalog.find((e) => e.stepType === 'module_closed')).toMatchObject({ source: 'module', trust: 'privileged' });
    expect(catalog.find((e) => e.stepType === 'module_open')).toMatchObject({ source: 'module', trust: 'safe' });
  });
});

describe('trust helpers', () => {
  it('normalises step levels to privileged unless exactly safe', () => {
    expect(normaliseStepTrust('safe')).toBe('safe');
    expect(normaliseStepTrust('privileged')).toBe('privileged');
    expect(normaliseStepTrust(undefined)).toBe('privileged');
    expect(normaliseStepTrust('Safe')).toBe('privileged');
  });

  it('defaults a missing tier to trusted and rejects an unknown one', () => {
    expect(normaliseWorkflowTier(undefined)).toBe('trusted');
    expect(normaliseWorkflowTier(null)).toBe('trusted');
    expect(normaliseWorkflowTier('trusted')).toBe('trusted');
    expect(normaliseWorkflowTier('restricted')).toBe('restricted');
    expect(() => normaliseWorkflowTier('admin')).toThrow(/Unknown workflow trust tier "admin"/);
    expect(() => normaliseWorkflowTier('')).toThrow(/Unknown workflow trust tier/);
  });

  it('lets a trusted definition run every step and a restricted one only safe steps', () => {
    expect(isStepAllowedInTier('trusted', 'privileged')).toBe(true);
    expect(isStepAllowedInTier('trusted', 'safe')).toBe(true);
    expect(isStepAllowedInTier('restricted', 'safe')).toBe(true);
    expect(isStepAllowedInTier('restricted', 'privileged')).toBe(false);
  });

  it('reads the server environment only for trusted or untiered runs', () => {
    expect(mayReadServerEnvironment(undefined)).toBe(true);
    expect(mayReadServerEnvironment('trusted')).toBe(true);
    expect(mayReadServerEnvironment('restricted')).toBe(false);
    expect(mayReadServerEnvironment('other' as any)).toBe(false);
  });
});

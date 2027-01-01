import Reactory from '@reactorynet/reactory-core';
import { buildModuleCatalogue, describeModule } from '../index';

const moduleDef = (overrides: Record<string, unknown> = {}): Reactory.Server.IReactoryModule =>
  ({
    id: 'test-module',
    nameSpace: 'test',
    name: 'TestModule',
    version: '1.0.0',
    priority: 10,
    ...overrides,
  } as unknown as Reactory.Server.IReactoryModule);

describe('describeModule', () => {
  it('lists what a module supplies, by name, without blanks or repeats', () => {
    const entry = describeModule(
      moduleDef({
        description: ' Reports and dashboards ',
        dependencies: ['core', 'core', ''],
        roles: ['REPORTS_ADMIN', 'REPORTS_VIEWER', 'REPORTS_ADMIN'],
        workflows: [
          { nameSpace: 'test', name: 'Refresh', version: '1.0.0', description: 'Refreshes reports' },
          { nameSpace: 'test', name: 'Archive', version: '2.0.0' },
          { nameSpace: 'test', name: 'Archive', version: '2.0.0' },
          null,
          { nameSpace: 'test' },
        ],
        services: [{ nameSpace: 'test', name: 'ReportService', version: '1.0.0', description: 'Builds reports' }],
        forms: [{ nameSpace: 'test', name: 'ReportViewer', version: '1.0.0', title: 'Report viewer' }],
        featureFlags: [
          { id: 'report-beta', nameSpace: 'test', name: 'ReportBeta', version: '1.0.0', title: 'Reports beta', description: 'Long description' },
          { id: 'no-name' },
        ],
        reactor: {
          macros: [{ nameSpace: 'test', name: 'RunReport', version: '1.0.0', description: 'Runs a report' }],
          tools: [{ type: 'function', function: { name: 'run_report', description: 'Run a report' } }, { type: 'function', function: {} }],
        },
        models: [
          { nameSpace: 'test', name: 'AnalystAIPersona', version: '1.0.0', component: { id: 'Analyst', name: 'Analyst Ann', description: 'Reads reports' } },
          { nameSpace: 'test', name: 'ReportModel', version: '1.0.0', component: { id: 'not-a-persona' } },
        ],
      }),
    );

    expect(entry).toEqual({
      id: 'test-module',
      nameSpace: 'test',
      name: 'TestModule',
      version: '1.0.0',
      description: 'Reports and dashboards',
      priority: 10,
      dependencies: ['core'],
      workflows: [
        { id: 'test.Archive@2.0.0', name: 'Archive' },
        { id: 'test.Refresh@1.0.0', name: 'Refresh', description: 'Refreshes reports' },
      ],
      personas: [{ id: 'Analyst', name: 'Analyst Ann', description: 'Reads reports' }],
      macros: [{ id: 'test.RunReport@1.0.0', name: 'RunReport', description: 'Runs a report' }],
      tools: [{ id: 'run_report', name: 'run_report', description: 'Run a report' }],
      services: [{ id: 'test.ReportService@1.0.0', name: 'ReportService', description: 'Builds reports' }],
      forms: [{ id: 'test.ReportViewer@1.0.0', name: 'ReportViewer', description: 'Report viewer' }],
      featureFlags: [{ id: 'test.ReportBeta@1.0.0', name: 'ReportBeta', description: 'Reports beta' }],
      roles: ['REPORTS_ADMIN', 'REPORTS_VIEWER'],
    });
  });

  it('copes with a bare module', () => {
    const entry = describeModule({ nameSpace: 'bare', name: 'Bare', version: '0.1.0' } as Reactory.Server.IReactoryModule);
    expect(entry).toMatchObject({
      id: 'bare.Bare@0.1.0',
      priority: 0,
      dependencies: [],
      workflows: [],
      personas: [],
      macros: [],
      tools: [],
      services: [],
      forms: [],
      featureFlags: [],
      roles: [],
    });
    expect(entry).not.toHaveProperty('description');
  });

  it('uses the name when an item has no namespace or version', () => {
    const entry = describeModule(moduleDef({ services: [{ name: 'LooseService' }] }));
    expect(entry.services).toEqual([{ id: 'LooseService', name: 'LooseService' }]);
  });
});

describe('buildModuleCatalogue', () => {
  it('orders modules by priority, then name', () => {
    const catalogue = buildModuleCatalogue([
      moduleDef({ id: 'b', name: 'Beta', priority: 5 }),
      moduleDef({ id: 'c', name: 'Core', priority: 0 }),
      moduleDef({ id: 'a', name: 'Alpha', priority: 5 }),
    ]);
    expect(catalogue.map((entry) => entry.id)).toEqual(['c', 'a', 'b']);
  });

  it('tolerates a missing module list and empty entries', () => {
    expect(buildModuleCatalogue(null)).toEqual([]);
    expect(buildModuleCatalogue(undefined)).toEqual([]);
    expect(buildModuleCatalogue([null as unknown as Reactory.Server.IReactoryModule])).toEqual([]);
  });
});

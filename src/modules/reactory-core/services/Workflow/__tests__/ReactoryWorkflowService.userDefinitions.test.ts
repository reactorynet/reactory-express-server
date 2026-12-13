/**
 * WP-32: user-owned workflow definitions through ReactoryWorkflowService, on
 * the in-memory definition model. The same scenarios run against MongoDB in
 * `ReactoryWorkflowService.userDefinitions.mongo.test.ts`.
 */
jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import {
  createInMemoryWorkflowDefinitionModel,
  InMemoryWorkflowDefinitionModel,
} from '../../../workflow/definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import { describeUserDefinitions } from './support/userDefinitionScenarios';

let model: InMemoryWorkflowDefinitionModel = createInMemoryWorkflowDefinitionModel();

describeUserDefinitions('user-owned workflow definitions (in-memory definition model)', {
  model: () => model,
  reset: async () => {
    model = createInMemoryWorkflowDefinitionModel();
  },
  all: async () => model.all(),
});

describe('the start-up copy of YAML definitions into the catalog', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const os = require('os');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('path');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ReactoryWorkflowService = require('../ReactoryWorkflowService').default;

  it('skips user-owned entries, which have no file, without a warning', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp32-catalog-'));
    const previous = process.env.REACTORY_DATA;
    process.env.REACTORY_DATA = path.join(root, 'data');
    const source = path.join(root, 'Plain.yaml');
    fs.writeFileSync(source, 'nameSpace: test\nname: Plain\nversion: 1.0.0\nsteps: []\n');
    try {
      const context: any = { log: jest.fn(), colors: { green: (text: string) => text } };
      const service = new ReactoryWorkflowService({}, context);
      service.workflowRunner = {
        isInitialized: () => true,
        getRegisteredWorkflows: () => [
          { nameSpace: 'test', name: 'Plain', version: '1.0.0', workflowType: 'YAML', location: source },
          {
            nameSpace: 'user-a70000000000000000000001', name: 'Mine', version: '1.0.0', workflowType: 'YAML',
            origin: 'user', ownerId: 'a70000000000000000000001', clientKey: 'client-a',
          },
        ],
      };
      await service.syncYamlWorkflowDefinitions();

      const messages = context.log.mock.calls.map(([message]: any[]) => String(message));
      expect(messages.filter((message: string) => /unresolvable/.test(message))).toEqual([]);
      expect(messages).toContain('YAML workflow catalog sync complete: 1 copied, 0 skipped, 0 failed');
      expect(fs.existsSync(path.join(root, 'data', 'workflows', 'catalog', 'test', 'Plain', '1.0.0', 'Plain.yaml'))).toBe(true);
      expect(fs.existsSync(path.join(root, 'data', 'workflows', 'catalog', 'user-a70000000000000000000001'))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.REACTORY_DATA;
      else process.env.REACTORY_DATA = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

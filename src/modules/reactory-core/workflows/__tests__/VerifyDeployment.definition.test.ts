/**
 * core.VerifyDeployment signs in to a deployed API as an administrator. This
 * repository is public, so the definition must not carry any credential: the
 * caller supplies them, and the sign-in step fails with a clear message when
 * one is missing.
 *
 * The step runs through the real CliCommandStep, because the engine decides how
 * a missing input reaches the script (as its unresolved template text).
 */

import * as http from 'http';
import * as path from 'path';
import { YamlFlowParser } from '../../workflow/YamlFlow/YamlFlowParser';
import { applyYamlInputDefaults } from '../../workflow/YamlFlow/YamlFlowBuilder';
import { CliCommandStep } from '../../workflow/YamlFlow/steps/core/CliCommandStep';

const WORKFLOW_FILE = path.join(__dirname, '..', 'VerifyDeployment.yaml');
const CLIENT_VARIABLES = ['REACTORY_APPLICATION_PASSWORD', 'BOOKTUTOR_APPLICATION_PASSWORD'];

const loadWorkflow = (): any => {
  const result = new YamlFlowParser().parseFromFile(WORKFLOW_FILE);
  expect(result.errors).toEqual([]);
  expect(result.success).toBe(true);
  return result.workflow;
};

const runSignInStep = async (input: Record<string, any>) => {
  const workflow = loadWorkflow();
  const step = workflow.steps.find((s: any) => s.id === 'verifyMultiClientAuthAndRoutes');
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  const result: any = await new CliCommandStep(step.id, step.config).execute({
    workflowInputs: applyYamlInputDefaults(workflow.inputs, input),
    stepResults: {},
    variables: {},
    env: {},
    logger,
  } as any);
  // Only what the script printed: the result also echoes the script source.
  return { result, stderr: String(result.outputs?.stderr) };
};

describe('core.VerifyDeployment definition', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    for (const name of CLIENT_VARIABLES) process.env[name] = `${name}-test-value`;
  });

  afterEach(() => {
    for (const name of CLIENT_VARIABLES) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
  });

  it('requires both credentials and declares no default for them', () => {
    const { inputs } = loadWorkflow();

    for (const name of ['adminEmail', 'adminPassword']) {
      expect(inputs[name].required).toBe(true);
      expect(inputs[name]).not.toHaveProperty('default');
    }
  });

  describe('when a credential is missing', () => {
    let server: http.Server;
    let requests: number;
    let apiEndpoint: string;

    beforeEach(async () => {
      requests = 0;
      server = http.createServer((_req, res) => { requests += 1; res.statusCode = 500; res.end('{}'); });
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
      apiEndpoint = `http://127.0.0.1:${(server.address() as any).port}`;
    });

    afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

    it.each([
      ['both inputs are not supplied', {}, ['adminEmail', 'adminPassword'], []],
      ['both inputs are empty', { adminEmail: '', adminPassword: '' }, ['adminEmail', 'adminPassword'], []],
      ['only the password is not supplied', { adminEmail: 'admin@example.test' }, ['adminPassword'], ['adminEmail']],
      ['only the email is blank', { adminEmail: '  ', adminPassword: 'test-only' }, ['adminEmail'], ['adminPassword']],
    ])('fails before any request when %s', async (_label, input, named, notNamed) => {
      const { result, stderr } = await runSignInStep({ apiEndpoint, ...input });

      expect(result.success).toBe(false);
      expect(stderr).toContain('[Verify] Missing required credentials: ');
      for (const name of named) expect(stderr).toContain(`workflow input "${name}"`);
      for (const name of notNamed) expect(stderr).not.toContain(name);
      expect(requests).toBe(0);
    });

    it('fails before any request when a client password is not in the environment', async () => {
      delete process.env.BOOKTUTOR_APPLICATION_PASSWORD;

      const { result, stderr } = await runSignInStep({
        apiEndpoint, adminEmail: 'admin@example.test', adminPassword: 'test-only',
      });

      expect(result.success).toBe(false);
      expect(stderr).toContain('environment variable BOOKTUTOR_APPLICATION_PASSWORD');
      expect(requests).toBe(0);
    });
  });

  it('signs in with the supplied credentials', async () => {
    const logins: Array<Record<string, any>> = [];
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/login') {
        logins.push(req.headers);
        res.end(JSON.stringify({ user: { token: 'stub-token' } }));
        return;
      }
      res.end(JSON.stringify({
        data: { apiStatus: { status: 'ok', roles: ['USER'], routes: [{ id: '1' }], menus: [] } },
      }));
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });

    try {
      const { result } = await runSignInStep({
        apiEndpoint: `http://127.0.0.1:${(server.address() as any).port}`,
        adminEmail: 'admin@example.test',
        adminPassword: 'test-only',
        minRoutesReactory: '1',
        minRoutesBooktutor: '1',
      });

      expect(result.success).toBe(true);
      expect(logins.map((h) => [h['x-client-key'], h['x-client-pwd']])).toEqual([
        ['reactory', 'REACTORY_APPLICATION_PASSWORD-test-value'],
        ['booktutor', 'BOOKTUTOR_APPLICATION_PASSWORD-test-value'],
      ]);
      for (const headers of logins) {
        expect(headers.authorization).toBe(
          `Basic ${Buffer.from('admin@example.test:test-only').toString('base64')}`,
        );
      }
    } finally {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  });
});

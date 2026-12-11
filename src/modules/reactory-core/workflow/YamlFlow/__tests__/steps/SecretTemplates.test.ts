/**
 * WP-12: how steps read secrets, outside the engine adapter.
 */
import { ApiCallStep } from '../../steps/core/ApiCallStep';
import { InvokeWorkflowStep } from '../../steps/core/InvokeWorkflowStep';
import { LogStep } from '../../steps/core/LogStep';
import { SecretRedactor, StepSecretValues } from '../../secrets/StepSecrets';

const logger = () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() });

const baseContext = (extra: Record<string, any> = {}): any => ({
  inputs: {},
  workflowInputs: {},
  variables: {},
  env: {},
  stepResults: {},
  outputs: {},
  logger: logger(),
  workflow: { id: 'test.flow@1.0.0', instanceId: 'parent-instance-7', nameSpace: 'test', name: 'flow', version: '1.0.0' },
  ...extra,
});

describe('a secret reference without resolved secrets', () => {
  it('fails the step instead of sending the reference text', async () => {
    const step = new LogStep('log', { message: 'token ${secrets.api.token}' });
    const context = baseContext();
    const result = await step.execute(context);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Secret "api.token" is not available to this step/);
    expect(context.logger.info).not.toHaveBeenCalled();
  });

  it('a marker input fails the same way', async () => {
    const step = new LogStep('log', { message: 'token ${input.token}' });
    const context = baseContext({ inputs: { token: { $secret: 'x.y' } }, workflowInputs: { token: { $secret: 'x.y' } } });
    const result = await step.execute(context);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Secret "x.y" is not available/);
  });
});

describe('api_call with secrets', () => {
  let fetchSpy: jest.SpyInstance;
  afterEach(() => fetchSpy?.mockRestore());

  it('protects the encoded basic credentials built from a secret', async () => {
    fetchSpy = jest.spyOn(globalThis as any, 'fetch').mockImplementation(async () =>
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const redactor = new SecretRedactor();
    redactor.add('db.password', 'password-value-1');
    const secrets = new StepSecretValues(new Map([['db.password', 'password-value-1']]), redactor);
    const context = baseContext();
    Object.defineProperty(context, 'secrets', { value: secrets, enumerable: false });

    const step = new ApiCallStep('call', {
      url: 'https://example.test/x',
      auth: { type: 'basic', username: 'svc', password: '${secrets.db.password}' },
    });
    const result = await step.execute(context);
    expect(result.success).toBe(true);
    const sent = (fetchSpy.mock.calls[0][1] as RequestInit).headers as Headers;
    const credentials = Buffer.from('svc:password-value-1').toString('base64');
    expect(sent.get('Authorization')).toBe(`Basic ${credentials}`);
    expect(redactor.redactString(`Basic ${credentials}`)).toBe('Basic [secret:basic-credentials]');
  });
});

describe('invoke_workflow', () => {
  it('tells the workflow service the child was started by this run', async () => {
    const startWorkflow = jest.fn(async () => ({ id: 'child-1' }));
    const context = baseContext({ reactoryContext: { getService: () => ({ startWorkflow }) } });
    const step = new InvokeWorkflowStep('child', { workflowId: 'test.child@1.0.0', input: { a: 1 } });
    const result = await step.execute(context);
    expect(result.success).toBe(true);
    expect(startWorkflow).toHaveBeenCalledWith(
      'test.child@1.0.0',
      { input: { a: 1 } },
      { origin: { kind: 'workflow', parentInstanceId: 'parent-instance-7' } },
    );
  });

  it('still says workflow when the parent run id is not known', async () => {
    const startWorkflow = jest.fn(async () => ({ id: 'child-1' }));
    const context = baseContext({
      reactoryContext: { getService: () => ({ startWorkflow }) },
      workflow: { id: 'x', instanceId: '', nameSpace: 'test', name: 'flow', version: '1.0.0' },
    });
    await new InvokeWorkflowStep('child', { workflowId: 'test.child@1.0.0' }).execute(context);
    expect(startWorkflow).toHaveBeenCalledWith('test.child@1.0.0', { input: {} }, { origin: { kind: 'workflow' } });
  });
});

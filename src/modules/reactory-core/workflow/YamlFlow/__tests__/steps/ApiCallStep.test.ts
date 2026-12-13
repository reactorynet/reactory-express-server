/**
 * ApiCallStep — accepted response status codes.
 *
 * Catalog workflow YAML writes the accepted codes as a top-level
 * `config.expectedStatusCodes`, but the step used to read only
 * `config.response.expectedStatus`. Every `api_call` step that listed a non-2xx
 * code therefore failed on it: a user-existence check with `[200, 404]` failed
 * on the 404 that means "no such user". These tests pin the alias, the
 * precedence of `response.expectedStatus`, and the validation of both keys.
 */

import { ApiCallStep } from '../../steps/core/ApiCallStep';
import { StepExecutionContext } from '../../steps/interfaces/IYamlStep';

const API_URL = 'https://api.example.test/users/check-exists';

function makeContext(): StepExecutionContext {
  return {
    inputs: {},
    workflowInputs: {},
    variables: {},
    env: {},
    stepResults: {},
    logger: { log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    workflow: { id: 'w', instanceId: 'i', nameSpace: 'ns', name: 'n', version: '1.0.0' },
  } as unknown as StepExecutionContext;
}

function jsonResponse(status: number, body: any = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// The installed @types/node predates global fetch on `Global`, so go through globalThis.
const globalWithFetch = globalThis as unknown as { fetch: typeof fetch };

describe('ApiCallStep expected status codes', () => {
  const realFetch = globalWithFetch.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    globalWithFetch.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalWithFetch.fetch = realFetch;
  });

  it('accepts a status listed in the top-level expectedStatusCodes', async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { exists: false }));
    const step = new ApiCallStep('checkExistingUser', {
      url: API_URL,
      method: 'POST',
      body: { email: 'someone@example.test' },
      expectedStatusCodes: [200, 404],
    });

    const result = await step.execute(makeContext());

    expect(result.success).toBe(true);
    expect(result.outputs.status).toBe(404);
    expect(result.outputs.response.body).toEqual({ exists: false });
  });

  it('still fails a non-2xx status when no expected codes are configured', async () => {
    fetchMock.mockResolvedValue(jsonResponse(404));
    const step = new ApiCallStep('call', { url: API_URL });

    const result = await step.execute(makeContext());

    expect(result.success).toBe(false);
    expect(result.error).toContain('Unexpected status code: 404');
  });

  it('fails a status that expectedStatusCodes does not list, even a 2xx', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200));
    const step = new ApiCallStep('createUser', {
      url: API_URL,
      method: 'POST',
      expectedStatusCodes: [201],
    });

    const result = await step.execute(makeContext());

    expect(result.success).toBe(false);
    expect(result.error).toBe('Unexpected status code: 200. Expected: 201');
  });

  it('lets response.expectedStatus take precedence over expectedStatusCodes', async () => {
    const step = new ApiCallStep('call', {
      url: API_URL,
      expectedStatusCodes: [404],
      response: { expectedStatus: [200] },
    });

    fetchMock.mockResolvedValueOnce(jsonResponse(404));
    const notFound = await step.execute(makeContext());
    expect(notFound.success).toBe(false);
    expect(notFound.error).toContain('Expected: 200');

    fetchMock.mockResolvedValueOnce(jsonResponse(200));
    const ok = await step.execute(makeContext());
    expect(ok.success).toBe(true);
  });

  it('keeps retryOnStatus working for codes outside expectedStatusCodes', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503))
      .mockResolvedValueOnce(jsonResponse(404, { exists: false }));
    const step = new ApiCallStep('call', {
      url: API_URL,
      expectedStatusCodes: [200, 404],
      retry: { maxRetries: 1, delay: 1, retryOnStatus: [503] },
    });

    const result = await step.execute(makeContext());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.outputs.status).toBe(404);
    expect(result.metadata?.attempts).toBe(2);
  });
});

describe('ApiCallStep.validateConfig expected status codes', () => {
  const step = new ApiCallStep('call', { url: API_URL });

  it('accepts a list of status codes under either key', () => {
    expect(step.validateConfig({ url: API_URL, expectedStatusCodes: [200, 404] })).toEqual({
      valid: true,
      errors: [],
      warnings: [],
    });
    expect(step.validateConfig({ url: API_URL, response: { expectedStatus: [201] } }).valid).toBe(true);
  });

  it('accepts the catalog onboarding step, whose url is a template', () => {
    const result = step.validateConfig({
      url: '${env.API_BASE_URL}/users/check-exists',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { email: '${input.userData.email}' },
      expectedStatusCodes: [200, 404],
    });
    expect(result.valid).toBe(true);
  });

  it('rejects an expectedStatusCodes value that is not an array', () => {
    const result = step.validateConfig({ url: API_URL, expectedStatusCodes: 404 });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('expectedStatusCodes must be an array');
  });

  it.each([
    ['a numeric string', ['404']],
    ['a fraction', [200.5]],
    ['a number below 100', [99]],
    ['a number above 599', [600]],
  ])('rejects an expectedStatusCodes entry that is %s', (_label, codes) => {
    const result = step.validateConfig({ url: API_URL, expectedStatusCodes: codes });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('expectedStatusCodes must contain only HTTP status codes (integers 100-599)');
  });

  it('applies the same entry check to response.expectedStatus', () => {
    const notArray = step.validateConfig({ url: API_URL, response: { expectedStatus: '200' } });
    expect(notArray.errors).toContain('response.expectedStatus must be an array');

    const badEntry = step.validateConfig({ url: API_URL, response: { expectedStatus: [200, 'ok'] } });
    expect(badEntry.errors).toContain(
      'response.expectedStatus must contain only HTTP status codes (integers 100-599)'
    );
  });

  it('warns when both keys are set, since expectedStatusCodes is then ignored', () => {
    const result = step.validateConfig({
      url: API_URL,
      expectedStatusCodes: [404],
      response: { expectedStatus: [200] },
    });
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain('expectedStatusCodes is ignored because response.expectedStatus is set');
  });

  it('warns that an empty list fails every response', () => {
    const result = step.validateConfig({ url: API_URL, expectedStatusCodes: [] });
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain('expectedStatusCodes is empty, so every response status will fail the step');
  });

  it('treats a null expectedStatusCodes as unset', () => {
    expect(step.validateConfig({ url: API_URL, expectedStatusCodes: null }).valid).toBe(true);
  });
});

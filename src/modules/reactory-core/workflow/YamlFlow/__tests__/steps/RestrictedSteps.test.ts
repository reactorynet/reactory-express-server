/**
 * The controls WP-21 adds to steps for restricted (user-authored) runs, and
 * that trusted runs are unaffected by them:
 *
 *   api_call        outbound address policy and the client allowlist
 *   service_invoke  allowlist of service methods
 *   delay           maximum duration
 *   validation      bounded regular expressions
 *
 * No test reaches the real network: the outbound policy's resolver and
 * transport are faked, and the trusted api_call path uses a mocked fetch.
 */

import { ApiCallStep } from '../../steps/core/ApiCallStep';
import { ServiceInvokeStep } from '../../steps/core/ServiceInvokeStep';
import { DelayStep } from '../../steps/core/DelayStep';
import { ValidationStep } from '../../steps/core/ValidationStep';
import { StepExecutionContext } from '../../steps/interfaces/IYamlStep';
import { WorkflowTrustTier } from '../../types/StepTrust';
import {
  OutboundTransport,
  TransportRequest,
  configureOutboundPolicy,
  resetOutboundPolicy,
} from '../../policy/OutboundPolicy';
import {
  allowServiceMethodForRestrictedWorkflows,
  isServiceMethodAllowedForRestrictedWorkflows,
  isServiceMethodAllowedInSharedRuns,
  listServiceMethodsAllowedForRestrictedWorkflows,
  revokeServiceMethodForRestrictedWorkflows,
} from '../../policy/ServiceInvokeAllowlist';
import { ENV_RESTRICTED_MAX_DELAY_MS, ENV_RESTRICTED_REGEX_TIMEOUT_MS } from '../../policy/RestrictedLimits';

const PUBLIC_V4 = '93.184.215.14';

function makeContext(tier: WorkflowTrustTier | undefined, reactoryContext: any = {}): StepExecutionContext {
  return {
    inputs: {},
    workflowInputs: {},
    variables: {},
    env: {},
    stepResults: {},
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    reactoryContext,
    workflow: { id: 'i-1', nameSpace: 'test', name: 'Restricted', version: '1.0.0', instanceId: 'i-1' },
    ...(tier ? { trustTier: tier } : {}),
  } as any;
}

describe('api_call', () => {
  const requests: TransportRequest[] = [];
  const resolve = jest.fn(async (host: string) => {
    const table: Record<string, string> = {
      'api.example.com': PUBLIC_V4,
      'internal.example.com': '10.20.30.40',
    };
    if (!table[host]) throw new Error(`ENOTFOUND ${host}`);
    return [{ address: table[host], family: 4 as const }];
  });
  const transport: OutboundTransport = async (req) => {
    requests.push(req);
    return {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ path: req.url.pathname, items: [1, 2] })),
    };
  };
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    requests.length = 0;
    resolve.mockClear();
    configureOutboundPolicy({ resolve, transport });
    fetchSpy = jest.spyOn(globalThis as any, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ via: 'fetch' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
  });

  afterEach(() => {
    resetOutboundPolicy();
    fetchSpy.mockRestore();
  });

  it('a restricted run calls a public address through the policy', async () => {
    const step = new ApiCallStep('call', {
      url: 'https://api.example.com/v1/items',
      method: 'POST',
      body: { a: 1 },
      auth: { type: 'bearer', token: 'abc' },
      response: { extract: ['items'] },
    });
    const result = await step.execute(makeContext('restricted'));

    expect(result.success).toBe(true);
    expect(result.outputs.status).toBe(200);
    expect(result.outputs.response.body).toEqual({ path: '/v1/items', items: [1, 2] });
    expect(result.outputs.response.extracted).toEqual({ items: [1, 2] });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ address: PUBLIC_V4, method: 'POST' });
    expect(requests[0].headers.authorization).toBe('Bearer abc');
    expect(requests[0].headers['content-type']).toBe('application/json');
    expect(requests[0].body?.toString()).toBe('{"a":1}');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:4000/graph',
    'http://internal.example.com/',
    'http://[::ffff:7f00:1]/',
    'http://2130706433/',
    'file:///etc/passwd',
    'https://api.example.com:2375/',
  ])('a restricted run cannot reach %s', async (url) => {
    const step = new ApiCallStep('call', { url, retry: { maxRetries: 3, delay: 1 } });
    const result = await step.execute(makeContext('restricted'));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not allowed|may not reach/);
    // A refusal is not retried.
    expect(result.outputs.attempts).toBe(1);
    expect(requests).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a restricted run may reach a host on its client's allowlist", async () => {
    const getSetting = jest.fn().mockReturnValue({ data: { allowedHosts: ['internal.example.com:8080'] } });
    const step = new ApiCallStep('call', { url: 'http://internal.example.com:8080/status' });
    const result = await step.execute(makeContext('restricted', { partner: { getSetting } }));

    expect(result.success).toBe(true);
    expect(requests[0].address).toBe('10.20.30.40');
    expect(getSetting).toHaveBeenCalledWith('workflow.restricted.outbound', { allowedHosts: [] }, false);
  });

  it('a trusted run is unaffected: it uses fetch and reaches any address', async () => {
    for (const tier of [undefined, 'trusted'] as const) {
      fetchSpy.mockClear();
      const step = new ApiCallStep('call', { url: 'http://127.0.0.1:4000/graph' });
      const result = await step.execute(makeContext(tier));

      expect(result.success).toBe(true);
      expect(result.outputs.response.body).toEqual({ via: 'fetch' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toBe('http://127.0.0.1:4000/graph');
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });
});

describe('service_invoke', () => {
  const SERVICE = 'test.WidgetService@1.0.0';
  const widgetService = {
    describe: jest.fn(async (params: any) => ({ described: params.id })),
    destroy: jest.fn(async () => true),
  };
  const getService = jest.fn((id: string) => (id === SERVICE ? widgetService : undefined));
  const reactoryContext = { getService };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    revokeServiceMethodForRestrictedWorkflows(SERVICE, 'describe');
  });

  it('no service opts in by default', () => {
    expect(listServiceMethodsAllowedForRestrictedWorkflows()).toEqual([]);
  });

  it('a restricted run calling a method that is not listed fails before the service is looked up', async () => {
    const step = new ServiceInvokeStep('svc', { service: SERVICE, method: 'destroy', params: { id: 'w1' } });
    const result = await step.execute(makeContext('restricted', reactoryContext));

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      `Service method "${SERVICE}.destroy" is not on the allowlist for restricted workflows; ` +
        'only methods a service has opted in can be called from a user-authored workflow',
    );
    expect(result.metadata).toMatchObject({ code: 'SERVICE_METHOD_NOT_ALLOWED' });
    expect(getService).not.toHaveBeenCalled();
    expect(widgetService.destroy).not.toHaveBeenCalled();
  });

  it('a restricted run may call a method the service registered', async () => {
    allowServiceMethodForRestrictedWorkflows(SERVICE, 'describe');
    const step = new ServiceInvokeStep('svc', { service: SERVICE, method: 'describe', params: { id: 'w1' } });
    const result = await step.execute(makeContext('restricted', reactoryContext));

    expect(result.success).toBe(true);
    expect(result.outputs).toEqual({ result: { described: 'w1' } });
    expect(widgetService.describe).toHaveBeenCalledWith({ id: 'w1' });

    // Opting in one method opens only that method.
    const other = new ServiceInvokeStep('svc2', { service: SERVICE, method: 'destroy' });
    expect((await other.execute(makeContext('restricted', reactoryContext))).success).toBe(false);
    expect(widgetService.destroy).not.toHaveBeenCalled();
  });

  it('the check uses the resolved service and method names', async () => {
    allowServiceMethodForRestrictedWorkflows(SERVICE, 'describe');
    const context = makeContext('restricted', reactoryContext);
    (context as any).variables = { method: 'destroy' };
    const step = new ServiceInvokeStep('svc', { service: SERVICE, method: '${variables.method}' });
    const result = await step.execute(context);
    expect(result.success).toBe(false);
    expect(widgetService.destroy).not.toHaveBeenCalled();
  });

  it('a trusted run may call any method', async () => {
    const step = new ServiceInvokeStep('svc', { service: SERVICE, method: 'destroy' });
    expect((await step.execute(makeContext(undefined, reactoryContext))).success).toBe(true);
    expect((await step.execute(makeContext('trusted', reactoryContext))).success).toBe(true);
    expect(widgetService.destroy).toHaveBeenCalledTimes(2);
  });

  it('registration accepts only a fully qualified service id and a plain method name', () => {
    expect(() => allowServiceMethodForRestrictedWorkflows('WidgetService', 'describe')).toThrow(/fully qualified/);
    expect(() => allowServiceMethodForRestrictedWorkflows(SERVICE, 'constructor')).toThrow(/is not a method name that can be allowed/);
    expect(() => allowServiceMethodForRestrictedWorkflows(SERVICE, '__proto__')).toThrow(/is not a method name that can be allowed/);
    expect(() => allowServiceMethodForRestrictedWorkflows(SERVICE, 'a.b')).toThrow(/is not a method name that can be allowed/);
    expect(isServiceMethodAllowedForRestrictedWorkflows(SERVICE, 'constructor')).toBe(false);
  });

  describe('in a shared run', () => {
    const shared = (tier: WorkflowTrustTier | undefined) => {
      const context = makeContext(tier, reactoryContext);
      Object.defineProperty(context, 'runAuthority', {
        value: Object.freeze({ shared: true, owners: [], starterSecrets: [], startedByRun: false }),
      });
      return context;
    };

    it('an allowed method is not open to shared runs unless its entry says so', async () => {
      allowServiceMethodForRestrictedWorkflows(SERVICE, 'describe');
      expect(isServiceMethodAllowedInSharedRuns(SERVICE, 'describe')).toBe(false);
      const step = new ServiceInvokeStep('svc', { service: SERVICE, method: 'describe', params: { id: 'w1' } });
      const result = await step.execute(shared('restricted'));
      expect(result.success).toBe(false);
      expect(result.metadata).toMatchObject({ code: 'SERVICE_METHOD_NOT_ALLOWED_IN_SHARED_RUN' });
      expect(getService).not.toHaveBeenCalled();
    });

    it('a method allowed for shared runs may be called, in either tier', async () => {
      allowServiceMethodForRestrictedWorkflows(SERVICE, 'describe', { sharedRuns: true });
      expect(isServiceMethodAllowedInSharedRuns(SERVICE, 'describe')).toBe(true);
      const step = new ServiceInvokeStep('svc', { service: SERVICE, method: 'describe', params: { id: 'w1' } });
      expect((await step.execute(shared('restricted'))).success).toBe(true);
      expect((await step.execute(shared('trusted'))).success).toBe(true);
    });

    it('a trusted shared run may not call an unlisted method', async () => {
      const step = new ServiceInvokeStep('svc', { service: SERVICE, method: 'destroy' });
      const result = await step.execute(shared('trusted'));
      expect(result.success).toBe(false);
      expect(widgetService.destroy).not.toHaveBeenCalled();
    });
  });
});

describe('delay', () => {
  afterEach(() => {
    delete process.env[ENV_RESTRICTED_MAX_DELAY_MS];
  });

  it('a restricted run may not wait longer than the maximum, 30 days by default', async () => {
    const step = new DelayStep('wait', { durationText: '31d' });
    const started = Date.now();
    const result = await step.execute(makeContext('restricted'));

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'Delay of 2678400000ms exceeds the 2592000000ms maximum for restricted workflows (REACTORY_WORKFLOW_RESTRICTED_MAX_DELAY_MS)',
    );
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('a restricted run may wait 30 days on the durable engine', async () => {
    const context = makeContext('restricted');
    (context as any).control = { supportsSuspend: true, eventPublished: false };
    const result = await new DelayStep('wait', { durationText: '30d' }).execute(context);

    expect(result.success).toBe(true);
    expect((result as any).control.sleep.until).toBeDefined();
    expect(result.outputs.delayDuration).toBe(2592000000);
  });

  it('the maximum is configurable', async () => {
    process.env[ENV_RESTRICTED_MAX_DELAY_MS] = '30';
    expect((await new DelayStep('wait', { duration: 31 }).execute(makeContext('restricted'))).success).toBe(false);
    const ok = await new DelayStep('wait', { duration: 30 }).execute(makeContext('restricted'));
    expect(ok.success).toBe(true);
    expect(ok.outputs.delayDuration).toBe(30);
  });

  it('a trusted run is not capped', async () => {
    process.env[ENV_RESTRICTED_MAX_DELAY_MS] = '5';
    const result = await new DelayStep('wait', { duration: 20 }).execute(makeContext('trusted'));
    expect(result.success).toBe(true);
    expect(result.outputs.delayDuration).toBe(20);
  });
});

describe('validation', () => {
  const SLOW_PATTERN = '^(a+)+$';
  const SLOW_VALUE = `${'a'.repeat(40)}!`;

  beforeEach(() => {
    process.env[ENV_RESTRICTED_REGEX_TIMEOUT_MS] = '50';
  });

  afterEach(() => {
    delete process.env[ENV_RESTRICTED_REGEX_TIMEOUT_MS];
  });

  it.each([
    ['list rules', { rules: [{ field: SLOW_VALUE, type: 'pattern', value: SLOW_PATTERN }] }],
    ['map rules', { data: { name: SLOW_VALUE }, rules: { patterns: { name: SLOW_PATTERN } } }],
    ['a schema pattern', { data: SLOW_VALUE, schema: { type: 'string', pattern: SLOW_PATTERN } }],
  ])('a restricted run stops a slow pattern in %s and fails the step', async (_label, config) => {
    const step = new ValidationStep('check', { ...config, failOnError: false });
    const started = Date.now();
    const result = await step.execute(makeContext('restricted'));

    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/did not finish within 50ms and was stopped/);
  });

  it('a restricted run still validates ordinary patterns', async () => {
    // These patterns must finish; a generous wall-clock bound keeps a busy runner from stopping them.
    process.env[ENV_RESTRICTED_REGEX_TIMEOUT_MS] = '10000';
    const step = new ValidationStep('check', {
      rules: [
        { field: 'someone@example.com', type: 'pattern', value: '^[^@]+@[^@]+$' },
        { field: 'nope', type: 'pattern', value: '^\\d+$', message: 'digits only' },
      ],
      failOnError: false,
    });
    const result = await step.execute(makeContext('restricted'));
    expect(result.success).toBe(true);
    expect(result.outputs.valid).toBe(false);
    expect(result.outputs.errors).toEqual(['digits only']);
  });

  it('a restricted run rejects an over-long pattern', async () => {
    const step = new ValidationStep('check', { rules: [{ field: 'x', type: 'pattern', value: 'x'.repeat(5000) }] });
    const result = await step.execute(makeContext('restricted'));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/restricted workflows allow at most 1000/);
  });

  it('a trusted run tests patterns with RegExp as before', async () => {
    const step = new ValidationStep('check', {
      rules: [{ field: 'x'.repeat(5000), type: 'pattern', value: 'x'.repeat(5000) }],
    });
    const result = await step.execute(makeContext('trusted'));
    expect(result.success).toBe(true);
    expect(result.outputs.valid).toBe(true);
  });
});

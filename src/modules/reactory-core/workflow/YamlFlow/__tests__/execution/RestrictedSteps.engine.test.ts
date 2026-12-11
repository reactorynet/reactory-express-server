/**
 * Steps WP-21 opens to restricted (user-authored) definitions, run on a real
 * workflow-es host:
 *
 *   1. api_call: a restricted run reaches a public address through the outbound
 *      policy and cannot reach a refused one; the same definition built trusted
 *      uses fetch as before.
 *   2. invoke_workflow: a restricted run starts a child through
 *      core.ReactoryWorkflowService in the context rebuilt from the run's own
 *      identity, so the service's start check decides. A run whose identity may
 *      not start a workflow cannot start it; one it may start, it can.
 *   3. service_invoke: an unlisted method fails the step in a restricted run.
 *
 * Nothing here reaches the network: the outbound policy's resolver and
 * transport are faked, and the trusted path's fetch is mocked.
 */

const mockContextFactory = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

jest.mock('@reactory/server-modules/reactory-core/workflow/InstanceResourceManager', () => {
  const registry = new Map<string, any>();
  class InstanceResourceManager {
    constructor(_ns: string, _name: string, _version: string, private readonly instanceId: string) {}
    static register(id: string, manager: any) { registry.set(id, manager); }
    static forInstance(id: string) { return registry.get(id) || null; }
    static unregister(id: string) { registry.delete(id); }
    debug() {}
    info() {}
    warn() {}
    error() {}
    async close() { registry.delete(this.instanceId); }
  }
  return { __esModule: true, InstanceResourceManager };
});

import {
  configureWorkflow,
  MemoryPersistenceProvider,
  WorkflowInstance,
} from '@reactorynet/workflow-es';
import { buildYamlWorkflowClass, engineWorkflowId } from '../../YamlFlowBuilder';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../execution/WorkflowIdentity';
import { WorkflowTrustTier } from '../../types/StepTrust';
import { OutboundTransport, TransportRequest, configureOutboundPolicy, resetOutboundPolicy } from '../../policy/OutboundPolicy';
import ReactoryWorkflowService from '../../../../services/Workflow/ReactoryWorkflowService';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../access/WorkflowAccessService';

const COMPLETE = 2;
const TERMINATED = 3;
const DEAD_LETTERED = 4;

jest.setTimeout(30000);

const SYSTEM_CONTEXT: any = { id: 'system-context', user: null, partner: null };
const CLIENT = { _id: 'c1c1c1c1c1c1c1c1c1c1c1c1', key: 'client-a' };
const membership = (roles: string[]) => ({
  clientId: CLIENT._id,
  organizationId: null as string | null,
  businessUnitId: null as string | null,
  roles,
  enabled: true,
});
const USER = { _id: 'a00000000000000000000001', email: 'user@example.test', memberships: [membership(['USER'])] };

/** Registry entries as the runner reports them; the access service reads `roles`. */
const OPEN = { nameSpace: 'core', name: 'CodeOpen', version: '1.0.0', category: 'workflow', component: { id: 'core.CodeOpen@1.0.0' } };
const LOCKED = {
  nameSpace: 'core',
  name: 'CodeLocked',
  version: '1.0.0',
  category: 'workflow',
  roles: ['ADMIN'],
  component: { id: 'core.CodeLocked@1.0.0' },
};

const fakeRunner = {
  isInitialized: (): boolean => true,
  initialize: async (): Promise<void> => undefined,
  getRegisteredWorkflows: (): any[] => [OPEN, LOCKED],
  getWorkflowInstance: (): undefined => undefined,
  startWorkflow: jest.fn(async () => 'child-instance-1'),
};

/** The context the identity is rebuilt into; createWorkflowContext sets user and partner on it. */
function rebuiltContext(): any {
  const context: any = {
    id: 'rebuilt-context',
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    hasRole: () => false,
    colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
  };
  context.getService = (id: string) => {
    if (id === WORKFLOW_ACCESS_SERVICE_ID) {
      return new WorkflowAccessService(
        { platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [] },
        context,
      );
    }
    if (id === 'core.ReactoryWorkflowService@1.0.0') {
      const service = new ReactoryWorkflowService({}, context);
      (service as any).workflowRunner = fakeRunner;
      return service;
    }
    return undefined;
  };
  return context;
}

const PUBLIC_V4 = '93.184.215.14';

function definition(name: string, steps: any[]) {
  return { nameSpace: 'test', name, version: '1.0.0', steps };
}

function freshData() {
  return {
    inputs: {},
    variables: {},
    stepResults: {},
    env: {},
    outputs: {},
    __identity: { userId: USER._id, userEmail: USER.email, partnerKey: CLIENT.key },
  };
}

async function runToEnd(persistence: MemoryPersistenceProvider, id: string): Promise<WorkflowInstance> {
  const start = Date.now();
  while (Date.now() - start < 20000) {
    const instance = await persistence.getWorkflowInstance(id);
    if (instance && [COMPLETE, TERMINATED, DEAD_LETTERED].includes(instance.status)) return instance;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`instance ${id} did not finish`);
}

describe('steps opened to restricted definitions, on the engine', () => {
  let persistence: MemoryPersistenceProvider;
  let host: any;
  const requests: TransportRequest[] = [];
  const transport: OutboundTransport = async (req) => {
    requests.push(req);
    return { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
  };
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    requests.length = 0;
    fakeRunner.startWorkflow.mockClear();
    mockContextFactory.mockReset().mockImplementation(async () => rebuiltContext());
    setWorkflowIdentityLoaders({
      findUserById: async (id: string) => (id === USER._id ? (USER as any) : null),
      findUserByEmail: async (email: string) => (email === USER.email ? (USER as any) : null),
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    clearWorkflowContextCache();
    configureOutboundPolicy({
      resolve: async (host: string) => {
        if (host === 'api.example.com') return [{ address: PUBLIC_V4, family: 4 }];
        throw new Error(`ENOTFOUND ${host}`);
      },
      transport,
    });
    fetchSpy = jest.spyOn(globalThis as any, 'fetch').mockImplementation(async () =>
      new Response('{"via":"fetch"}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    persistence = new MemoryPersistenceProvider();
    configureYamlFlowRuntime({ registry: new YamlStepRegistry(), systemContext: SYSTEM_CONTEXT });
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    resetWorkflowIdentityLoaders();
    resetOutboundPolicy();
    fetchSpy.mockRestore();
  });

  async function run(def: any, tier: WorkflowTrustTier): Promise<WorkflowInstance> {
    const config = configureWorkflow({ pollIntervalMs: 1000 });
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    host.registerWorkflow(buildYamlWorkflowClass(def, tier));
    await host.start();
    const id = await host.startWorkflow(engineWorkflowId(def), def.version, freshData());
    return runToEnd(persistence, id);
  }

  const errorsOf = (instance: WorkflowInstance) => ((instance.data as any).__errors || []) as Array<{ stepId: string; message: string }>;

  describe('api_call', () => {
    it('a restricted run reaches a public address and cannot reach a refused one', async () => {
      const instance = await run(
        definition('outbound', [
          { id: 'public', type: 'api_call', config: { url: 'https://api.example.com/data' } },
          {
            id: 'metadata',
            type: 'api_call',
            config: { url: 'http://169.254.169.254/latest/meta-data/' },
            dependsOn: ['public'],
            continueOnError: true,
          },
          {
            id: 'loopback',
            type: 'api_call',
            config: { url: 'http://localhost:4000/graph' },
            dependsOn: ['metadata'],
            continueOnError: true,
          },
        ]),
        'restricted',
      );

      expect(instance.status).toBe(COMPLETE);
      const results = (instance.data as any).stepResults;
      expect(results.public.success).toBe(true);
      expect(results.public.outputs.response.body).toEqual({ ok: true });
      expect(results.metadata.success).toBe(false);
      expect(results.loopback.success).toBe(false);
      expect(errorsOf(instance)).toEqual([
        { stepId: 'metadata', message: expect.stringMatching(/169\.254\.169\.254 is a metadata address/) },
        { stepId: 'loopback', message: expect.stringMatching(/port 4000 is not allowed for localhost/) },
      ]);
      expect(requests.map((r) => r.address)).toEqual([PUBLIC_V4]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('the same call in a trusted run uses fetch and is not checked', async () => {
      const instance = await run(
        definition('outbound-trusted', [{ id: 'loopback', type: 'api_call', config: { url: 'http://localhost:4000/graph' } }]),
        'trusted',
      );
      expect(instance.status).toBe(COMPLETE);
      expect((instance.data as any).stepResults.loopback.success).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(0);
    });
  });

  describe('invoke_workflow', () => {
    it('a restricted run cannot start a workflow its identity may not start', async () => {
      const instance = await run(
        definition('invoke-locked', [
          { id: 'child', type: 'invoke_workflow', config: { workflowId: 'core.CodeLocked@1.0.0' }, continueOnError: true },
        ]),
        'restricted',
      );

      expect(instance.status).toBe(COMPLETE);
      expect((instance.data as any).stepResults.child.success).toBe(false);
      expect(errorsOf(instance)).toEqual([
        { stepId: 'child', message: expect.stringMatching(/Workflow not registered: id="core.CodeLocked@1.0.0"/) },
      ]);
      expect(fakeRunner.startWorkflow).not.toHaveBeenCalled();
    });

    it('a restricted run starts a workflow its identity may start, as that identity', async () => {
      const instance = await run(
        definition('invoke-open', [{ id: 'child', type: 'invoke_workflow', config: { workflowId: 'core.CodeOpen@1.0.0', input: { a: 1 } } }]),
        'restricted',
      );

      expect(instance.status).toBe(COMPLETE);
      expect((instance.data as any).stepResults.child.outputs).toEqual({ instanceId: 'child-instance-1', status: 'RUNNING' });
      expect(fakeRunner.startWorkflow).toHaveBeenCalledTimes(1);
      const [workflowId, version, input, startContext] = fakeRunner.startWorkflow.mock.calls[0] as any[];
      expect([workflowId, version, input]).toEqual(['core.CodeOpen@1.0.0', '1.0.0', { input: { a: 1 } }]);
      // The child is started in the context rebuilt from the run's identity.
      expect(startContext.id).toBe('rebuilt-context');
      expect(startContext.user).toBe(USER);
      expect(startContext.partner).toBe(CLIENT);
      // Recorded as started by this run (WP-12), not as a manual start.
      const origin = (fakeRunner.startWorkflow.mock.calls[0] as any[])[5];
      expect(origin).toEqual({ kind: 'workflow', parentInstanceId: instance.id });
    });
  });

  describe('service_invoke', () => {
    it('a restricted run calling an unlisted method fails the step', async () => {
      const instance = await run(
        definition('invoke-service', [
          {
            id: 'svc',
            type: 'service_invoke',
            config: { service: 'core.ReactoryWorkflowService@1.0.0', method: 'startWorkflow', params: 'core.CodeOpen@1.0.0' },
            continueOnError: true,
          },
        ]),
        'restricted',
      );

      expect(instance.status).toBe(COMPLETE);
      expect(errorsOf(instance)).toEqual([
        { stepId: 'svc', message: expect.stringMatching(/is not on the allowlist for restricted workflows/) },
      ]);
      expect(fakeRunner.startWorkflow).not.toHaveBeenCalled();
    });
  });
});

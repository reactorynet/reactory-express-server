/**
 * The `workflows` folder of the data root under `/cdn` (WP-04).
 *
 * Boots the real `CDNRouter` over a temporary data root laid out as the engine
 * writes it, with passport stubbed (the strategy stack needs a live database)
 * and, behind it, the real `ReactoryWorkflowService` and
 * `core.WorkflowAccessService` deciding who may see a run. The runner is a
 * stand-in whose lifecycle manager reads runs from a MongoDB-shaped provider.
 *
 * Callers (all in client A unless named):
 * - anonymous: no credentials, so the anonymous strategy's guest;
 * - alice, bob: ordinary users; alice started `run-alice`, bob `run-bob`;
 * - operator: WORKFLOW_OPERATOR of client A;
 * - admin: WORKFLOW_ADMIN of client A;
 * - admin-b: WORKFLOW_ADMIN of client B, acting in client B.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import express from 'express';

const mockRunner: any = {};

jest.mock('../../../modules/reactory-core/workflow/WorkflowRunner/WorkflowRunner', () => ({
  WorkflowRunner: { getInstance: jest.fn(() => mockRunner) },
}));

jest.mock('../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const CLIENT_A = { _id: 'ca0000000000000000000000', key: 'client-a' };
const CLIENT_B = { _id: 'cb0000000000000000000000', key: 'client-b' };

const membership = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});

const user = (id: string, email: string, client: { _id: string }, roles: string[]) => ({
  _id: id, id, email, anon: false, memberships: [membership(client, roles)],
});

const USERS: Record<string, { user: any; partner: any }> = {
  alice: { user: user('a00000000000000000000001', 'alice@example.test', CLIENT_A, ['USER']), partner: CLIENT_A },
  bob: { user: user('a00000000000000000000002', 'bob@example.test', CLIENT_A, ['USER']), partner: CLIENT_A },
  operator: { user: user('a00000000000000000000003', 'operator@example.test', CLIENT_A, ['USER', 'WORKFLOW_OPERATOR']), partner: CLIENT_A },
  admin: { user: user('a00000000000000000000004', 'admin@example.test', CLIENT_A, ['USER', 'WORKFLOW_ADMIN']), partner: CLIENT_A },
  'admin-b': { user: user('a00000000000000000000005', 'admin-b@example.test', CLIENT_B, ['USER', 'WORKFLOW_ADMIN']), partner: CLIENT_B },
};

/**
 * Stands in for `passport.authenticate(['jwt','anonymous'])` and for the
 * request middleware that builds `req.context` (with the client the tenant
 * check resolved). With no `x-test-user` the anonymous strategy's guest is
 * attached, as the real stack does.
 */
jest.mock('passport', () => ({
  __esModule: true,
  default: {
    authenticate: () => (req: any, _res: any, next: any) => {
      const caller = (global as any).__cdnCallers?.[req.headers['x-test-user'] as string];
      req.user = caller ? caller.user : { id: -1, roles: ['ANON'], anon: true, hasRole: () => false };
      req.context = (global as any).__cdnContextFor(caller?.partner ?? CLIENT_A_FOR_ANON);
      next();
    },
  },
}));

// Referenced lazily from the passport stub.
const CLIENT_A_FOR_ANON = { _id: 'ca0000000000000000000000', key: 'client-a' };

const DEFINITION = 'core.Sample@1.0.0';
const CATALOG = '/workflows/catalog/core/Sample/1.0.0';

const run = (id: string, initiator: any) => ({
  _id: id,
  workflowDefinitionId: DEFINITION,
  version: '1.0.0',
  status: 2,
  createTime: new Date('2026-12-01T12:00:00Z'),
  tenantId: CLIENT_A.key,
  data: { __identity: { userId: initiator._id, userEmail: initiator.email, partnerKey: CLIENT_A.key } },
  executionPointers: [] as any[],
});

const removeTree = (target: string): void => {
  if (!fs.existsSync(target)) return;
  for (const name of fs.readdirSync(target)) {
    const child = path.join(target, name);
    if (fs.lstatSync(child).isDirectory()) removeTree(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(target);
};

describe('CDNRouter: the workflows folder', () => {
  let dataRoot: string;
  let server: http.Server;
  let port: number;
  let lifecycleManager: any;

  /** Raw GET with a LITERAL path, so encodings reach Express byte for byte. */
  const get = (
    requestPath: string,
    caller?: string,
  ): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/cdn${requestPath}`,
          method: 'GET',
          headers: caller ? { 'x-test-user': caller } : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk as Buffer));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  const write = (relative: string, content: string | Buffer) => {
    const file = path.join(dataRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  beforeEach((done) => {
    jest.resetModules();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-cdn-files-'));

    write('/workflows/schedules/core.sample-1.0.0-schedule.yaml', 'properties:\n  apiKey: sk-schedule-secret\n');
    write(`${CATALOG}/Sample.yaml`, 'steps: []\n# definition-secret\n');
    write(`${CATALOG}/logs/run-alice.log`, 'alice log line\n');
    write(`${CATALOG}/logs/run-alice1.log`, 'alice rotated segment\n');
    write(`${CATALOG}/logs/run-bob.log`, 'bob log line\n');
    write(`${CATALOG}/logs/run-alice.log.gz`, zlib.gzipSync('alice log gz\n'));
    // Alice's run id under another workflow's folder: not where her run's log lives.
    write('/workflows/catalog/core/Other/1.0.0/logs/run-alice.log', 'misplaced log\n');
    write('/workflows/artifacts/playwright/run-alice/session-1/shot.png', 'PNGDATA');
    write('/workflows/artifacts/playwright/run-alice/session-1/session.json', '{"history":[]}');
    write('/workflows/artifacts/playwright/run-bob/session-2/shot.png', 'BOBPNG');
    write('/workflows/termination-outbox.jsonl', '{"outbox":"engine-state"}\n');
    write('/workflows/archive/core/Sample/1.0.0/2026-10/logs/run-old.log.gz', zlib.gzipSync('archived log line\n'));
    write('/themes/dark.css', 'body{}');
    write('/fonts/sans.woff2', 'FONT');

    delete process.env.REACTORY_DATA;
    process.env.APP_DATA_ROOT = dataRoot;

    /* eslint-disable @typescript-eslint/no-var-requires */
    const ReactoryWorkflowService = require('../../../modules/reactory-core/services/Workflow/ReactoryWorkflowService').default;
    const { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } = require('../../../modules/reactory-core/workflow/access/WorkflowAccessService');
    const { WorkflowLifecycleManager } = require('../../../modules/reactory-core/workflow/LifecycleManager/LifecycleManager');
    const { fakeMongoInstanceProvider } = require('../../../modules/reactory-core/workflow/LifecycleManager/__tests__/support/fakeMongoInstanceProvider');
    const { clearArchivePathCache } = require('../serveArchivedWorkflowLog');
    const { clearWorkflowFilesPathCache } = require('../serveWorkflowFiles');
    /* eslint-enable @typescript-eslint/no-var-requires */
    clearArchivePathCache();
    clearWorkflowFilesPathCache();

    lifecycleManager = new WorkflowLifecycleManager();
    lifecycleManager.setPersistence(fakeMongoInstanceProvider([
      run('run-alice', USERS.alice.user),
      run('run-bob', USERS.bob.user),
    ]));
    Object.assign(mockRunner, {
      isInitialized: () => true,
      initialize: jest.fn(),
      getLifecycleManager: () => lifecycleManager,
      getRegisteredWorkflows: (): any[] => [],
    });

    (global as any).__cdnCallers = USERS;
    (global as any).__cdnContextFor = (partner: any) => {
      const context: any = { partner, log: jest.fn(), colors: { green: (t: string) => t } };
      context.getService = (id: string) => {
        if (id === WORKFLOW_ACCESS_SERVICE_ID) {
          return new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async (): Promise<string[]> => [], findBusinessUnits: async (): Promise<any[]> => [] }, context);
        }
        if (id === 'core.ReactoryWorkflowService@1.0.0') return new ReactoryWorkflowService({}, context);
        return undefined;
      };
      return context;
    };

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const router = require('../CDNRouter').default;
    const app = express();
    app.use('/cdn', router);
    server = app.listen(0, () => {
      const address = server.address();
      port = typeof address === 'object' && address ? address.port : 0;
      done();
    });
  });

  afterEach((done) => {
    delete process.env.APP_DATA_ROOT;
    delete (global as any).__cdnCallers;
    delete (global as any).__cdnContextFor;
    lifecycleManager.stop().finally(() => {
      server.close(() => {
        removeTree(dataRoot);
        done();
      });
    });
  });

  // ── Engine files: never served, to anyone ────────────────────────────────

  const ENGINE_FILES = [
    ['a schedule file', '/workflows/schedules/core.sample-1.0.0-schedule.yaml', 'sk-schedule-secret'],
    ['a catalog definition', `${CATALOG}/Sample.yaml`, 'definition-secret'],
    ['the termination outbox', '/workflows/termination-outbox.jsonl', 'engine-state'],
    ['the schedules folder', '/workflows/schedules/', 'sk-schedule-secret'],
    ['the workflows folder', '/workflows/', 'schedules'],
    ['a rotated live log segment', `${CATALOG}/logs/run-alice1.log`, 'alice rotated segment'],
    ['a compressed copy beside the live log', `${CATALOG}/logs/run-alice.log.gz`, 'alice log gz'],
  ] as const;

  const SPELLINGS = (plain: string): Array<[string, string]> => [
    ['plain', plain],
    ['percent-encoded "w"', plain.replace('/workflows/', '/%77orkflows/')],
    ['percent-encoded slash', plain.replace('/workflows/', '/workflows%2F')],
    ['double slash', plain.replace('/workflows/', '/workflows//')],
    ['dot segment', plain.replace('/workflows/', '/workflows/./')],
    ['case variant', plain.replace('/workflows/', '/Workflows/')],
    ['traversal from themes', plain.replace('/workflows/', '/themes/../workflows/')],
    ['encoded traversal', plain.replace('/workflows/', '/themes/%2e%2e/workflows/')],
  ];

  describe.each(ENGINE_FILES)('%s', (_label, plain, marker) => {
    it.each(SPELLINGS(plain))('is refused when spelled %s, to anonymous and signed-in callers', async (_spelling, requestPath) => {
      for (const caller of [undefined, 'alice', 'operator', 'admin']) {
        // eslint-disable-next-line no-await-in-loop
        const response = await get(requestPath, caller);
        expect([response.status, caller]).not.toEqual([200, caller]);
        expect(response.body).not.toContain(marker);
      }
    });
  });

  it('answers 404 for engine files, even to a workflow admin', async () => {
    expect((await get('/workflows/schedules/core.sample-1.0.0-schedule.yaml', 'admin')).status).toBe(404);
    expect((await get(`${CATALOG}/Sample.yaml`, 'admin')).status).toBe(404);
    expect((await get(`${CATALOG}/Sample.yaml`)).status).toBe(404);
  });

  // ── Live run logs: only to callers who may see the run ───────────────────

  const LIVE_LOG = `${CATALOG}/logs/run-alice.log`;

  it.each([
    ['its initiator', 'alice'],
    ['a workflow operator of its client', 'operator'],
    ['a workflow admin of its client', 'admin'],
  ])('serves a live run log to %s, as text', async (_label, caller) => {
    const response = await get(LIVE_LOG, caller);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toBe('alice log line\n');
  });

  it.each([
    ['another user of the client', 'bob'],
    ['a workflow admin of another client', 'admin-b'],
  ])('refuses a live run log to %s', async (_label, caller) => {
    const response = await get(LIVE_LOG, caller);
    expect(response.status).toBe(404);
    expect(response.body).not.toContain('alice log line');
  });

  it('refuses a live run log to an anonymous caller', async () => {
    const response = await get(LIVE_LOG);
    expect(response.status).toBe(401);
    expect(response.body).not.toContain('alice log line');
  });

  it.each(SPELLINGS(LIVE_LOG))('decides a live log spelled %s the same way', async (_spelling, requestPath) => {
    const own = await get(requestPath, 'alice');
    const other = await get(requestPath, 'bob');
    // Spellings that do not resolve inside the static root never reach a file.
    if (own.status === 200) expect(own.body).toBe('alice log line\n');
    expect(other.status).not.toBe(200);
    expect(other.body).not.toContain('alice log line');
    expect((await get(requestPath)).body).not.toContain('alice log line');
  });

  it('serves the encoded spelling to the initiator', async () => {
    const response = await get(LIVE_LOG.replace('/workflows/', '/%77orkflows/'), 'alice');
    expect(response.status).toBe(200);
    expect(response.body).toBe('alice log line\n');
  });

  it('serves only the log at the run\'s own location', async () => {
    const response = await get('/workflows/catalog/core/Other/1.0.0/logs/run-alice.log', 'alice');
    expect(response.status).toBe(404);
    expect(response.body).not.toContain('misplaced log');
  });

  it('answers 404 for files of a run that cannot be found, even to an administrator', async () => {
    // With no run record there is no client to check the caller against.
    write(`${CATALOG}/logs/run-ghost.log`, 'ghost log\n');
    write('/workflows/artifacts/playwright/default/session-9/shot.png', 'GHOSTPNG');
    for (const caller of ['alice', 'admin', 'admin-b', 'operator']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await get(`${CATALOG}/logs/run-ghost.log`, caller)).status).toBe(404);
      // eslint-disable-next-line no-await-in-loop
      expect((await get('/workflows/artifacts/playwright/default/session-9/shot.png', caller)).status).toBe(404);
    }
  });

  // ── Browser-automation artifacts: same rule, by the run in their path ───

  const ARTIFACT = '/workflows/artifacts/playwright/run-alice/session-1/shot.png';

  it('serves a run\'s artifacts to its initiator and to an operator, sandboxed', async () => {
    for (const caller of ['alice', 'operator']) {
      // eslint-disable-next-line no-await-in-loop
      const response = await get(ARTIFACT, caller);
      expect(response.status).toBe(200);
      expect(response.body).toBe('PNGDATA');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-security-policy']).toContain('sandbox');
    }
  });

  it('refuses a run\'s artifacts to another user and to an anonymous caller', async () => {
    expect((await get(ARTIFACT, 'bob')).status).toBe(404);
    expect((await get('/workflows/artifacts/playwright/run-bob/session-2/shot.png', 'alice')).status).toBe(404);
    expect((await get('/workflows/artifacts/playwright/run-alice/session-1/session.json', 'bob')).body).not.toContain('history');
    expect((await get(ARTIFACT)).status).toBe(401);
  });

  it('refuses an artifacts folder listing', async () => {
    expect((await get('/workflows/artifacts/playwright/run-alice/session-1/', 'alice')).status).toBe(404);
    expect((await get('/workflows/artifacts/playwright/run-alice/', 'alice')).status).toBe(404);
  });

  // ── Archived logs: same rule ──────────────────────────────────────────────

  const ARCHIVED = '/workflows/archive/core/Sample/1.0.0/2026-10/logs/run-old.log.gz';

  it('serves an archived log of a run no longer listed only to administrators and operators', async () => {
    for (const caller of ['admin', 'operator']) {
      // eslint-disable-next-line no-await-in-loop
      const response = await get(ARCHIVED, caller);
      expect(response.status).toBe(200);
      expect(response.body).toBe('archived log line\n');
    }
    expect((await get(ARCHIVED, 'alice')).status).toBe(404);
    expect((await get(ARCHIVED)).status).toBe(401);
  });

  // ── Everything else under /cdn ────────────────────────────────────────────

  it('leaves themes and fonts served as before, without credentials', async () => {
    const css = await get('/themes/dark.css');
    expect(css.status).toBe(200);
    expect(css.body).toBe('body{}');
    const font = await get('/fonts/sans.woff2');
    expect(font.status).toBe(200);
    expect(font.body).toBe('FONT');
  });
});

/**
 * The client middleware keeps a checked application in memory for five
 * minutes and answers from that copy: `apiStatus` reads `context.partner.routes`
 * and its settings. A change an administrator stores through SystemService
 * must reach the next request of a caller that is already cached, while other
 * applications keep their entries and the credential check stays as it was.
 */
import { ReactoryClientAuthenticationMiddleware } from '../ReactoryClient';
import { clearValidatedClients, getValidatedClient } from '../validatedClientCache';
import ReactoryClient from '@reactory/server-modules/reactory-core/models/ReactoryClient';
import PasswordHasher from '@reactory/server-core/authentication/password/PasswordHasher';
import SystemService from '@reactory/server-modules/reactory-core/services/SystemService';

jest.mock('@reactory/server-core/modules', () => ({ enabled: [] }));
jest.mock('@reactory/server-core/graph/ReactoryApolloClient', () => ({ queryGraph: jest.fn(), mutateGraph: jest.fn() }));

const SECRET_A = 'app-a-secret';
const SECRET_B = 'app-b-secret';

/** The stored applications, as plain records: each load builds a new document, as the database would. */
let stored: Record<string, any>;

const load = (record: any) => {
  if (!record) return null;
  const doc: any = new ReactoryClient(JSON.parse(JSON.stringify(record)));
  doc.save = jest.fn(async () => {
    stored[doc.key] = { ...stored[doc.key], routes: JSON.parse(JSON.stringify(doc.routes)) };
    return doc;
  });
  return doc;
};

const query = (record: any) => ({
  then: (fn?: any, onError?: any) => Promise.resolve(load(record)).then(fn, onError),
  exec: () => Promise.resolve(load(record)),
});

/** Runs the middleware for one request and says what it did. */
const request = (key: string, secret: string, origin = 'https://admin.example.test') =>
  new Promise<{ status?: number; partner?: any }>((resolve) => {
    const req: any = {
      headers: { 'x-client-key': key, 'x-client-pwd': secret, origin },
      query: {},
      context: {},
      originalUrl: '/graph',
      url: '/graph',
      method: 'POST',
    };
    const res: any = {
      status: (code: number) => ({ send: () => resolve({ status: code }), render: () => resolve({ status: code }) }),
    };
    ReactoryClientAuthenticationMiddleware(req, res, () => resolve({ partner: req.context.partner }));
  });

const routeTitles = (partner: any) => (partner.routes || []).map((route: any) => route.title);

let findOne: jest.SpyInstance;
let validatePassword: jest.SpyInstance;

beforeAll(async () => {
  const [hashA, hashB] = await Promise.all([PasswordHasher.hash(SECRET_A, 1000), PasswordHasher.hash(SECRET_B, 1000)]);
  stored = {
    'app-a': { _id: '64b0000000000000000000a1', key: 'app-a', name: 'App A', password: hashA, routes: [{ id: 'home', key: 'home', path: '/', title: 'Home', public: true }] },
    'app-b': { _id: '64b0000000000000000000b1', key: 'app-b', name: 'App B', password: hashB, routes: [{ id: 'home', key: 'home', path: '/', title: 'B Home', public: true }] },
  };
});

beforeEach(() => {
  clearValidatedClients();
  findOne = jest.spyOn(ReactoryClient, 'findOne').mockImplementation(((filter: any) => query(stored[filter?.key])) as any);
  jest.spyOn(ReactoryClient, 'findById').mockImplementation(((id: any) =>
    query(Object.values(stored).find((record: any) => record._id === String(id)))) as any);
  validatePassword = jest.spyOn((ReactoryClient as any).prototype, 'validatePassword');
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a stored change to an application reaches cached callers', () => {
  it('serves a route edited through updateRoute on the next request of a cached caller', async () => {
    const first = await request('app-a', SECRET_A);
    expect(routeTitles(first.partner)).toEqual(['Home']);

    // Cached: the second request does not load the application again.
    await request('app-a', SECRET_A);
    expect(findOne).toHaveBeenCalledTimes(1);

    // What the ReactoryClientUpdateRoute mutation calls.
    await new SystemService({} as any, { partner: first.partner } as any)
      .updateRoute(stored['app-a']._id, 'home', { title: 'Welcome' });
    expect(stored['app-a'].routes[0].title).toBe('Welcome');

    const next = await request('app-a', SECRET_A);
    expect(next.status).toBeUndefined();
    expect(routeTitles(next.partner)).toEqual(['Welcome']);
    expect(findOne).toHaveBeenCalledTimes(2);
  });

  it('drops the entries of every caller of that application', async () => {
    const one = await request('app-a', SECRET_A, 'https://one.example.test');
    await request('app-a', SECRET_A, 'https://two.example.test');

    await new SystemService({} as any, { partner: one.partner } as any)
      .updateRoute(stored['app-a']._id, 'home', { title: 'Again' });

    expect(routeTitles((await request('app-a', SECRET_A, 'https://one.example.test')).partner)).toEqual(['Again']);
    expect(routeTitles((await request('app-a', SECRET_A, 'https://two.example.test')).partner)).toEqual(['Again']);
  });

  it('keeps the cache entries of other applications', async () => {
    const a = await request('app-a', SECRET_A);
    const b = await request('app-b', SECRET_B);
    const cacheKeyB = `app-b:${SECRET_B}:`;
    expect(getValidatedClient(cacheKeyB)).toBe(b.partner);

    await new SystemService({} as any, { partner: a.partner } as any)
      .updateRoute(stored['app-a']._id, 'home', { title: 'Changed' });

    expect(getValidatedClient(cacheKeyB)).toBe(b.partner);
    const loadsBefore = findOne.mock.calls.length;
    const bAgain = await request('app-b', SECRET_B);
    expect(bAgain.partner).toBe(b.partner);
    expect(findOne.mock.calls.length).toBe(loadsBefore);
  });

  it('checks the credential again after the entry is dropped', async () => {
    const a = await request('app-a', SECRET_A);
    expect(validatePassword).toHaveBeenCalledTimes(1);

    await new SystemService({} as any, { partner: a.partner } as any)
      .updateRoute(stored['app-a']._id, 'home', { title: 'Checked' });

    expect((await request('app-a', 'wrong-secret')).status).toBe(401);
    expect((await request('app-a', SECRET_A)).partner).toBeDefined();
    expect(validatePassword).toHaveBeenCalledTimes(3);
  });
});

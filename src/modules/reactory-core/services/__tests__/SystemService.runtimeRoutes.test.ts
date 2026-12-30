import mongoose from 'mongoose';
import SystemService from '../SystemService';
import { ReactoryClient } from '@reactory/server-modules/reactory-core/models';

jest.mock('@reactory/server-core/modules', () => ({ enabled: [] }));
jest.mock('@reactory/server-core/graph/ReactoryApolloClient', () => ({ queryGraph: jest.fn(), mutateGraph: jest.fn() }));
jest.mock('@reactory/server-modules/reactory-core/models', () => ({ ReactoryClient: { findById: jest.fn() }, Menu: {} }));
jest.mock('../ThemeService', () => ({ ThemeService: {} }));

const configured = { key: 'forms', path: '/forms/:formId', componentFqn: 'core.Forms@1.0.0' };
const runtime = { key: 'artifact-a', path: '/a', componentFqn: 'core.ReactoryArtifact@1.0.0', origin: 'runtime' };
const added = { key: 'artifact-b', path: '/b/:id', componentFqn: 'core.ReactoryArtifact@1.0.0' };

const setup = () => {
  const client: any = { _id: 'c1', routes: [configured, runtime], markModified: jest.fn(), save: jest.fn() };
  (ReactoryClient.findById as jest.Mock).mockReturnValue({ exec: async () => client });
  const partner: any = { _id: 'c1', routes: [configured] };
  return { client, partner, service: new SystemService({} as any, { partner } as any) };
};

describe('upsertRuntimeRoute', () => {
  it('adds a route next to the others, with safe defaults', async () => {
    const { client, partner, service } = setup();
    await service.upsertRuntimeRoute('c1', added);
    expect(client.routes).toHaveLength(3);
    expect(client.routes[2]).toEqual({ ...added, id: 'artifact-b', exact: true, public: false, roles: ['USER'], origin: 'runtime' });
    expect(client.save).toHaveBeenCalled();
    // The copy that the running process answers from.
    expect(partner.routes).toBe(client.routes);
  });

  it('does not leave the cached application with a change to save', async () => {
    // Other code saves that record without waiting. With the routes marked as
    // changed, its version no longer matches and the failed save ends the server.
    const Application = mongoose.model('RuntimeRouteTest', new mongoose.Schema({ routes: [{ key: String, path: String, _id: false }], settings: [{ name: String }] }));
    const partner: any = Application.hydrate({ _id: new mongoose.Types.ObjectId(), __v: 1, routes: [], settings: [] });
    const { client } = setup();
    client._id = partner._id;
    await new SystemService({} as any, { partner } as any).upsertRuntimeRoute(String(partner._id), added);
    expect(partner.routes.map((route: any) => route.key)).toContain('artifact-b');
    expect(partner.modifiedPaths()).toEqual([]);
    partner.settings.push({ name: 'theme' });
    expect(partner.modifiedPaths()).toEqual(['settings']);
  });

  it('replaces the runtime route with the same key', async () => {
    const { client, service } = setup();
    await service.upsertRuntimeRoute('c1', { ...runtime, path: '/moved' });
    expect(client.routes.map((route: any) => route.path)).toEqual(['/forms/:formId', '/moved']);
  });

  it.each([
    ['the key of a configured route', { ...added, key: 'forms' }, 'configuration'],
    ['a path in use', { ...added, path: '/a' }, 'already used'],
    ['a path that matches the same addresses', { ...added, path: '/Forms/:id' }, 'already used'],
    ['the root', { ...added, path: '/' }, 'not a valid route path'],
    ['a wildcard', { ...added, path: '/b/*' }, 'not a valid route path'],
    ['another site', { ...added, path: '//example.com' }, 'not a valid route path'],
    ['no component', { ...added, componentFqn: '' }, 'componentFqn'],
    ['a key with a space', { ...added, key: 'my route' }, 'route key'],
  ])('refuses %s', async (_name, route, message) => {
    const { client, service } = setup();
    await expect(service.upsertRuntimeRoute('c1', route)).rejects.toThrow(message);
    expect(client.save).not.toHaveBeenCalled();
  });
});

describe('removeRuntimeRoute', () => {
  it('removes a runtime route and nothing else', async () => {
    const { client, service } = setup();
    expect(await service.removeRuntimeRoute('c1', 'artifact-a')).toBe(true);
    expect(client.routes).toEqual([configured]);
    expect(await service.removeRuntimeRoute('c1', 'unknown')).toBe(false);
    await expect(service.removeRuntimeRoute('c1', 'forms')).rejects.toThrow('configuration');
  });
});

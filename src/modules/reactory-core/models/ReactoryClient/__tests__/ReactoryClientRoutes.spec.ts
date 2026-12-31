import { sanitizeCollections, synchronizeRoutes } from '../statics';

jest.mock('@reactory/server-core/logging', () => ({ debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
jest.mock('@reactory/server-core/modules', () => ({ enabled: [] }));

const route = (key: string, path: string, extra: Record<string, unknown> = {}): any => ({ key, path, componentFqn: 'core.Page@1.0.0', ...extra });

const synchronize = async (existing: any[], configured: any[]) => {
  const client: any = { name: 'Test', key: 'test', routes: existing, markModified: jest.fn() };
  const result = await synchronizeRoutes(client, configured);
  return { result, keys: client.routes.map((item: any) => item.key) };
};

describe('route synchronisation at startup', () => {
  it('keeps a route that was added while the server ran', async () => {
    const { keys, result } = await synchronize(
      [route('home', '/'), route('artifact-report', '/report', { origin: 'runtime' })],
      [route('home', '/')],
    );
    expect(keys).toEqual(['home', 'artifact-report']);
    expect(result.removed).toBe(0);
  });

  it('adds a route the configuration declares and the stored client does not have', async () => {
    // REACTORY-302016408: course-outline and course-player were added to the
    // booktutor config but never reached reactory_clients.booktutor.routes, so
    // the PWA answered "No route matched".
    const existing = [route('home', '/'), route('my-courses', '/courses')];
    const configured = [
      ...existing,
      route('course-outline', '/courses/:courseId/outline'),
      route('course-player', '/courses/:courseId/player'),
    ];

    const { keys, result } = await synchronize(existing, configured);

    expect(keys).toEqual(['home', 'my-courses', 'course-outline', 'course-player']);
    expect(result.added).toBe(2);
    expect(result.removed).toBe(0);
    expect(result.errors).toEqual([]);
  });

  it('still removes a route that left the configuration', async () => {
    const { keys, result } = await synchronize([route('home', '/'), route('old', '/old')], [route('home', '/')]);
    expect(keys).toEqual(['home']);
    expect(result.removed).toBe(1);
  });

  it('lets the configuration take over the path or the key of a runtime route', async () => {
    const runtime = route('artifact-report', '/report', { origin: 'runtime' });
    expect((await synchronize([runtime], [route('report', '/report')])).keys).toEqual(['report']);
    expect((await synchronize([runtime], [route('artifact-report', '/other')])).keys).toEqual(['artifact-report']);
  });
});

describe('sanitizeCollections', () => {
  // The input is assigned over the stored application, so even an `undefined` erases.
  it('adds no key for a collection that the config leaves out', () => {
    const input: Record<string, any> = { key: 'test', settings: [{ name: 'a', _id: {} }, { name: 'b', _id: 'id' }] };
    sanitizeCollections(input);
    expect(input).toEqual({ key: 'test', settings: [{ name: 'a' }, { name: 'b', _id: 'id' }] });
    expect(Object.keys(input)).toEqual(['key', 'settings']);
  });
});

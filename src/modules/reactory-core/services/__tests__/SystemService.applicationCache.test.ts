/**
 * Every change that SystemService stores on an application drops that
 * application from the client middleware's cache, so the next request answers
 * with the change instead of a copy up to five minutes old.
 */
import SystemService from '../SystemService';
import { ReactoryClient, Menu } from '@reactory/server-modules/reactory-core/models';
import { invalidateValidatedClient } from '@reactory/server-core/express/middleware/validatedClientCache';

jest.mock('@reactory/server-core/modules', () => ({ enabled: [] }));
jest.mock('@reactory/server-core/graph/ReactoryApolloClient', () => ({ queryGraph: jest.fn(), mutateGraph: jest.fn() }));
jest.mock('@reactory/server-core/express/middleware/validatedClientCache', () => ({ invalidateValidatedClient: jest.fn() }));
jest.mock('@reactory/server-modules/reactory-core/models', () => ({
  ReactoryClient: { findById: jest.fn(), findByIdAndUpdate: jest.fn() },
  Menu: { findByIdAndUpdate: jest.fn(), create: jest.fn() },
}));
jest.mock('../../roles', () => ({
  ...jest.requireActual('../../roles'),
  resolveRoleCatalogue: jest.fn(async () => ({})),
  findUnknownRoles: jest.fn(() => []),
}));
jest.mock('../ThemeService', () => ({
  ThemeService: jest.fn().mockImplementation(() => ({
    setActiveTheme: jest.fn(async (holder: any) => holder),
    saveTheme: jest.fn(async (holder: any) => holder),
    deleteTheme: jest.fn(async (holder: any) => holder),
    publishThemeCss: jest.fn(async () => true),
  })),
}));

const CLIENT_ID = '64b000000000000000000001';

const storedApplication = () => ({
  _id: CLIENT_ID,
  key: 'app-a',
  routes: [{ id: 'home', key: 'home', path: '/', title: 'Home' }],
  featureFlags: [{ feature: 'beta', value: false }],
  markModified: jest.fn(),
  save: jest.fn(async () => undefined),
});

const findReturns = (doc: unknown) =>
  (ReactoryClient.findById as jest.Mock).mockReturnValue({ exec: async () => doc });
const updateReturns = (doc: unknown) =>
  (ReactoryClient.findByIdAndUpdate as jest.Mock).mockReturnValue({ exec: async () => doc });

const service = () => new SystemService({} as any, { error: jest.fn(), partner: undefined } as any);

beforeEach(() => {
  jest.clearAllMocks();
  const doc = storedApplication();
  findReturns(doc);
  updateReturns(doc);
});

describe('SystemService drops the changed application from the client cache', () => {
  it.each<[string, (s: SystemService) => Promise<unknown>]>([
    ['addRoute', (s) => s.addRoute(CLIENT_ID, { key: 'reports', path: '/reports' })],
    ['updateRoute', (s) => s.updateRoute(CLIENT_ID, 'home', { title: 'Start' })],
    ['deleteRoute', (s) => s.deleteRoute(CLIENT_ID, 'home')],
    ['reorderRoutes', (s) => s.reorderRoutes(CLIENT_ID, ['home'])],
    ['upsertRuntimeRoute', (s) => s.upsertRuntimeRoute(CLIENT_ID, { key: 'page-a', path: '/page-a', componentFqn: 'core.Page@1.0.0' })],
    ['updateMenus', (s) => s.updateMenus(CLIENT_ID, [])],
    ['updateApplicationRoles', (s) => s.updateApplicationRoles(CLIENT_ID, ['USER'])],
    ['updateSettings', (s) => s.updateSettings(CLIENT_ID, [])],
    ['addFeatureFlag', (s) => s.addFeatureFlag(CLIENT_ID, { feature: 'gamma' })],
    ['updateFeatureFlag', (s) => s.updateFeatureFlag(CLIENT_ID, 'beta', { value: true })],
    ['deleteFeatureFlag', (s) => s.deleteFeatureFlag(CLIENT_ID, 'beta')],
    ['setActiveTheme', (s) => (s as any).setActiveTheme(CLIENT_ID, 'dark')],
    ['saveTheme', (s) => (s as any).saveTheme(CLIENT_ID, { name: 'dark' })],
    ['deleteTheme', (s) => (s as any).deleteTheme(CLIENT_ID, 'dark')],
    ['publishThemeCss', (s) => (s as any).publishThemeCss('dark', 'body {}', CLIENT_ID)],
  ])('%s', async (_name, change) => {
    await change(service());
    expect(invalidateValidatedClient).toHaveBeenCalledWith({ id: CLIENT_ID, key: 'app-a' });
  });

  it('removeRuntimeRoute', async () => {
    const doc = storedApplication();
    doc.routes.push({ key: 'page-a', path: '/page-a', origin: 'runtime' } as any);
    findReturns(doc);
    await expect(service().removeRuntimeRoute(CLIENT_ID, 'page-a')).resolves.toBe(true);
    expect(invalidateValidatedClient).toHaveBeenCalledWith({ id: CLIENT_ID, key: 'app-a' });
  });

  it('drops nothing when the change is not stored', async () => {
    const doc = storedApplication();
    doc.save.mockRejectedValue(new Error('write failed'));
    findReturns(doc);
    await expect(service().updateRoute(CLIENT_ID, 'home', { title: 'Start' })).rejects.toThrow('write failed');
    await expect(service().updateRoute(CLIENT_ID, 'missing', { title: 'Start' })).rejects.toThrow('not found');

    findReturns(null);
    updateReturns(null);
    await expect(service().addRoute(CLIENT_ID, { key: 'reports' })).rejects.toThrow('not found');
    await expect(service().updateSettings(CLIENT_ID, [])).rejects.toThrow('not found');

    expect(invalidateValidatedClient).not.toHaveBeenCalled();
    expect(Menu.create).not.toHaveBeenCalled();
  });
});

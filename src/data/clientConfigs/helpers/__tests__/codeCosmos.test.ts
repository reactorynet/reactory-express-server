/**
 * Code Cosmos is opt-in through REACTORY_NAVIGATOR_URL. These tests pin how
 * that value becomes a route, a menu entry and (for another origin) a
 * whitelisted origin, and that nothing is added when it is unset.
 */
import {
  CODE_COSMOS_COMPONENT_FQN,
  CODE_COSMOS_ROUTE_KEY,
  CODE_COSMOS_ROUTE_PATH,
  codeCosmosFrameUrl,
  codeCosmosRoute,
  codeCosmosWhitelistOrigin,
  parseNavigatorUrl,
} from '../codeCosmos';

describe('parseNavigatorUrl', () => {
  it('reads a root-relative path as the PWA origin', () => {
    expect(parseNavigatorUrl(' /navigator/ ')).toEqual({ kind: 'same-origin', path: '/navigator/' });
  });

  it('reads an absolute http(s) URL as another origin', () => {
    expect(parseNavigatorUrl('http://localhost:5173')).toEqual({
      kind: 'cross-origin',
      url: 'http://localhost:5173/',
      origin: 'http://localhost:5173',
    });
  });

  it.each([undefined, '', '   ', '//evil.example.com/', 'navigator', 'ftp://example.com/', 'javascript:alert(1)', 'http://localhost:5173/#x', '/navigator/#x'])(
    'ignores %p',
    value => {
      expect(parseNavigatorUrl(value)).toBeNull();
    }
  );
});

describe('codeCosmosFrameUrl', () => {
  it('passes no token to a same-origin navigator', () => {
    expect(codeCosmosFrameUrl({ kind: 'same-origin', path: '/navigator/' })).toBe('/navigator/');
  });

  it('appends the session token placeholder for another origin', () => {
    const location = parseNavigatorUrl('http://localhost:5173/')!;
    expect(codeCosmosFrameUrl(location)).toBe('http://localhost:5173/?auth_token=${reactory.getAuthToken()}');
  });

  it('keeps an existing query string', () => {
    const location = parseNavigatorUrl('https://cosmos.example.com/app?embedded=1')!;
    expect(codeCosmosFrameUrl(location)).toBe(
      'https://cosmos.example.com/app?embedded=1&auth_token=${reactory.getAuthToken()}'
    );
  });
});

describe('codeCosmosRoute', () => {
  it('frames the navigator for signed-in users, passing the URL through args', () => {
    const route = codeCosmosRoute(parseNavigatorUrl('/navigator/')!);
    expect(route).toMatchObject({
      key: CODE_COSMOS_ROUTE_KEY,
      path: CODE_COSMOS_ROUTE_PATH,
      public: false,
      roles: ['USER'],
      componentFqn: CODE_COSMOS_COMPONENT_FQN,
    });
    // args, not componentProps: componentProps are templated without `reactory`.
    expect(route.componentProps).toBeUndefined();
    expect(route.args).toEqual([
      { key: 'frameProps', value: { type: 'object', frameProps: { url: '/navigator/', title: 'Code Cosmos' } } },
    ]);
  });
});

describe('codeCosmosWhitelistOrigin', () => {
  it('whitelists only another origin', () => {
    expect(codeCosmosWhitelistOrigin(parseNavigatorUrl('http://localhost:5173/'))).toBe('http://localhost:5173');
    expect(codeCosmosWhitelistOrigin(parseNavigatorUrl('/navigator/'))).toBeNull();
    expect(codeCosmosWhitelistOrigin(null)).toBeNull();
  });
});

describe('reactory client config', () => {
  const ORIGINAL = process.env.REACTORY_NAVIGATOR_URL;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.REACTORY_NAVIGATOR_URL;
    else process.env.REACTORY_NAVIGATOR_URL = ORIGINAL;
  });

  const loadConfig = () => {
    let loaded: { routes: Array<{ key?: string; path: string }>; menu: any; whitelist: string[] } | undefined;
    jest.isolateModules(() => {
      loaded = {
        routes: require('../../reactory/routes').default,
        menu: require('../../reactory/menus/main').default,
        whitelist: require('../../reactory/whitelist').default,
      };
    });
    return loaded!;
  };

  const reactorItems = (menu: any): Array<{ link: string; title: string }> =>
    menu.entries.find((entry: any) => entry.link === '/reactor/chat').items;

  it('adds nothing when REACTORY_NAVIGATOR_URL is unset', () => {
    delete process.env.REACTORY_NAVIGATOR_URL;
    const { routes, menu } = loadConfig();
    expect(routes.find(route => route.key === CODE_COSMOS_ROUTE_KEY)).toBeUndefined();
    expect(reactorItems(menu).find(item => item.link === CODE_COSMOS_ROUTE_PATH)).toBeUndefined();
  });

  it('links the menu entry to the route and whitelists another origin when set', () => {
    process.env.REACTORY_NAVIGATOR_URL = 'http://localhost:5173/';
    const { routes, menu, whitelist } = loadConfig();

    const route = routes.find(r => r.key === CODE_COSMOS_ROUTE_KEY);
    expect(route?.path).toBe(CODE_COSMOS_ROUTE_PATH);
    expect(reactorItems(menu).find(item => item.link === CODE_COSMOS_ROUTE_PATH)?.title).toBe('Code Cosmos');
    expect(whitelist).toContain('http://localhost:5173');
  });
});

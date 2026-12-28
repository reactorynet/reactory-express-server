/**
 * P0-09 (LMS Readiness, decision A5) — the Knowledge Base library must be
 * REACHABLE from the Reactory Client.
 *
 * The library surface (`kb.LibraryHome@1.0.0`, provided by reactory-kb) was only
 * ever routed by the *booktutor* client config: the reactory client declared no
 * library route at all, so a signed-in user of this client had no way to open
 * the Knowledge Base. These assertions pin the chain that makes it reachable:
 *
 *   left-nav entry  ->  /library  ->  library-category-home  ->  kb.LibraryHome@1.0.0
 *
 * and pin the parts mirrored from booktutor (route key, path convention,
 * component FQN and the route/componentProps contract) so an edit to either
 * client cannot drift them apart silently.
 *
 * The route is a prefix route (`exact: false`, optional `:category` /
 * `:subcategory` segments and a query-string tail), so `/library` — the link the
 * menu entry uses — is a valid entry point into it.
 */

import menus from '../menus';
import routes from '../routes';

interface IMenuEntryConfig {
  ordinal?: number;
  title?: string;
  link?: string;
  icon?: string;
  roles?: string[];
  enabled?: boolean;
  items?: IMenuEntryConfig[];
}

interface IMenuConfig {
  key?: string;
  name?: string;
  target?: string;
  roles?: string[];
  entries?: IMenuEntryConfig[];
}

interface IRouteConfig {
  key?: string;
  title?: string;
  path: string;
  public?: boolean;
  exact?: boolean;
  roles?: string[];
  componentFqn?: string;
  componentProps?: Record<string, unknown>;
  redirect?: string;
}

const MENUS = menus as unknown as IMenuConfig[];
const ROUTES = routes as unknown as IRouteConfig[];

/** The booktutor client config uses these three verbatim (decision A5). */
const ROUTE_KEY = 'library-category-home';
const ROUTE_PATH = '/library/:category?/:subcategory?/?search=:searchTerm?';
const COMPONENT_FQN = 'kb.LibraryHome@1.0.0';

/** The link the left-nav entry points at — the static prefix of the route. */
const MENU_LINK = '/library';

const libraryRoutes = (): IRouteConfig[] =>
  ROUTES.filter((candidate) => (candidate.path || '').startsWith('/library'));

const libraryRoute = (): IRouteConfig => {
  const matches = libraryRoutes();
  if (matches.length !== 1) {
    throw new Error(
      `expected exactly one /library route in the reactory client config, found ` +
        `${matches.length}: ${matches.map((route) => route.key).join(', ') || '(none)'}`,
    );
  }
  return matches[0];
};

const leftNav = (): IMenuConfig => {
  const menu = MENUS.find((candidate) => candidate.key === 'left-nav');
  if (!menu) throw new Error('the reactory client declares no left-nav menu');
  return menu;
};

/** Top-level entries only — a group child would not be reachable from the rail. */
const topLevelEntries = (): IMenuEntryConfig[] => leftNav().entries || [];

const libraryMenuEntry = (): IMenuEntryConfig => {
  const matches = topLevelEntries().filter((entry) => entry.link === MENU_LINK);
  if (matches.length !== 1) {
    throw new Error(
      `left-nav must declare exactly one ${MENU_LINK} entry; found ${matches.length}. ` +
        'The library is routable but unreachable without it.',
    );
  }
  return matches[0];
};

describe('P0-09 Knowledge Base library route (reactory client)', () => {
  describe('route definition', () => {
    it('declares the library route with the booktutor key, path and component FQN', () => {
      const route = libraryRoute() as IRouteConfig;

      expect(route).toMatchObject({
        key: ROUTE_KEY,
        title: 'Library Home',
        path: ROUTE_PATH,
        public: false,
        exact: false,
        roles: ['USER'],
        componentFqn: COMPONENT_FQN,
      });
    });

    it('is the only /library route, so nothing shadows it', () => {
      expect(libraryRoutes().map((route) => route.key)).toEqual([ROUTE_KEY]);
    });

    it('is not public and admits no ANON visitor', () => {
      const route = libraryRoute();

      expect(route.public).toBe(false);
      expect(route.roles || []).not.toContain('ANON');
      expect(route.roles).toEqual(['USER']);
    });

    it('is a prefix route, like booktutor, so /library and its sub-paths resolve', () => {
      const route = libraryRoute();

      expect(route.exact).toBe(false);
      expect(route.path.startsWith(`${MENU_LINK}/`)).toBe(true);
      expect(route.redirect).toBeUndefined();
    });

    it('routes to the reactory-kb component and not to a local copy', () => {
      // `kb.LibraryHome@1.0.0` is contributed by the reactory-kb module
      // (nameSpace `kb`). A local FQN here would silently diverge from the
      // booktutor surface this route mirrors.
      expect(libraryRoute().componentFqn).toBe(COMPONENT_FQN);
      expect(libraryRoute().componentFqn?.startsWith('kb.')).toBe(true);
    });
  });

  describe('componentProps contract', () => {
    it('passes the same view-mode route/query substitutions booktutor passes', () => {
      expect(libraryRoute().componentProps).toEqual({
        mode: 'view',
        formData: {
          category: '${route.category}',
          subcategory: '${route.subcategory || \'\'}',
          quickSearch: '${query.search || \'\'}',
        },
      });
    });

    it('survives the JSON round-trip the client config document performs', () => {
      const props = libraryRoute().componentProps as Record<string, unknown>;

      expect(JSON.parse(JSON.stringify(props))).toEqual(props);
    });
  });

  describe('left-nav entry', () => {
    it('declares exactly one top-level entry for /library', () => {
      expect(topLevelEntries().filter((entry) => entry.link === MENU_LINK)).toHaveLength(1);
    });

    it('is a top-level entry, not nested inside a group', () => {
      // A nested entry only renders after its parent is expanded, which would
      // reintroduce the "cannot find it" symptom in a subtler form.
      const nested = topLevelEntries().flatMap((entry) => entry.items || []);

      expect(nested.some((entry) => entry.link === MENU_LINK)).toBe(false);
      expect(libraryMenuEntry()).toBeDefined();
    });

    it('is enabled and has a positive ordinal so the menu sorts it', () => {
      const entry = libraryMenuEntry();

      expect(entry.enabled).not.toBe(false);
      expect(typeof entry.ordinal).toBe('number');
      expect(entry.ordinal as number).toBeGreaterThan(0);
    });

    it('carries the icon and the i18n label key of the library entry', () => {
      const entry = libraryMenuEntry();

      expect(entry.icon).toBe('book');
      expect(entry.title).toBe('reactory:reactory.menu.library');
      expect(entry.title).toMatch(/^reactory:/);
    });
  });

  describe('the entry and the route agree', () => {
    it('points at a prefix of a route the client config actually declares', () => {
      const route = libraryRoute();

      expect(route.path.startsWith(`${libraryMenuEntry().link}/`)).toBe(true);
    });

    it('gates the menu entry on exactly the roles the route gates on', () => {
      // Equal sets, not a subset: an entry with fewer roles is visible to
      // someone the route will refuse, and an entry with more is unreachable
      // for someone who is allowed.
      const entryRoles = new Set(libraryMenuEntry().roles || []);
      const routeRoles = new Set(libraryRoute().roles || []);

      expect(Array.from(entryRoles).sort()).toEqual(Array.from(routeRoles).sort());
    });

    it('does not gate on the booktutor-only LIBRARY role', () => {
      // booktutor gates its entry on LIBRARY; that role is not declared in the
      // reactory application roles and no module provides it, so an entry that
      // used it would be invisible here.
      expect(libraryMenuEntry().roles || []).not.toContain('LIBRARY');
      expect(libraryRoute().roles || []).not.toContain('LIBRARY');
    });
  });

  describe('config integrity', () => {
    it('adds no duplicate route key', () => {
      const keys = ROUTES.map((route) => route.key).filter((key): key is string => Boolean(key));
      const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index);

      expect(duplicates).toEqual([]);
    });

    it('adds no duplicate path + exact combination', () => {
      const seen = new Map<string, string | undefined>();
      const duplicates: string[] = [];

      ROUTES.forEach((route) => {
        const signature = `${route.path}::${Boolean(route.exact)}`;
        if (seen.has(signature)) {
          duplicates.push(signature);
        } else {
          seen.set(signature, route.key);
        }
      });

      // `/::true` is the pre-existing home_authenticated / home_guest pair.
      expect(duplicates).toEqual(['/::true']);
    });
  });
});

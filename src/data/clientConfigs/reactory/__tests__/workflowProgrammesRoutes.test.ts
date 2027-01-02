/**
 * REACTORY-302016408/20270101/883990266 — the Workflow Programmes explorer must
 * be part of the source configuration, not a runtime addition.
 *
 * `core.WorkflowProgrammeExplorer@1.0.0` (shipped in reactory-pwa-client PR #204)
 * was made reachable on 2027-01-01 by runtime means only: two routes added with
 * `addApplicationRoute` (stored with `origin: "runtime"`) and one menu item
 * pushed straight into the `reactory_menus` collection.
 *
 * The routes survive the startup reconcile — `synchronizeRoutes` keeps routes
 * whose origin is the runtime origin — but the menu does not: `synchronizeMenus`
 * `$set`s `entries: sanitizeMenuEntries(menuDef.entries)` from config, so the
 * DB-pushed child disappears on the next server start.
 *
 * These assertions pin the desired-state config instead:
 *
 *   left-nav Workflows entry (ordinal 96)
 *     -> /workflows/programmes  ->  workflows-programmes      -> core.WorkflowProgrammeExplorer@1.0.0
 *     -> /workflows/programmes/:programmeId -> workflow-programme-detail -> core.WorkflowProgrammeExplorer@1.0.0
 *
 * The roles deliberately include USER. The `programme(programmeId)` /
 * `programmes(...)` queries carry no `@auth` directive; read access is decided in
 * `WorkflowProgrammeService.authoriseRead` (the owner, i.e. any signed-in user,
 * or an administrative role). The ADMIN/WORKFLOW_*-only roles of the other
 * `/workflows/*` routes would hide the page from an ordinary programme owner.
 */

import mainMenu from '../menus/main';
import routes from '../routes';

interface IMenuEntryConfig {
  ordinal?: number;
  title?: string;
  link?: string;
  icon?: string;
  roles?: string[];
  items?: IMenuEntryConfig[];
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
}

const ROUTES = routes as unknown as IRouteConfig[];
const ENTRIES = (mainMenu.entries || []) as unknown as IMenuEntryConfig[];

const LIST_KEY = 'workflows-programmes';
const LIST_PATH = '/workflows/programmes';
const DETAIL_KEY = 'workflow-programme-detail';
const DETAIL_PATH = '/workflows/programmes/:programmeId';
const COMPONENT_FQN = 'core.WorkflowProgrammeExplorer@1.0.0';
const ROLES = ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR'];
const MENU_TITLE_KEY = 'reactory:reactory.menu.workflows-programmes';
const WORKFLOWS_GROUP_LINK = '/workflows/registry';

const routeByKey = (key: string): IRouteConfig => {
  const matches = ROUTES.filter((candidate) => candidate.key === key);
  if (matches.length !== 1) {
    throw new Error(
      `expected exactly one route with key ${key}, found ${matches.length}. ` +
        'The programmes explorer is unreachable without it.',
    );
  }
  return matches[0];
};

/** The Workflows group of the left-nav: the entry that links to the registry. */
const workflowsEntry = (): IMenuEntryConfig => {
  const matches = ENTRIES.filter((entry) => entry.link === WORKFLOWS_GROUP_LINK);
  if (matches.length !== 1) {
    throw new Error(
      `expected exactly one left-nav entry linking ${WORKFLOWS_GROUP_LINK}, found ${matches.length}.`,
    );
  }
  return matches[0];
};

/** The Programmes child of that group — the only thing that makes it reachable. */
const programmesChild = (): IMenuEntryConfig => {
  const matches = (workflowsEntry().items || []).filter((item) => item.link === LIST_PATH);
  if (matches.length !== 1) {
    throw new Error(
      `the Workflows menu entry must declare exactly one ${LIST_PATH} child, found ` +
        `${matches.length}. The explorer is routable but unreachable without it.`,
    );
  }
  return matches[0];
};

describe('REACTORY-302016408/20270101/883990266 Workflow Programmes (reactory client)', () => {
  describe('route definitions', () => {
    it('declares the list route against the explorer component', () => {
      expect(routeByKey(LIST_KEY)).toMatchObject({
        key: LIST_KEY,
        title: 'Workflow Programmes',
        path: LIST_PATH,
        exact: true,
        public: false,
        roles: ROLES,
        componentFqn: COMPONENT_FQN,
      });
    });

    it('declares the detail route and passes the route parameter through', () => {
      const detailRoute = routeByKey(DETAIL_KEY);

      expect(detailRoute).toMatchObject({
        key: DETAIL_KEY,
        title: 'Workflow Programme',
        path: DETAIL_PATH,
        exact: true,
        public: false,
        roles: ROLES,
        componentFqn: COMPONENT_FQN,
      });
      // Same `${route.x}` substitution form as the existing detail routes.
      expect(detailRoute.componentProps).toEqual({ programmeId: '${route.programmeId}' });
    });

    it('admits USER, because read access is owner-or-admin rather than a query directive', () => {
      [routeByKey(LIST_KEY), routeByKey(DETAIL_KEY)].forEach((route) => {
        expect(route.roles).toContain('USER');
      });
    });

    it('is never public, and never admits ANON', () => {
      [routeByKey(LIST_KEY), routeByKey(DETAIL_KEY)].forEach((route) => {
        expect(route.public).toBe(false);
        expect(route.roles).not.toContain('ANON');
      });
    });

    it('is exact on both routes, so the detail route cannot shadow the list route', () => {
      expect(routeByKey(LIST_KEY).exact).toBe(true);
      expect(routeByKey(DETAIL_KEY).exact).toBe(true);
    });

    it('adds no duplicate route key, and no new collision on path + exact', () => {
      const keys = ROUTES.map((route) => route.key).filter((key): key is string => Boolean(key));
      const duplicateKeys = keys.filter((key, index) => keys.indexOf(key) !== index);
      expect(duplicateKeys).toEqual([]);

      const seen = new Set<string>();
      const duplicates: string[] = [];

      ROUTES.forEach((route) => {
        const signature = `${route.path}::${Boolean(route.exact)}`;
        if (seen.has(signature)) duplicates.push(signature);
        else seen.add(signature);
      });

      // `/::true` is the one collision that pre-exists on master: home_authenticated
      // (roles USER) and home_guest (roles ANON) share `/` and are separated by
      // role, not by path. The two programmes routes must not add to this list.
      expect(duplicates).toEqual(['/::true']);
    });
  });

  describe('menu entry', () => {
    it('hangs off the Workflows entry rather than duplicating it at the top level', () => {
      expect(ENTRIES.filter((entry) => entry.link === LIST_PATH)).toHaveLength(0);
      expect(programmesChild()).toBeDefined();
    });

    it('uses the ticket values: ordinal 2, hub icon, USER role', () => {
      expect(programmesChild()).toMatchObject({
        ordinal: 2,
        title: MENU_TITLE_KEY,
        link: LIST_PATH,
        icon: 'hub',
        roles: ['USER'],
      });
    });

    it('takes its label from the translations, like every other entry in the file', () => {
      const { title } = programmesChild();

      expect(title).toBe(MENU_TITLE_KEY);
      // An English literal would be untranslatable; the strings for the key are
      // added by the reactory-data companion ticket.
      expect(title).toMatch(/^reactory:reactory\.menu\./);
      expect(title).not.toMatch(/Workflow Programmes/);
    });

    it('does not share its ordinal with its sibling child', () => {
      const siblings = workflowsEntry().items || [];
      const sameOrdinal = siblings.filter(
        (item) => item.ordinal === programmesChild().ordinal,
      );

      expect(sameOrdinal).toHaveLength(1);
    });

    it('leaves the sibling workflow editor entry untouched', () => {
      const siblings = workflowsEntry().items || [];

      expect(siblings.filter((item) => item.link === '/workflows/editor')).toHaveLength(1);
    });

    it('links a path that a route actually resolves', () => {
      const child = programmesChild();
      const resolved = ROUTES.find((candidate) => candidate.path === child.link);

      expect(resolved?.key).toBe(LIST_KEY);
      expect(resolved?.componentFqn).toBe(COMPONENT_FQN);
    });
  });
});

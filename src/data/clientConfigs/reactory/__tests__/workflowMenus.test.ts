/**
 * The workflow pages are offered to the roles the server lets use them, and a
 * page's menu entry to the same roles as its route.
 *
 * - The registry, a workflow's details and the operations dashboard read
 *   operations the server answers for ADMIN, WORKFLOW_ADMIN and
 *   WORKFLOW_OPERATOR (workflowRegistry, workflowWithId, workflowMetrics).
 * - The editor saves through saveWorkflowDefinition, which the server allows
 *   ADMIN and WORKFLOW_ADMIN only.
 */
import mainMenu from '../menus/main';
import routes from '../routes';

const WORKFLOW_PAGE_ROLES = ['ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR'];
const WORKFLOW_EDITOR_ROLES = ['ADMIN', 'WORKFLOW_ADMIN'];

const allRoutes = routes as Reactory.Routing.IReactoryRoute[];
const routeAt = (path: string) => allRoutes.find((candidate) => candidate.path === path);

const menuEntries = (entries: any[] = []): any[] =>
  entries.flatMap((entry) => [entry, ...menuEntries(entry.items)]);
const workflowMenuEntries = menuEntries(mainMenu.entries).filter((entry) => typeof entry.link === 'string' && entry.link.startsWith('/workflows'));

describe('workflow routes and menus', () => {
  it.each([
    ['/workflows/registry', WORKFLOW_PAGE_ROLES],
    ['/workflows/registry/:workflowId', WORKFLOW_PAGE_ROLES],
    ['/workflows/operation-dashboard', WORKFLOW_PAGE_ROLES],
    ['/workflows/editor', WORKFLOW_EDITOR_ROLES],
  ])('offers %s to the roles that can use it', (path, roles) => {
    expect(routeAt(path)?.roles).toEqual(roles);
  });

  it('has a menu entry for the registry and the editor', () => {
    expect(workflowMenuEntries.map((entry) => entry.link).sort()).toEqual(['/workflows/editor', '/workflows/registry']);
  });

  it.each(workflowMenuEntries.map((entry) => [entry.link, entry]))('offers the menu entry for %s to the roles of its route', (link, entry) => {
    expect(entry.roles).toEqual(routeAt(link)?.roles);
  });
});

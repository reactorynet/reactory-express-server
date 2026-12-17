/**
 * The environment variables page has a menu entry, and only the people the
 * route admits can see it.
 */
import mainMenu from '../menus/main';
import routes from '../routes';

const PATH = '/environment';

const entries = (mainMenu.entries || []).filter((entry) => entry.link === PATH);
const route = (routes as Reactory.Routing.IReactoryRoute[]).find((candidate) => candidate.path === PATH);

describe('environment menu entry', () => {
  it('appears once at the top level of the main menu', () => {
    expect(entries).toHaveLength(1);
  });

  it('opens the environment variables page', () => {
    expect(route?.componentFqn).toBe('core.EnvironmentVariables@1.0.0');
  });

  it('is for administrators only, like the route', () => {
    expect(entries[0].roles).toEqual(['ADMIN']);
    expect(route?.roles).toEqual(entries[0].roles);
  });

  it('does not share its position with another entry', () => {
    const sameOrdinal = (mainMenu.entries || []).filter((entry) => entry.ordinal === entries[0].ordinal);
    expect(sameOrdinal).toHaveLength(1);
  });

  it('takes its label from the translations', () => {
    expect(entries[0].title).toBe('reactory:reactory.menu.environment');
  });
});

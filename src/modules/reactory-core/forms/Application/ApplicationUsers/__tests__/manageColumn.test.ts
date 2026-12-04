import modules from '../modules';
import usersTableUISchema from '../uiSchema';

/**
 * The Users grid's "Manage" column is the admin's way into a user's profile
 * (details and membership roles); the grid has no working row action for it.
 */
describe('Application users grid: Manage column', () => {
  const findColumn = (node: unknown): Record<string, any> | undefined => {
    if (!node || typeof node !== 'object') return undefined;
    if ((node as Record<string, unknown>).component === 'core.ApplicationUserManage@1.0.0') return node as Record<string, any>;
    for (const value of Object.values(node as Record<string, unknown>)) {
      const found = findColumn(value);
      if (found) return found;
    }
    return undefined;
  };
  const manage = findColumn(usersTableUISchema);

  it('renders the Manage component with the row user id', () => {
    expect(manage).toBeDefined();
    expect(manage?.propsMap).toMatchObject({
      'rowData.id': 'userId',
      'formContext.props.applicationId': 'applicationId',
    });
  });

  it('bundles the Manage component with the form', () => {
    expect(modules.map((module) => module.id)).toContain('core.ApplicationUserManage@1.0.0');
  });
});

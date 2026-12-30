import graphql from '../Application/graphql';

/**
 * The route editor on the application page sends back the whole header and footer
 * of the route it loaded. A field this query leaves out is therefore erased from
 * the stored route as soon as anyone edits it.
 */
describe('application page query', () => {
  const routes = (graphql.query.text as string).split(/\broutes \{/)[1];

  it.each(['redirect', 'header', 'footer'])('loads the %s of a route', (field) => {
    expect(routes).toMatch(new RegExp(`\\b${field}\\b`));
  });

  it('loads every part of a slot, viewports included', () => {
    const slots = routes.match(/(header|footer) \{[^}]*viewports \{[^}]*\}\s*\}/g);
    expect(slots).toHaveLength(2);
    slots.forEach((slot) => {
      ['show', 'title', 'componentFqn', 'props', 'propsMap', 'sizes', 'minWidth', 'maxWidth'].forEach((field) => {
        expect(slot).toMatch(new RegExp(`\\b${field}\\b`));
      });
    });
  });
});

describe('application page menu query', () => {
  const entries = (graphql.query.text as string)
    .split(/\bmenus \{/)[1]
    .split(/\bthemes \{/)[0]
    .split(/\bitems: entries \{/)[1];

  it.each(['icon', 'image', 'roles', 'enabled', 'featureFlags'])('loads the %s of every entry', (field) => {
    expect(entries.match(new RegExp(`\\b${field}\\b`, 'g'))).toHaveLength(3);
  });

  it('loads the style and screen-size styles of every entry', () => {
    expect(entries.match(/\bsx\s+viewports \{ sizes minWidth maxWidth sx \}/g)).toHaveLength(3);
  });

  it('loads three levels of entries, as the application status does', () => {
    expect(entries.match(/\bitems \{/g)).toHaveLength(2);
  });
});

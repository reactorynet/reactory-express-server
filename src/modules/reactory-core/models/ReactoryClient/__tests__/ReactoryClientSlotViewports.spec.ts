import ReactoryClientModel from '../index';

const storedRoute = (route: Record<string, unknown>): any => {
  const client = new ReactoryClientModel({
    key: 'test-slot-viewports',
    name: 'Test',
    routes: [{ key: 'home', path: '/', componentFqn: 'core.Page@1.0.0', ...route }],
  } as any);
  return (client.toObject() as any).routes[0];
};

describe('route slot viewports', () => {
  it('stores the overrides of a header and footer in order', () => {
    const header = {
      componentFqn: 'reactory.ContentHeader@1.0.0',
      viewports: [
        { sizes: ['mobile'], componentFqn: 'reactory.MobileBottomHeader@1.0.0', props: { maxItems: 4 } },
        { minWidth: 600, maxWidth: 900, show: false },
      ],
    };
    const route = storedRoute({ header, footer: { viewports: [{ sizes: ['xs'], show: false }] } });

    expect(route.header).toMatchObject(header);
    expect(route.header.viewports[0]).not.toHaveProperty('_id');
    expect(route.footer.viewports).toHaveLength(1);
  });

  it('adds no header or footer to a route that configures none', () => {
    const route = storedRoute({});
    expect(route.header).toBeUndefined();
    expect(route.footer).toBeUndefined();
  });
});

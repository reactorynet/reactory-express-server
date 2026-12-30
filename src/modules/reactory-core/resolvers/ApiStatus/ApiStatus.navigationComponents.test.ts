import { getNavigationComponents } from './ApiStatus';

jest.mock('@reactory/server-core/logging', () => ({
  debug: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));

jest.mock('@reactory/server-core/modules', () => ({ enabled: [] }));

jest.mock('@reactory/server-core/amq', () => ({ raiseWorkFlowEvent: jest.fn() }));

const partnerWith = (settings: Record<string, unknown>): any => ({
  getSetting: (name: string, defaultValue: unknown) => ({ data: settings[name] ?? defaultValue }),
});

const header = (componentFqn: string) => [{ contextType: 'header', componentFqn }];

describe('ApiStatus.navigationComponents', () => {
  it('is empty for an application without the setting', () => {
    expect(getNavigationComponents(partnerWith({}), 'DEVELOP')).toEqual([]);
  });

  it('applies the general setting in every mode', () => {
    const partner = partnerWith({ navigation_components: header('reactory.ContentHeader@1.0.0') });
    expect(getNavigationComponents(partner, 'DEVELOP')).toEqual(header('reactory.ContentHeader@1.0.0'));
    expect(getNavigationComponents(partner, 'PRODUCTION')).toEqual(header('reactory.ContentHeader@1.0.0'));
  });

  it('prefers the setting for the running mode', () => {
    const partner = partnerWith({
      navigation_components: header('reactory.ContentHeader@1.0.0'),
      'navigation_components/DEVELOP': header('reactory.TabsHeader@1.0.0'),
    });
    expect(getNavigationComponents(partner, 'DEVELOP')).toEqual(header('reactory.TabsHeader@1.0.0'));
    expect(getNavigationComponents(partner, 'PRODUCTION')).toEqual(header('reactory.ContentHeader@1.0.0'));
  });
});

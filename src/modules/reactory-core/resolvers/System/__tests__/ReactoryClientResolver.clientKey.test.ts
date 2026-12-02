import MergeGraphResolvers from '@reactory/server-core/utils/graph/mergeResolver';
import { ReactoryClientResolver } from '@reactory/server-modules/reactory-core/resolvers/System/ReactoryClientResolver';

jest.mock('@reactory/server-core/logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

/**
 * The schema names the client key `clientKey`; the model stores it as `key`.
 * Without a property resolver the field was always null, so the application
 * overview showed "Key: N/A".
 */
describe('ReactoryClient.clientKey', () => {
  const resolveClientKey = () => {
    const merged = MergeGraphResolvers([ReactoryClientResolver]) as any;
    return merged.ReactoryClient.clientKey;
  };

  it('returns the model key', () => {
    expect(resolveClientKey()({ key: 'reactory' }, {}, {})).toBe('reactory');
  });

  it('falls back to clientKey, then null', () => {
    expect(resolveClientKey()({ clientKey: 'legacy' }, {}, {})).toBe('legacy');
    expect(resolveClientKey()({}, {}, {})).toBeNull();
  });
});

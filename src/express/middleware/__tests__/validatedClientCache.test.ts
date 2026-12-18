import {
  VALIDATED_CLIENT_TTL_MS,
  clearValidatedClients,
  getValidatedClient,
  invalidateValidatedClient,
  setValidatedClient,
} from '../validatedClientCache';

const app = (id: string, key: string) => ({ _id: { toString: () => id }, key }) as any;

describe('validatedClientCache', () => {
  beforeEach(() => clearValidatedClients());
  afterEach(() => jest.useRealTimers());

  it('serves an entry until it is five minutes old', () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const a = app('a1', 'app-a');
    setValidatedClient('app-a:secret:', a);
    jest.setSystemTime(1_000_000 + VALIDATED_CLIENT_TTL_MS - 1);
    expect(getValidatedClient('app-a:secret:')).toBe(a);
    jest.setSystemTime(1_000_000 + VALIDATED_CLIENT_TTL_MS);
    expect(getValidatedClient('app-a:secret:')).toBeUndefined();
  });

  it('drops every entry of one application, by id or by key, and no other', () => {
    const a = app('a1', 'app-a');
    const b = app('b1', 'app-b');
    setValidatedClient('app-a:secret:', a);
    setValidatedClient('app-a::pk@https://one.example.test', a);
    setValidatedClient('app-b:secret:', b);

    expect(invalidateValidatedClient({ id: 'a1' })).toBe(2);
    expect(getValidatedClient('app-a:secret:')).toBeUndefined();
    expect(getValidatedClient('app-a::pk@https://one.example.test')).toBeUndefined();
    expect(getValidatedClient('app-b:secret:')).toBe(b);

    expect(invalidateValidatedClient({ key: 'app-b' })).toBe(1);
    expect(getValidatedClient('app-b:secret:')).toBeUndefined();
  });

  it('drops nothing without an id or a key', () => {
    setValidatedClient('app-a:secret:', app('a1', 'app-a'));
    expect(invalidateValidatedClient({})).toBe(0);
    expect(invalidateValidatedClient(undefined as any)).toBe(0);
    expect(invalidateValidatedClient({ id: 'other', key: 'other' })).toBe(0);
    expect(getValidatedClient('app-a:secret:')).toBeDefined();
  });
});

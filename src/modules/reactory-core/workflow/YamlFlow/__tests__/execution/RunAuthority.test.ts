/**
 * What a run is stamped with about its authority, and how a step reads it.
 */
import {
  RUN_AUTHORITY_KEY,
  buildRunAuthority,
  effectiveRunAuthority,
  isSharedFor,
  isStarterSecret,
  normaliseRunAuthority,
  parentAuthorityFor,
  starterSecretMarkers,
} from '../../execution/RunAuthority';
import { refuseInSharedRun } from '../../execution/StepSecretResolution';
import { collectStepSecretReferences } from '../../secrets/SecretReferences';

const OWNER = 'a10000000000000000000001';
const STARTER = 'a10000000000000000000002';
const OTHER_OWNER = 'a10000000000000000000003';
const USER_ENTRY = { origin: 'user', ownerId: OWNER, clientKey: 'client-a' };
const OTHER_ENTRY = { origin: 'user', ownerId: OTHER_OWNER, clientKey: 'client-a' };
const NOT_SHARED = { shared: false, owners: [] as unknown[], starterSecrets: [] as unknown[], startedByRun: false };

describe('buildRunAuthority', () => {
  it('leaves the owner\'s own run and a platform run unshared', () => {
    expect(buildRunAuthority({ workflow: USER_ENTRY, identityUserId: OWNER, originKind: 'manual', payload: {} })).toEqual(NOT_SHARED);
    expect(buildRunAuthority({ workflow: { nameSpace: 'core' } as any, identityUserId: STARTER, originKind: 'manual' })).toEqual(NOT_SHARED);
  });

  it('makes a run by anyone else shared, bound by the owner, with the markers the starter passed', () => {
    const authority = buildRunAuthority({
      workflow: USER_ENTRY,
      identityUserId: STARTER.toUpperCase(),
      originKind: 'manual',
      payload: { token: { $secret: 'svc.token' }, list: [{ deep: { $secret: 'other' } }], bad: { $secret: 'no spaces allowed' } },
    });
    expect(authority).toEqual({
      shared: true,
      owners: [{ userId: OWNER, clientKey: 'client-a' }],
      starterSecrets: [{ path: ['token'], name: 'svc.token' }, { path: ['list', '0', 'deep'], name: 'other' }],
      startedByRun: false,
    });
  });

  it('makes a run started by a shared run shared, adds a further owner, and records no markers', () => {
    const parent = buildRunAuthority({ workflow: USER_ENTRY, identityUserId: STARTER, originKind: 'manual', payload: {} });
    expect(buildRunAuthority({
      workflow: { nameSpace: 'core' } as any, identityUserId: STARTER, originKind: 'workflow', parent, payload: { token: { $secret: 'x.y' } },
    })).toEqual({ shared: true, owners: [{ userId: OWNER, clientKey: 'client-a' }], starterSecrets: [], startedByRun: true });
    expect(buildRunAuthority({ workflow: OTHER_ENTRY, identityUserId: STARTER, originKind: 'workflow', parent }).owners).toEqual([
      { userId: OWNER, clientKey: 'client-a' },
      { userId: OTHER_OWNER, clientKey: 'client-a' },
    ]);
  });

  it('makes a run of someone else\'s workflow, started by the starter\'s own run, shared with no markers', () => {
    const own = buildRunAuthority({ workflow: USER_ENTRY, identityUserId: OWNER, originKind: 'manual' });
    expect(buildRunAuthority({ workflow: OTHER_ENTRY, identityUserId: OWNER, originKind: 'workflow', parent: own, payload: { t: { $secret: 'a' } } }))
      .toEqual({ shared: true, owners: [{ userId: OTHER_OWNER, clientKey: 'client-a' }], starterSecrets: [], startedByRun: true });
  });
});

describe('effectiveRunAuthority', () => {
  const stamped = (authority: unknown) => ({ [RUN_AUTHORITY_KEY]: authority });

  it('reads the record, frozen', () => {
    const record = buildRunAuthority({ workflow: USER_ENTRY, identityUserId: STARTER, originKind: 'manual', payload: { t: { $secret: 'a' } } });
    const authority = effectiveRunAuthority(stamped(record), null, STARTER);
    expect(authority).toEqual(record);
    expect(Object.isFrozen(authority)).toBe(true);
    expect(Object.isFrozen(authority.owners)).toBe(true);
    expect(Object.isFrozen(authority.starterSecrets[0].path)).toBe(true);
  });

  it('makes a run of a bound owner\'s definition by anyone else shared, with or without a record', () => {
    const binding = { ownerId: OWNER, clientKey: 'client-a' };
    for (const data of [{}, stamped(NOT_SHARED), stamped({ shared: false, owners: [] })]) {
      expect(effectiveRunAuthority(data, binding, STARTER)).toMatchObject({ shared: true, owners: [{ userId: OWNER, clientKey: 'client-a' }], starterSecrets: [] });
      expect(effectiveRunAuthority(data, binding, OWNER).shared).toBe(false);
    }
  });

  it('never reads an inherited key, and counts an unreadable record against the run', () => {
    const inherited = Object.create({ [RUN_AUTHORITY_KEY]: NOT_SHARED });
    expect(effectiveRunAuthority(inherited, { ownerId: OWNER, clientKey: 'client-a' }, STARTER).shared).toBe(true);
    expect(normaliseRunAuthority({ owners: 'nonsense' })).toMatchObject({ shared: true, owners: [] });
    expect(normaliseRunAuthority({ shared: false, owners: [{ userId: OWNER, clientKey: 'client-a' }] })?.shared).toBe(true);
    expect(normaliseRunAuthority('shared')).toBeNull();
  });
});

describe('the starter\'s markers', () => {
  it('match by exact place and name only', () => {
    const authority = { starterSecrets: starterSecretMarkers({ a: { b: { $secret: 'x' } } }) };
    expect(isStarterSecret(authority, ['a', 'b'], 'x')).toBe(true);
    expect(isStarterSecret(authority, ['a', 'b'], 'y')).toBe(false);
    expect(isStarterSecret(authority, ['a'], 'x')).toBe(false);
    expect(isStarterSecret(authority, ['a', 'b', 'c'], 'x')).toBe(false);
  });

  it('refuse a written reference, a marker elsewhere, and everything in a run another run started', () => {
    const step = { id: 's', type: 'api_call', config: { headers: { a: '${input.a}', b: '${secrets.svc.token}' } } };
    const inputs = { a: { $secret: 'svc.token' } };
    const references = collectStepSecretReferences(step, inputs);
    const shared = effectiveRunAuthority({ [RUN_AUTHORITY_KEY]: { shared: true, owners: [], starterSecrets: [{ path: ['a'], name: 'svc.token' }] } }, null, STARTER);
    expect(refuseInSharedRun(references, shared)).toMatch(/Secret "svc\.token" is written in the workflow definition/);
    expect(refuseInSharedRun(collectStepSecretReferences({ ...step, config: { headers: { a: '${input.a}' } } }, inputs), shared)).toBeNull();
    expect(refuseInSharedRun(collectStepSecretReferences({ ...step, config: { headers: { a: '${input.a}' } } }, { a: { $secret: 'other' } }), shared))
      .toMatch(/Secret "other" at input\.a was not passed in/);
    const chained = effectiveRunAuthority({ [RUN_AUTHORITY_KEY]: { shared: true, owners: [], starterSecrets: [], startedByRun: true } }, null, STARTER);
    expect(refuseInSharedRun(references, chained)).toMatch(/no secret resolves in a run started that way/);
    expect(refuseInSharedRun(references, effectiveRunAuthority({}, null, STARTER))).toBeNull();
  });
});

describe('helpers', () => {
  it('hand a child only the parent\'s shared status and owners', () => {
    const authority = effectiveRunAuthority({ [RUN_AUTHORITY_KEY]: buildRunAuthority({ workflow: USER_ENTRY, identityUserId: STARTER, originKind: 'manual', payload: { t: { $secret: 'a' } } }) }, null, STARTER);
    expect(parentAuthorityFor(authority)).toEqual({ shared: true, owners: [{ userId: OWNER, clientKey: 'client-a' }], starterSecrets: [], startedByRun: false });
    expect(parentAuthorityFor(effectiveRunAuthority({}, null, OWNER))).toBeNull();
  });

  it('say whether a planned run would be shared', () => {
    expect(isSharedFor(USER_ENTRY, STARTER)).toBe(true);
    expect(isSharedFor(USER_ENTRY, OWNER)).toBe(false);
    expect(isSharedFor({ nameSpace: 'core' } as any, STARTER)).toBe(false);
  });
});

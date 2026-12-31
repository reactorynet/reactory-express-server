/**
 * WP-62: the per-client switch for user-owned workflows.
 *
 * The setting, how long a value is kept, the access rule it adds, how the
 * access service, schedules, the firing check and the runner use it, and the
 * audit event a change writes. The doors themselves are in the access matrix
 * (`services/Workflow/__tests__/accessMatrix.test.ts`).
 */
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import {
  assertUserWorkflowsEnabled,
  forgetUserWorkflowsSwitch,
  isUserWorkflowsEnabled,
  recordUserWorkflowsSwitchChange,
  setUserWorkflowsClientReader,
  setUserWorkflowsSwitchClock,
  setUserWorkflowsSwitchLookup,
  USER_WORKFLOWS_NOT_ENABLED_CODE,
  USER_WORKFLOWS_NOT_ENABLED_MESSAGE,
  USER_WORKFLOWS_SETTING_NAME,
  USER_WORKFLOWS_SWITCH_AUDIT_ACTION,
  USER_WORKFLOWS_SWITCH_TTL_MS,
  userWorkflowsEnabledByData,
  userWorkflowsEnabledIn,
  userWorkflowsSwitchFromClients,
  UserWorkflowsNotEnabledError,
} from '../userWorkflowsSwitch';
import { assertUserWorkflowClientEnabled, UserWorkflowStartError } from '../userWorkflowStart';
import { evaluateAccess, evaluateUserWorkflowSwitch, userWorkflowClientsOf } from '../../access/policy';
import { buildWorkflowPrincipal } from '../../access/principal';
import { WorkflowAccessService } from '../../access/WorkflowAccessService';
import type { WorkflowAccessResource } from '../../access/types';
import { scheduleAccessResource, schedulesUserOwnedWorkflow } from '../../../services/Workflow/scheduleAccess';
import { checkScheduleMayFire, type IScheduleFiringCheckInput } from '../../Scheduler/firingChecks';

const CLIENT_A = { _id: 'ca6200000000000000000000', key: 'client-a' };
const OWNER = 'a62000000000000000000001';
const on = (data: unknown = { enabled: true }) => ({ ...CLIENT_A, settings: [{ name: USER_WORKFLOWS_SETTING_NAME, data }] });

const owned = (clients: string[] = [CLIENT_A.key]): WorkflowAccessResource => ({
  kind: 'workflow',
  id: `user-${OWNER}.Report@1.0.0`,
  origin: 'user',
  access: { ownerId: OWNER, clients, visibility: 'private' },
});
const platform: WorkflowAccessResource = { kind: 'workflow', id: 'core.Open@1.0.0', origin: 'module', access: null };

const principal = (roles: string[], documentRoles: string[] = [], userId = OWNER) => buildWorkflowPrincipal(
  { _id: userId, roles: documentRoles, memberships: [{ clientId: CLIENT_A._id, organizationId: null, businessUnitId: null, roles, enabled: true }] },
  CLIENT_A,
  { teamIds: [], businessUnits: [] },
);

afterEach(() => {
  setUserWorkflowsSwitchLookup(null);
  setUserWorkflowsClientReader(null);
  setUserWorkflowsSwitchClock(null);
});

describe('the setting', () => {
  it.each([
    [{ enabled: true }, true],
    [true, true],
    [{ enabled: false }, false],
    [{ enabled: 'true' }, false],
    [{ enabled: 1 }, false],
    ['enabled', false],
    [null, false],
    [undefined, false],
    [{}, false],
  ])('data %p turns it on: %p', (data, expected) => {
    expect(userWorkflowsEnabledByData(data)).toBe(expected);
  });

  it('is off for a client without the setting, or with malformed settings', () => {
    expect(userWorkflowsEnabledIn(on())).toBe(true);
    expect(userWorkflowsEnabledIn({ ...CLIENT_A, settings: [] })).toBe(false);
    expect(userWorkflowsEnabledIn({ ...CLIENT_A, settings: [{ name: 'workflow.definitions.limits', data: { enabled: true } }] })).toBe(false);
    expect(userWorkflowsEnabledIn({ ...CLIENT_A, settings: 'nope' })).toBe(false);
    expect(userWorkflowsEnabledIn(null)).toBe(false);
  });
});

describe('reading the switch', () => {
  it('is off when the client is not found, the read fails, or no client is named', async () => {
    setUserWorkflowsClientReader(async (client) => (client === 'missing' ? null : Promise.reject(new Error('database down'))));
    await expect(isUserWorkflowsEnabled('missing')).resolves.toBe(false);
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(false);
    await expect(isUserWorkflowsEnabled('')).resolves.toBe(false);
    await expect(isUserWorkflowsEnabled(null)).resolves.toBe(false);
  });

  it('is off without a database connection, without waiting for one', async () => {
    const started = Date.now();
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it(`keeps a value for ${USER_WORKFLOWS_SWITCH_TTL_MS} ms, under the client's key and id, then reads it again`, async () => {
    let now = 1_000_000;
    setUserWorkflowsSwitchClock(() => now);
    let stored: any = on();
    const reader = jest.fn(async () => stored);
    setUserWorkflowsClientReader(reader);

    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(true);
    stored = on({ enabled: false });
    now += USER_WORKFLOWS_SWITCH_TTL_MS - 1;
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(true);
    await expect(isUserWorkflowsEnabled(CLIENT_A._id)).resolves.toBe(true);
    expect(reader).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(false);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    const reader = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(on());
    setUserWorkflowsClientReader(reader);
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(false);
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(true);
  });

  it('forgets a client at once when told to', async () => {
    let stored: any = on();
    setUserWorkflowsClientReader(async () => stored);
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(true);
    stored = on({ enabled: false });
    forgetUserWorkflowsSwitch({ id: CLIENT_A._id, key: CLIENT_A.key });
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(false);
  });

  it('can be answered from client objects in tests', async () => {
    setUserWorkflowsSwitchLookup(userWorkflowsSwitchFromClients([on()]));
    await expect(isUserWorkflowsEnabled('client-a')).resolves.toBe(true);
    await expect(isUserWorkflowsEnabled(CLIENT_A._id)).resolves.toBe(true);
    await expect(isUserWorkflowsEnabled('client-b')).resolves.toBe(false);
  });

  it('refuses the current client with the message every authoring call ends with', async () => {
    setUserWorkflowsSwitchLookup(async () => false);
    const refusal = await assertUserWorkflowsEnabled({ partner: CLIENT_A }).catch((error) => error);
    expect(refusal).toBeInstanceOf(UserWorkflowsNotEnabledError);
    expect(refusal.message).toBe(USER_WORKFLOWS_NOT_ENABLED_MESSAGE);
    expect(refusal.meta).toEqual({ code: USER_WORKFLOWS_NOT_ENABLED_CODE });
    await expect(assertUserWorkflowsEnabled({ partner: null })).rejects.toBeInstanceOf(UserWorkflowsNotEnabledError);
    setUserWorkflowsSwitchLookup(async () => true);
    await expect(assertUserWorkflowsEnabled({ partner: CLIENT_A })).resolves.toBeUndefined();
  });
});

describe('the access rule', () => {
  it('covers user-owned workflows and schedules of them, not platform workflows or runs', () => {
    expect(userWorkflowClientsOf(owned())).toEqual([CLIENT_A.key]);
    expect(userWorkflowClientsOf({ kind: 'workflow', origin: 'user', access: null })).toEqual([]);
    expect(userWorkflowClientsOf(platform)).toBeNull();
    expect(userWorkflowClientsOf({ kind: 'schedule', ownerId: OWNER, clientId: CLIENT_A._id, userOwnedWorkflow: true })).toEqual([CLIENT_A._id]);
    expect(userWorkflowClientsOf({ kind: 'schedule', ownerId: OWNER, clientId: CLIENT_A._id })).toBeNull();
    expect(userWorkflowClientsOf({ kind: 'instance', initiatorId: OWNER, clientId: CLIENT_A.key })).toBeNull();
  });

  it('denies everyone, platform roles included, while the client has it off', () => {
    const sysadmin = principal(['USER'], ['SYSADMIN'], 'a62000000000000000000009');
    for (const who of [principal(['USER']), principal(['USER', 'WORKFLOW_ADMIN'], [], 'a62000000000000000000002'), sysadmin]) {
      for (const permission of ['view', 'execute', 'schedule', 'edit', 'manage'] as const) {
        expect(evaluateAccess(who, permission, owned())).toMatchObject({ allowed: false, rule: 'feature-disabled' });
        expect(evaluateAccess(who, permission, owned(), { userWorkflowClients: { [CLIENT_A.key]: false } }).rule).toBe('feature-disabled');
      }
    }
    expect(evaluateAccess(principal(['USER']), 'edit', owned(), { userWorkflowClients: { [CLIENT_A.key]: true } }))
      .toMatchObject({ allowed: true, rule: 'owner' });
    expect(evaluateAccess(sysadmin, 'manage', owned(), { userWorkflowClients: { [CLIENT_A.key]: true } }))
      .toMatchObject({ allowed: true, rule: 'platform-role' });
  });

  it('leaves platform workflows and runs alone', () => {
    expect(evaluateUserWorkflowSwitch(platform)).toBeNull();
    expect(evaluateAccess(principal(['USER']), 'execute', platform)).toMatchObject({ allowed: true, rule: 'platform-default' });
    expect(evaluateAccess(principal(['USER']), 'view', { kind: 'instance', initiatorId: OWNER, clientId: CLIENT_A.key }))
      .toMatchObject({ allowed: true, rule: 'initiator' });
  });

  it('needs every client a workflow names to have it on', () => {
    const two = owned([CLIENT_A.key, 'client-b']);
    expect(evaluateUserWorkflowSwitch(two, { userWorkflowClients: { [CLIENT_A.key]: true } })?.rule).toBe('feature-disabled');
    expect(evaluateUserWorkflowSwitch(two, { userWorkflowClients: { [CLIENT_A.key]: true, 'client-b': true } })).toBeNull();
  });
});

describe('the access service', () => {
  const context = { user: { _id: OWNER, memberships: [] }, partner: CLIENT_A, log: jest.fn() } as any;

  it('reads the switch again on every call, so a long-lived instance follows a change', async () => {
    let enabled = true;
    const read = jest.fn(async () => enabled);
    const service = new WorkflowAccessService({ isUserWorkflowsEnabled: read, findTeamIds: async () => [], findBusinessUnits: async () => [] }, context);
    await expect(service.can('view', owned())).resolves.toBe(true);
    enabled = false;
    await expect(service.can('view', owned())).resolves.toBe(false);
    await expect(service.filter('view', [owned(), platform])).resolves.toEqual([platform]);
    expect(read).toHaveBeenCalledWith(CLIENT_A.key);
  });

  it('counts a read that throws as off', async () => {
    const service = new WorkflowAccessService({
      isUserWorkflowsEnabled: async () => { throw new Error('down'); },
      findTeamIds: async () => [],
      findBusinessUnits: async () => [],
    }, context);
    await expect(service.explain('view', owned())).resolves.toMatchObject({ allowed: false, rule: 'feature-disabled' });
  });

  it('does not read the switch for platform workflows', async () => {
    const read = jest.fn(async () => false);
    const service = new WorkflowAccessService({ isUserWorkflowsEnabled: read, findTeamIds: async () => [], findBusinessUnits: async () => [] }, context);
    await service.can('view', platform);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('schedules', () => {
  it('marks a schedule that starts a user-owned workflow', () => {
    const personal = { config: { id: 'db:1', workflow: { nameSpace: `user-${OWNER}`, name: 'Report' } }, ownerId: OWNER, clientId: CLIENT_A._id };
    expect(scheduleAccessResource(personal)).toMatchObject({ kind: 'schedule', userOwnedWorkflow: true });
    expect(schedulesUserOwnedWorkflow({ id: 'f', workflow: { id: `user-${OWNER}.Report@1.0.0` } })).toBe(true);
    expect(scheduleAccessResource({ config: { id: 'db:2', workflow: { nameSpace: 'core', name: 'Open' } }, ownerId: OWNER }))
      .not.toHaveProperty('userOwnedWorkflow');
  });

  const input = (nameSpace: string): IScheduleFiringCheckInput => ({
    scheduleId: 'db:1',
    source: 'database',
    ownerId: OWNER,
    clientId: CLIENT_A._id,
    clientKey: CLIENT_A.key,
    workflow: { nameSpace, name: 'Report', version: '1.0.0' },
    slot: new Date('2026-12-30T10:00:00Z'),
  });

  const dependencies = (enabled: () => boolean, mayExecute = true) => ({
    isUserWorkflowsEnabled: jest.fn(async () => enabled()),
    loadOwner: jest.fn(async () => ({ principal: principal(['USER']), client: on(), isWorkflowAdmin: true } as any)),
    findWorkflow: jest.fn(() => ({ nameSpace: `user-${OWNER}`, name: 'Report', version: '1.0.0', origin: 'user', ownerId: OWNER, clientKey: CLIENT_A.key } as any)),
    mayExecute: jest.fn(async () => mayExecute),
    countActiveRuns: jest.fn(async () => 0),
  });

  it('skips the slot of a schedule on a user-owned workflow while the switch is off, and keeps the schedule enabled', async () => {
    const deps = dependencies(() => false);
    const decision = await checkScheduleMayFire(input(`user-${OWNER}`), deps);
    expect(decision).toMatchObject({ allow: false, disable: false });
    expect((decision as any).reason).toMatch(/not enabled for this client/);
    expect(deps.loadOwner).not.toHaveBeenCalled();
  });

  it('fires again once the switch is on', async () => {
    await expect(checkScheduleMayFire(input(`user-${OWNER}`), dependencies(() => true))).resolves.toEqual({ allow: true });
  });

  it('skips, never disables, when the switch went off between the checks', async () => {
    let calls = 0;
    const deps = dependencies(() => (calls++ === 0), false);
    await expect(checkScheduleMayFire(input(`user-${OWNER}`), deps)).resolves.toMatchObject({ allow: false, disable: false });
  });

  it('does not touch schedules on platform workflows', async () => {
    const deps = dependencies(() => false);
    deps.findWorkflow.mockReturnValue({ nameSpace: 'core', name: 'Report', version: '1.0.0' } as any);
    await expect(checkScheduleMayFire(input('core'), deps)).resolves.toEqual({ allow: true });
    expect(deps.isUserWorkflowsEnabled).not.toHaveBeenCalled();
  });
});

describe('the runner', () => {
  const entry = { nameSpace: `user-${OWNER}`, name: 'Report', version: '1.0.0', origin: 'user', ownerId: OWNER, clientKey: CLIENT_A.key };

  it('refuses to start a user-owned workflow while its client has the switch off', async () => {
    const refusal = await assertUserWorkflowClientEnabled(entry, async () => false).catch((error) => error);
    expect(refusal).toBeInstanceOf(UserWorkflowStartError);
    expect(refusal.code).toBe('USER_WORKFLOWS_NOT_ENABLED');
    await expect(assertUserWorkflowClientEnabled({ ...entry, clientKey: '' }, async () => true)).rejects.toBeInstanceOf(UserWorkflowStartError);
    await expect(assertUserWorkflowClientEnabled(entry, async () => { throw new Error('down'); })).rejects.toBeInstanceOf(UserWorkflowStartError);
  });

  it('starts it while the switch is on, and never asks for platform workflows', async () => {
    await expect(assertUserWorkflowClientEnabled(entry, async () => true)).resolves.toBeUndefined();
    const read = jest.fn(async () => false);
    await expect(assertUserWorkflowClientEnabled({ nameSpace: 'core', name: 'Open', version: '1.0.0' }, read)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('a change of the switch', () => {
  const audit = () => ({ logAuditEvent: jest.fn(async () => undefined) });
  const contextWith = (service: any) => ({ user: { _id: 'a62000000000000000000005' }, getService: () => service, log: jest.fn() });

  it('is audited when the value moves, in the client it applies to', async () => {
    const service = audit();
    await recordUserWorkflowsSwitchChange(contextWith(service), { id: CLIENT_A._id, key: CLIENT_A.key }, { settings: [] }, on());
    expect(service.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: USER_WORKFLOWS_SWITCH_AUDIT_ACTION,
      resourceType: 'workflow_settings',
      resourceId: USER_WORKFLOWS_SETTING_NAME,
      organizationId: CLIENT_A._id,
      actorId: 'a62000000000000000000005',
      metadata: { setting: USER_WORKFLOWS_SETTING_NAME, clientKey: CLIENT_A.key, enabled: true, previous: false },
    }));
  });

  it('is not audited when the value stays the same, and drops the cached value either way', async () => {
    const service = audit();
    let stored: any = on();
    setUserWorkflowsClientReader(async () => stored);
    await expect(isUserWorkflowsEnabled(CLIENT_A.key)).resolves.toBe(true);
    stored = on({ enabled: false });
    await recordUserWorkflowsSwitchChange(contextWith(service), { id: CLIENT_A._id, key: CLIENT_A.key }, on(), on({ enabled: 'yes' }));
    expect(service.logAuditEvent).toHaveBeenCalledTimes(1);
    await recordUserWorkflowsSwitchChange(contextWith(service), { id: CLIENT_A._id, key: CLIENT_A.key }, { settings: [] }, { settings: [] });
    expect(service.logAuditEvent).toHaveBeenCalledTimes(1);
    await expect(isUserWorkflowsEnabled(CLIENT_A.key)).resolves.toBe(false);
  });

  it('never throws when the audit cannot be written', async () => {
    const failing = { logAuditEvent: jest.fn(async () => { throw new Error('down'); }) };
    await expect(recordUserWorkflowsSwitchChange(contextWith(failing), { id: CLIENT_A._id }, null, on())).resolves.toBeUndefined();
  });
});

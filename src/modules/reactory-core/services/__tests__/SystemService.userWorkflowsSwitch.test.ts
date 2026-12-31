/**
 * WP-62: saving a client's settings audits a change of the switch for
 * user-owned workflows (`workflow.definitions.enabled`), and drops the value
 * this server keeps, so the change applies here at once.
 */
import SystemService from '../SystemService';
import { ReactoryClient } from '@reactory/server-modules/reactory-core/models';
import {
  isUserWorkflowsEnabled,
  setUserWorkflowsClientReader,
  USER_WORKFLOWS_SETTING_NAME,
  USER_WORKFLOWS_SWITCH_AUDIT_ACTION,
} from '../../workflow/definitions/userWorkflowsSwitch';

jest.mock('@reactory/server-core/modules', () => ({ enabled: [] }));
jest.mock('@reactory/server-core/graph/ReactoryApolloClient', () => ({ queryGraph: jest.fn(), mutateGraph: jest.fn() }));
jest.mock('@reactory/server-core/express/middleware/validatedClientCache', () => ({ invalidateValidatedClient: jest.fn() }));
jest.mock('@reactory/server-modules/reactory-core/models', () => ({
  ReactoryClient: { findById: jest.fn(), findByIdAndUpdate: jest.fn() },
  Menu: { findByIdAndUpdate: jest.fn(), create: jest.fn() },
}));
jest.mock('../ThemeService', () => ({ ThemeService: jest.fn().mockImplementation(() => ({})) }));

const CLIENT_ID = '64b000000000000000000062';
const switchSetting = (enabled: boolean) => ({ name: USER_WORKFLOWS_SETTING_NAME, data: { enabled } });
const stored = (settings: any[]) => ({ _id: CLIENT_ID, key: 'app-a', settings });

const audit = { logAuditEvent: jest.fn(async () => undefined) };
const service = () => new SystemService({} as any, {
  error: jest.fn(),
  log: jest.fn(),
  partner: undefined,
  user: { _id: 'a62400000000000000000001' },
  getService: (id: string) => (id === 'core.ReactoryAuditService@1.0.0' ? audit : undefined),
} as any);

const before = (settings: any[]) => (ReactoryClient.findById as jest.Mock).mockReturnValue({
  select: () => ({ lean: () => ({ exec: async () => stored(settings) }) }),
});
const after = (settings: any[]) => (ReactoryClient.findByIdAndUpdate as jest.Mock).mockReturnValue({ exec: async () => stored(settings) });

beforeEach(() => jest.clearAllMocks());
afterEach(() => setUserWorkflowsClientReader(null));

describe('SystemService.updateSettings and the user-owned workflows switch', () => {
  it('audits turning it on, in the client it applies to', async () => {
    before([]);
    after([switchSetting(true)]);
    await service().updateSettings(CLIENT_ID, [switchSetting(true)]);
    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: USER_WORKFLOWS_SWITCH_AUDIT_ACTION,
      organizationId: CLIENT_ID,
      actorId: 'a62400000000000000000001',
      metadata: expect.objectContaining({ enabled: true, previous: false, clientKey: 'app-a' }),
    }));
  });

  it('audits turning it off, and nothing when it does not move', async () => {
    before([switchSetting(true)]);
    after([switchSetting(false)]);
    await service().updateSettings(CLIENT_ID, [switchSetting(false)]);
    expect(audit.logAuditEvent).toHaveBeenCalledTimes(1);
    before([switchSetting(false)]);
    after([switchSetting(false), { name: 'other', data: 1 }]);
    await service().updateSettings(CLIENT_ID, []);
    expect(audit.logAuditEvent).toHaveBeenCalledTimes(1);
  });

  it('drops the value this server keeps, so the change applies here at once', async () => {
    let current: any = stored([switchSetting(true)]);
    setUserWorkflowsClientReader(async () => current);
    await expect(isUserWorkflowsEnabled('app-a')).resolves.toBe(true);
    current = stored([switchSetting(false)]);
    before([switchSetting(true)]);
    after([switchSetting(false)]);
    await service().updateSettings(CLIENT_ID, [switchSetting(false)]);
    await expect(isUserWorkflowsEnabled('app-a')).resolves.toBe(false);
  });

  it('saves the settings even when the earlier ones cannot be read', async () => {
    (ReactoryClient.findById as jest.Mock).mockImplementation(() => { throw new Error('down'); });
    after([switchSetting(true)]);
    await expect(service().updateSettings(CLIENT_ID, [switchSetting(true)])).resolves.toMatchObject({ key: 'app-a' });
  });
});

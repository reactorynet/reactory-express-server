/**
 * WP-37: the client settings of step approval: how long a request waits
 * (`workflow.approvals.expiry`) and how many one run may have open
 * (`workflow.approvals.limits`).
 */
import {
  DEFAULT_OPEN_REQUESTS_PER_RUN,
  openRequestLimitFromData,
  openRequestLimitOfClient,
  setStepApprovalLimitLookup,
  STEP_APPROVAL_LIMITS_SETTING_NAME,
  stepApprovalOpenRequestLimit,
  DEFAULT_STEP_APPROVAL_EXPIRY_MS,
  expiryMsFromData,
  expiryMsOfClient,
  setStepApprovalExpiryLookup,
  STEP_APPROVAL_EXPIRY_SETTING_NAME,
  stepApprovalExpiryMs,
} from '../approvalSettings';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

afterEach(() => {
  setStepApprovalExpiryLookup(null);
  setStepApprovalLimitLookup(null);
});

describe('the expiry setting', () => {
  it('defaults to 7 days', () => {
    expect(DEFAULT_STEP_APPROVAL_EXPIRY_MS).toBe(7 * DAY);
    expect(expiryMsOfClient({ settings: [] })).toBe(7 * DAY);
    expect(expiryMsOfClient(null)).toBe(7 * DAY);
  });

  it('reads days, hours, or a plain number of days', () => {
    const client = (data: unknown) => ({ settings: [{ name: STEP_APPROVAL_EXPIRY_SETTING_NAME, data }] });
    expect(expiryMsOfClient(client({ days: 3 }))).toBe(3 * DAY);
    expect(expiryMsOfClient(client({ hours: 12 }))).toBe(12 * HOUR);
    expect(expiryMsOfClient(client({ days: 1.5 }))).toBe(36 * HOUR);
    expect(expiryMsOfClient(client(14))).toBe(14 * DAY);
  });

  it('accepts 1 hour to 30 days; anything else, or anything malformed, means the default', () => {
    expect(expiryMsFromData({ hours: 1 })).toBe(HOUR);
    expect(expiryMsFromData({ days: 30 })).toBe(30 * DAY);
    for (const data of [{ hours: 0.5 }, { days: 31 }, { days: 0 }, { days: -1 }, { days: 'seven' }, { days: 2, hours: 3 },
      { days: Number.NaN }, { days: Infinity }, 'seven', null, undefined, {}, true]) {
      expect(expiryMsFromData(data)).toBeNull();
      expect(expiryMsOfClient({ settings: [{ name: STEP_APPROVAL_EXPIRY_SETTING_NAME, data }] })).toBe(7 * DAY);
    }
  });

  it('answers the default for a client that names nothing or whose lookup fails', async () => {
    setStepApprovalExpiryLookup(async () => { throw new Error('down'); });
    expect(await stepApprovalExpiryMs('client-a')).toBe(7 * DAY);
    expect(await stepApprovalExpiryMs(null)).toBe(7 * DAY);
    setStepApprovalExpiryLookup(async () => 2 * HOUR);
    expect(await stepApprovalExpiryMs('client-a')).toBe(2 * HOUR);
    setStepApprovalExpiryLookup(async () => 60 * DAY);
    expect(await stepApprovalExpiryMs('client-a')).toBe(7 * DAY);
  });
});

describe('the open-request limit', () => {
  const client = (data: unknown) => ({ settings: [{ name: STEP_APPROVAL_LIMITS_SETTING_NAME, data }] });

  it('defaults to 10 open requests per run', () => {
    expect(DEFAULT_OPEN_REQUESTS_PER_RUN).toBe(10);
    expect(openRequestLimitOfClient({ settings: [] })).toBe(10);
    expect(openRequestLimitOfClient(null)).toBe(10);
  });

  it('accepts a whole number from 1 to 100; anything else means the default', () => {
    expect(openRequestLimitOfClient(client({ openRequestsPerRun: 1 }))).toBe(1);
    expect(openRequestLimitOfClient(client({ openRequestsPerRun: 100 }))).toBe(100);
    for (const data of [{ openRequestsPerRun: 0 }, { openRequestsPerRun: 101 }, { openRequestsPerRun: 2.5 }, { openRequestsPerRun: '5' }, 5, null, {}]) {
      expect(openRequestLimitFromData(data)).toBeNull();
      expect(openRequestLimitOfClient(client(data))).toBe(10);
    }
  });

  it('answers the default for a client that names nothing or whose lookup fails', async () => {
    expect(await stepApprovalOpenRequestLimit(null)).toBe(10);
    setStepApprovalLimitLookup(async () => { throw new Error('down'); });
    expect(await stepApprovalOpenRequestLimit('client-a')).toBe(10);
    setStepApprovalLimitLookup(async () => 3);
    expect(await stepApprovalOpenRequestLimit('client-a')).toBe(3);
    setStepApprovalLimitLookup(async () => 1000);
    expect(await stepApprovalOpenRequestLimit('client-a')).toBe(10);
  });
});

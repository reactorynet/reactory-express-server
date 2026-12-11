/**
 * WP-41: the per-client schedule limits and the owner notice, in isolation.
 */
jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import NotificationModel from '../../../models/Notification';
import {
  DEFAULT_SCHEDULE_LIMITS,
  SCHEDULE_LIMITS_SETTING_NAME,
  cronIntervalViolation,
  normaliseScheduleLimits,
  readClientScheduleLimits,
  shortestCronIntervalMs,
} from '../scheduleLimits';
import { createScheduleDisabledHandler, MY_SCHEDULES_LINK } from '../scheduleNotices';

const FROM = new Date('2026-12-01T00:00:00.000Z');
const MINUTE = 60_000;

describe('schedule limits', () => {
  it('defaults to 10 schedules per user, 15 minutes between firings and one run at a time', () => {
    expect(DEFAULT_SCHEDULE_LIMITS).toEqual({ maxSchedulesPerUser: 10, minIntervalMinutes: 15, maxConcurrent: 1 });
    expect(normaliseScheduleLimits(undefined)).toEqual(DEFAULT_SCHEDULE_LIMITS);
  });

  it('takes each valid field and replaces each malformed one with its default', () => {
    expect(normaliseScheduleLimits({ maxSchedulesPerUser: 3, minIntervalMinutes: '60', maxConcurrent: 2.7 }))
      .toEqual({ maxSchedulesPerUser: 3, minIntervalMinutes: 60, maxConcurrent: 2 });
    expect(normaliseScheduleLimits({ maxSchedulesPerUser: -1, minIntervalMinutes: 'soon', maxConcurrent: 0 }))
      .toEqual(DEFAULT_SCHEDULE_LIMITS);
    // Zero schedules (scheduling off for non-administrators) and no minimum interval are allowed.
    expect(normaliseScheduleLimits({ maxSchedulesPerUser: 0, minIntervalMinutes: 0 }))
      .toEqual({ maxSchedulesPerUser: 0, minIntervalMinutes: 0, maxConcurrent: 1 });
  });

  it('reads the client setting without creating it', () => {
    const getSetting = jest.fn((name: string, defaultValue: any) => (name === SCHEDULE_LIMITS_SETTING_NAME
      ? { data: { maxSchedulesPerUser: 2 } }
      : { data: defaultValue }));
    expect(readClientScheduleLimits({ getSetting })).toEqual({ ...DEFAULT_SCHEDULE_LIMITS, maxSchedulesPerUser: 2 });
    expect(getSetting).toHaveBeenCalledWith('workflow.schedules.limits', null, false);
    expect(readClientScheduleLimits(null)).toEqual(DEFAULT_SCHEDULE_LIMITS);
    expect(readClientScheduleLimits({ getSetting: () => { throw new Error('broken'); } })).toEqual(DEFAULT_SCHEDULE_LIMITS);
  });

  it.each([
    ['*/5 * * * *', 5 * MINUTE],
    ['0 * * * *', 60 * MINUTE],
    ['0 9 * * 1-5', 24 * 60 * MINUTE],
    ['0 9 * * 1', 7 * 24 * 60 * MINUTE],
    ['0,5 9 * * *', 5 * MINUTE],
    ['*/30 * * * * *', 30 * 1000],
  ])('finds the shortest gap of %s', (expression, gap) => {
    expect(shortestCronIntervalMs(expression, { from: FROM })).toBe(gap);
  });

  it('measures in the schedule\'s timezone, and finds no gap for a once-a-year firing that only recurs in a leap year', () => {
    expect(shortestCronIntervalMs('0 0 29 2 *', { from: FROM })).toBeNull();
    // Daily at 01:30 in London: 24 hours apart in UTC, but 23 across the
    // spring clock change, which is the shortest gap in the year.
    expect(shortestCronIntervalMs('30 1 * * *', { from: FROM })).toBe(24 * 60 * MINUTE);
    expect(shortestCronIntervalMs('30 1 * * *', { from: FROM, timezone: 'Europe/London' })).toBe(23 * 60 * MINUTE);
  });

  it('says why a cron expression fires too often', () => {
    expect(cronIntervalViolation('*/5 * * * *', null, 15, FROM))
      .toBe('The schedule would fire 5 minute(s) apart; this client allows at least 15 minute(s) between firings');
    expect(cronIntervalViolation('*/20 * * * * *', null, 1, FROM)).toMatch(/20 second\(s\) apart/);
    expect(cronIntervalViolation('*/15 * * * *', null, 15, FROM)).toBeNull();
    expect(cronIntervalViolation('* * * * *', null, 0, FROM)).toBeNull();
    expect(() => cronIntervalViolation('not a cron', null, 15, FROM)).toThrow(/Invalid cron expression/);
  });
});

describe('schedule disabled notice', () => {
  afterEach(() => jest.restoreAllMocks());

  const event = {
    scheduleId: 'db:0123456789abcdef01234567',
    scheduleName: 'Weekly report',
    ownerId: '0123456789abcdef01234568',
    clientId: '0123456789abcdef01234569',
    clientKey: 'client-a',
    workflowId: 'team.Report',
    reason: 'The owner may no longer run workflow team.Report',
    at: new Date('2026-12-01T08:00:00.000Z'),
  };

  it('writes an unread notification for the owner, through the platform notification model', async () => {
    const create = jest.spyOn(NotificationModel, 'create').mockResolvedValue({} as any);
    await createScheduleDisabledHandler()(event);
    expect(create).toHaveBeenCalledWith({
      user: event.ownerId,
      title: 'Schedule "Weekly report" was disabled',
      text: 'Your schedule "Weekly report" for team.Report was disabled and did not run: The owner may no longer run workflow team.Report',
      link: MY_SCHEDULES_LINK,
      createdAt: event.at,
      read: false,
      details: { kind: 'workflow_schedule.disabled', scheduleId: event.scheduleId, workflowId: 'team.Report', reason: event.reason },
    });
  });

  it('never fails the disable when the notification or the audit cannot be written', async () => {
    jest.spyOn(NotificationModel, 'create').mockRejectedValue(new Error('no database'));
    const audit = { logAuditEvent: jest.fn().mockRejectedValue(new Error('no audit')) };
    await expect(createScheduleDisabledHandler({ audit })(event)).resolves.toBeUndefined();
    expect(audit.logAuditEvent).toHaveBeenCalled();
  });

  it('notifies nobody for a schedule without an owner, but still audits', async () => {
    const notifyOwner = jest.fn();
    const audit = { logAuditEvent: jest.fn(async () => undefined) };
    await createScheduleDisabledHandler({ notifyOwner, audit })({ ...event, ownerId: null });
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'workflow_schedule.system_disable', actorType: 'system' }));
  });
});

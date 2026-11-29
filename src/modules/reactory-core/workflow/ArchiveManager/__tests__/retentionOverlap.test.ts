import { assessRetentionOverlap, describeRetentionTimerWindow } from '../retentionOverlap';
import { ARCHIVE_WORKFLOW_ID } from '../WorkflowArchiveService';

describe('assessRetentionOverlap (B5)', () => {
  it('keeps the timer off when retention is not configured', () => {
    for (const retentionDays of [undefined, null, '', 0, -5, 'not-a-number']) {
      const decision = assessRetentionOverlap({ retentionDays, archiveScheduleCount: 0 });
      expect(decision).toEqual({ conflict: false, timerShouldRun: false });
    }
  });

  it('does not disable the timer when the archive workflow is not scheduled', () => {
    const decision = assessRetentionOverlap({ retentionDays: 30, archiveScheduleCount: 0 });

    expect(decision.conflict).toBe(false);
    expect(decision.timerShouldRun).toBe(true);
    expect(decision.message).toBeUndefined();
  });

  it('disables the timer and warns when BOTH mechanisms are enabled', () => {
    const decision = assessRetentionOverlap({ retentionDays: '30', archiveScheduleCount: 2 });

    expect(decision.conflict).toBe(true);
    expect(decision.timerShouldRun).toBe(false);
    expect(decision.message).toContain('CONFLICT');
    expect(decision.message).toContain('WORKFLOW_RETENTION_DAYS=30');
    expect(decision.message).toContain(ARCHIVE_WORKFLOW_ID);
    expect(decision.message).toContain('DISABLED');
  });

  it('names the schedule count so an operator knows what to remove', () => {
    const decision = assessRetentionOverlap({ retentionDays: 14, archiveScheduleCount: 1 });
    expect(decision.message).toContain('1 active schedule');
  });
});

// ── #169 R2: the timer must not narrow (or appear to set) the window ─────────
describe('describeRetentionTimerWindow (#169 R2)', () => {
  it('never passes a window: WORKFLOW_RETENTION_DAYS is only the enable switch', () => {
    // The regression this pins: passing `days` here used to be clamped UP by the
    // shared raise-only resolver, so WORKFLOW_RETENTION_DAYS=7 archived on 30.
    const decision = describeRetentionTimerWindow({
      retentionDays: 7,
      canonicalWindow: undefined,
      effectiveWindowDays: 30,
    });

    expect(decision.olderThanDays).toBeUndefined();
    expect(decision.effectiveWindowDays).toBe(30);
    expect(decision.warning).toBeDefined();
    expect(decision.warning).toContain('WORKFLOW_RETENTION_DAYS=7');
    expect(decision.warning).toContain('30 day(s)');
    expect(decision.warning).toContain('REACTORY_WORKFLOW_ARCHIVE_DAYS');
  });

  it('warns when the canonical key is unset and the legacy value differs from the default', () => {
    const decision = describeRetentionTimerWindow({
      retentionDays: '14',
      canonicalWindow: '',
      effectiveWindowDays: 30,
    });
    expect(decision.warning).toContain('does not set the');
    expect(decision.warning).toContain('REACTORY_WORKFLOW_ARCHIVE_DAYS=14');
  });

  it('stays quiet when the legacy value already matches the effective window', () => {
    // 30 == the built-in default: behaviour is unchanged, so no warning is noise.
    const decision = describeRetentionTimerWindow({
      retentionDays: 30,
      canonicalWindow: undefined,
      effectiveWindowDays: 30,
    });
    expect(decision.warning).toBeUndefined();
    expect(decision.olderThanDays).toBeUndefined();
  });

  it('keeps the existing "enable switch only" warning when the canonical key is set', () => {
    const decision = describeRetentionTimerWindow({
      retentionDays: 7,
      canonicalWindow: '90',
      effectiveWindowDays: 90,
    });
    expect(decision.warning).toContain('only as the enable');
    expect(decision.warning).toContain('90 day(s)');
  });

  it('stays quiet when the canonical key is set to the same value as the legacy one', () => {
    const decision = describeRetentionTimerWindow({
      retentionDays: '30',
      canonicalWindow: '30',
      effectiveWindowDays: 30,
    });
    expect(decision.warning).toBeUndefined();
  });

  it('treats a non-positive effective window as 1 rather than reporting 0', () => {
    const decision = describeRetentionTimerWindow({
      retentionDays: 7,
      canonicalWindow: undefined,
      effectiveWindowDays: 0,
    });
    expect(decision.effectiveWindowDays).toBe(1);
  });
});

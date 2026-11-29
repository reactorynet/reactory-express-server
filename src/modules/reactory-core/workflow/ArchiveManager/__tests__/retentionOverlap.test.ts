import { assessRetentionOverlap } from '../retentionOverlap';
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

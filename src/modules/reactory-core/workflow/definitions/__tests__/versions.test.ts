import {
  INITIAL_WORKFLOW_VERSION,
  bumpPatchVersion,
  compareDefinitionVersions,
  isValidDefinitionVersion,
  newestDefinitionVersion,
} from '../versions';
import { compareWorkflowVersions } from '../../WorkflowRunner/WorkflowRunner';

describe('workflow definition versions', () => {
  it('compares segment by segment, as numbers', () => {
    expect(compareDefinitionVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareDefinitionVersions('1.9.0', '1.10.0')).toBeLessThan(0);
    expect(compareDefinitionVersions('2.0.0', '1.99.99')).toBeGreaterThan(0);
    expect(compareDefinitionVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareDefinitionVersions('01.0.0', '1.0.0')).toBe(0);
  });

  it('agrees with the runner\'s compareWorkflowVersions until the two are consolidated', () => {
    const versions = ['0.0.1', '1.0.0', '1.0.10', '1.0.9', '1.9.0', '1.10.0', '2.0.0', '10.0.0'];
    for (const a of versions) {
      for (const b of versions) {
        expect(Math.sign(compareDefinitionVersions(a, b))).toBe(Math.sign(compareWorkflowVersions(a, b)));
      }
    }
  });

  it('finds the newest version', () => {
    expect(newestDefinitionVersion(['1.9.0', '1.10.0', '1.2.0'])).toBe('1.10.0');
    expect(newestDefinitionVersion([])).toBeNull();
  });

  it('bumps the patch number', () => {
    expect(bumpPatchVersion('1.0.0')).toBe('1.0.1');
    expect(bumpPatchVersion('1.10.9')).toBe('1.10.10');
    expect(() => bumpPatchVersion('1.0')).toThrow();
    expect(INITIAL_WORKFLOW_VERSION).toBe('1.0.0');
  });

  it('accepts MAJOR.MINOR.PATCH only', () => {
    expect(isValidDefinitionVersion('1.0.0')).toBe(true);
    expect(isValidDefinitionVersion('1.0')).toBe(false);
    expect(isValidDefinitionVersion('1.0.0-beta')).toBe(false);
    expect(isValidDefinitionVersion('v1.0.0')).toBe(false);
    expect(isValidDefinitionVersion(null)).toBe(false);
  });
});

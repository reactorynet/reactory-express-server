/**
 * Version helpers for user-owned workflow definitions.
 *
 * Versions are `MAJOR.MINOR.PATCH`, numbers only, as the workflow schema
 * requires (`YamlFlow/schema/WorkflowSchema.json`). They are compared number
 * by number, so `1.10.0` is newer than `1.9.0`.
 *
 * `compareDefinitionVersions` mirrors `compareWorkflowVersions` in
 * `workflow/WorkflowRunner/WorkflowRunner.ts`. It is repeated here so that the
 * definition store does not import the runner. Consolidate the two when the
 * runner is integrated with the store (WP-31).
 */

/** The only version format a stored definition may carry. */
export const WORKFLOW_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/** The version given to the first published version of a workflow. */
export const INITIAL_WORKFLOW_VERSION = '1.0.0';

export const isValidDefinitionVersion = (version: unknown): version is string =>
  typeof version === 'string' && WORKFLOW_VERSION_PATTERN.test(version);

/**
 * Compare two versions segment by segment. Missing or non-numeric segments
 * count as 0. Returns a negative number when `a` is older, a positive number
 * when `a` is newer and 0 when they are equal.
 */
export const compareDefinitionVersions = (a: string, b: string): number => {
  const parse = (value: string): number[] => String(value || '0')
    .trim()
    .split('.')
    .map((segment) => parseInt(segment, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length, 3);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

/** The newest of a list of versions, or null for an empty list. */
export const newestDefinitionVersion = (versions: string[]): string | null =>
  versions.reduce<string | null>(
    (newest, candidate) =>
      newest === null || compareDefinitionVersions(candidate, newest) > 0 ? candidate : newest,
    null,
  );

/** `1.2.3` becomes `1.2.4`. The input must be a valid version. */
export const bumpPatchVersion = (version: string): string => {
  if (!isValidDefinitionVersion(version)) {
    throw new Error(`Cannot bump an invalid workflow version: '${version}'`);
  }
  const [major, minor, patch] = version.split('.').map((segment) => parseInt(segment, 10));
  return `${major}.${minor}.${patch + 1}`;
};

/**
 * Finds schedule properties that look like credentials (WP-62).
 *
 * Platform schedules are YAML files in `<APP_DATA_ROOT>/workflows/schedules`
 * (`FileScheduleStore`). Their `properties` are plain text on disk and become
 * the inputs of every run. A credential typed there should move to a keychain:
 * store it in the keychain of the user the schedule runs as, and replace the
 * value with the marker `{ "$secret": "NAME" }` (see "Secrets in schedules"
 * in `docs/USER_WORKFLOWS_ROLLOUT.md`).
 *
 * This module only reads. It reports, for each finding, the file, the
 * schedule id, the property path and why it was reported, and never the
 * value. `scripts/ops/scan-schedule-credentials.ts` runs it over the folder.
 *
 * A property is reported when:
 *
 * - `name`: its name (or a parent's) suggests a credential, such as
 *   `password`, `token`, `apiKey`, `clientSecret` or `authorization`, and its
 *   value is a non-empty string or number;
 * - `jwt`, `private-key`, `bearer`, `basic`, `url-credentials`,
 *   `token-prefix`, `access-key-id`: its value has the shape of a credential,
 *   whatever the name.
 *
 * Not reported: a secret marker (`{ "$secret": "NAME" }`), a template
 * reference (`${...}`), empty values, booleans, and names such as
 * `tokenUrl` or `passwordPolicy` whose last word is not a credential word.
 * The rules are heuristics: expect some false positives, and read each
 * finding before acting on it.
 */
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

export type CredentialReason =
  | 'name'
  | 'jwt'
  | 'private-key'
  | 'bearer'
  | 'basic'
  | 'url-credentials'
  | 'token-prefix'
  | 'access-key-id';

export interface ICredentialFinding {
  /** Path of the file, as given to the scan. */
  file: string;
  /** The schedule's `id`, or null when the file names none. */
  scheduleId: string | null;
  /** Dotted path from the schedule, starting at `properties`, e.g. `properties.api.headers[0].value`. */
  path: string;
  reason: CredentialReason;
}

export interface IScheduleFileProblem {
  file: string;
  /** Why the file could not be scanned. Never contains file content. */
  error: string;
}

export interface IScheduleCredentialScan {
  directory: string;
  filesScanned: number;
  findings: ICredentialFinding[];
  problems: IScheduleFileProblem[];
}

/** The words that make a property name look like a credential, as the last word of the name. */
const CREDENTIAL_WORDS = new Set([
  'password', 'passwd', 'pwd', 'passphrase', 'pass',
  'secret', 'token', 'apikey', 'key', 'credential', 'credentials',
  'authorization', 'auth', 'bearer', 'cookie', 'session', 'signature', 'pin',
]);

/** Words that, before `key`, still mean a credential (`apiKey`, `privateKey`, `accessKey`). */
const KEY_QUALIFIERS = new Set(['api', 'private', 'access', 'secret', 'signing', 'encryption', 'client', 'master', 'auth', 'subscription']);

/** Splits a property name into lower-case words: `clientSecret`, `client_secret`, `client-secret` -> client, secret. */
const wordsOf = (name: string): string[] => name
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .split(/[^A-Za-z0-9]+/)
  .filter(Boolean)
  .map((word) => word.toLowerCase());

/** Whether a property name suggests that its value is a credential. */
export function isCredentialName(name: string): boolean {
  const words = wordsOf(String(name ?? ''));
  if (words.length === 0) return false;
  const last = words[words.length - 1];
  if (last === 'key') {
    // A bare `key` is usually an identifier; `apiKey`, `privateKey` and the like are not.
    return words.length > 1 && KEY_QUALIFIERS.has(words[words.length - 2]);
  }
  if (last === 'apikey') return true;
  return CREDENTIAL_WORDS.has(last);
}

const VALUE_RULES: Array<{ reason: CredentialReason; test: (value: string) => boolean }> = [
  { reason: 'private-key', test: (value) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value) },
  { reason: 'jwt', test: (value) => /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(value) },
  { reason: 'bearer', test: (value) => /^\s*bearer\s+\S{12,}/i.test(value) },
  { reason: 'basic', test: (value) => /^\s*basic\s+[A-Za-z0-9+/=]{8,}\s*$/i.test(value) },
  { reason: 'url-credentials', test: (value) => /^[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i.test(value) },
  {
    reason: 'token-prefix',
    test: (value) => /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,})\b/.test(value),
  },
  { reason: 'access-key-id', test: (value) => /\b(AKIA|ASIA)[0-9A-Z]{16}\b/.test(value) },
];

const isSecretMarker = (value: unknown): boolean =>
  !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value as object).length === 1 && typeof (value as Record<string, unknown>).$secret === 'string';

const isTemplateReference = (value: string): boolean => /^\s*\$\{[^}]+\}\s*$/.test(value);

const childPath = (parent: string, key: string | number): string =>
  (typeof key === 'number' ? `${parent}[${key}]` : /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`);

/**
 * The findings in one value tree. `underCredentialName` is true below a
 * property whose name suggests a credential (for `auth: { user, pass }` the
 * whole object is reported through its leaves).
 */
export function findCredentialValues(
  value: unknown,
  at: string,
  underCredentialName = false,
): Array<{ path: string; reason: CredentialReason }> {
  if (value === null || value === undefined || isSecretMarker(value)) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findCredentialValues(item, childPath(at, index), underCredentialName));
  }
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
      findCredentialValues(child, childPath(at, key), underCredentialName || isCredentialName(key)));
  }
  if (typeof value !== 'string' && typeof value !== 'number') return [];
  const valueText = String(value);
  if (valueText.trim() === '' || isTemplateReference(valueText)) return [];
  const shaped = VALUE_RULES.find((rule) => rule.test(valueText));
  if (shaped) return [{ path: at, reason: shaped.reason }];
  return underCredentialName ? [{ path: at, reason: 'name' }] : [];
}

/** The findings in one parsed schedule file. Only `properties` is scanned. */
export function scanScheduleDocument(file: string, document: unknown): ICredentialFinding[] {
  if (!document || typeof document !== 'object') return [];
  const schedule = document as Record<string, unknown>;
  const scheduleId = typeof schedule.id === 'string' && schedule.id.trim() ? schedule.id : null;
  return findCredentialValues(schedule.properties, 'properties')
    .map(({ path: propertyPath, reason }) => ({ file, scheduleId, path: propertyPath, reason }));
}

/** Whether a file name is one the file schedule store loads. */
export const isScheduleFileName = (name: string): boolean =>
  name.endsWith('-schedule.yaml') || name.endsWith('-schedule.yml');

/** The folder the file schedule store reads, for a data root. */
export const scheduleDirectoryFor = (dataRoot: string): string => path.join(dataRoot, 'workflows', 'schedules');

/**
 * Scans every schedule file in `directory`. Reads only; a file that cannot be
 * read or parsed is listed in `problems` and the scan goes on.
 */
export function scanScheduleDirectory(directory: string): IScheduleCredentialScan {
  const result: IScheduleCredentialScan = { directory, filesScanned: 0, findings: [], problems: [] };
  const names = fs.readdirSync(directory).filter(isScheduleFileName).sort();
  for (const name of names) {
    const file = path.join(directory, name);
    let document: unknown;
    try {
      document = yaml.load(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      // js-yaml messages can quote the offending line, so only the kind of failure is kept.
      const reason = (error as { name?: string })?.name === 'YAMLException' ? 'not valid YAML' : 'could not be read';
      result.problems.push({ file, error: reason });
      continue;
    }
    result.filesScanned += 1;
    result.findings.push(...scanScheduleDocument(file, document));
  }
  return result;
}

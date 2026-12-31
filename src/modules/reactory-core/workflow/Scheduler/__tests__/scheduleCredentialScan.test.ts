/**
 * WP-62: the scan for schedule properties that look like credentials. It
 * reports where, never what. Every value below is made up.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  findCredentialValues,
  isCredentialName,
  isScheduleFileName,
  scanScheduleDirectory,
  scanScheduleDocument,
  scheduleDirectoryFor,
} from '../scheduleCredentialScan';

// Made-up values are assembled at run time so that secret scanners do not
// read the fixtures as credentials.
const MADE_UP = ['not', 'real'].join('-');
const base64url = (text: string) => Buffer.from(text).toString('base64url');
const MADE_UP_JWT = [base64url('{"alg":"HS256"}'), base64url('{"sub":"fake-user"}'), base64url('fake-signature-value')].join('.');

describe('property names', () => {
  it.each([
    'password', 'dbPassword', 'db_password', 'PASS', 'passwd', 'secret', 'clientSecret', 'client-secret',
    'token', 'accessToken', 'refresh_token', 'apiKey', 'api_key', 'APIKEY', 'privateKey', 'accessKey',
    'authorization', 'Authorization', 'auth', 'bearer', 'cookie', 'sessionCookie', 'signature', 'pin', 'credentials',
  ])('%s looks like a credential', (name) => {
    expect(isCredentialName(name)).toBe(true);
  });

  it.each(['key', 'tokenUrl', 'passwordPolicy', 'secretName', 'audience', 'keyboard', 'authorName', 'pinned', 'name', 'id'])(
    '%s does not',
    (name) => {
      expect(isCredentialName(name)).toBe(false);
    },
  );
});

describe('values', () => {
  const at = 'properties.x';
  it.each([
    ['jwt', MADE_UP_JWT],
    ['private-key', '-----BEGIN RSA PRIVATE KEY-----\nnot a key\n-----END RSA PRIVATE KEY-----'],
    ['bearer', 'Bearer abcdefghijklmnopqrstuvwxyz'],
    ['basic', 'Basic dXNlcjpwYXNzd29yZA=='],
    ['url-credentials', 'postgres://reporter:not-real@db.example.test:5432/reports'],
    ['token-prefix', `ghp_${'a'.repeat(36)}`],
    ['access-key-id', 'AKIAABCDEFGHIJKLMNOP'],
  ])('reports a value shaped like %s, whatever the name', (reason, value) => {
    expect(findCredentialValues({ x: value }, 'properties')).toEqual([{ path: at, reason }]);
  });

  it('reports values under a credential name, by path, through objects and lists', () => {
    expect(findCredentialValues({ auth: { user: 'svc', pass: MADE_UP }, list: [{ token: 12345678 }] }, 'properties')).toEqual([
      { path: 'properties.auth.user', reason: 'name' },
      { path: 'properties.auth.pass', reason: 'name' },
      { path: 'properties.list[0].token', reason: 'name' },
    ]);
  });

  it('skips secret markers, template references, empty values and booleans', () => {
    expect(findCredentialValues({
      password: { $secret: 'DB_PASSWORD' },
      token: '${secrets.API_TOKEN}',
      apiKey: '',
      secret: true,
      clientSecret: null,
      audience: 'operations',
    }, 'properties')).toEqual([]);
  });

  it('quotes property names that are not identifiers', () => {
    expect(findCredentialValues({ 'x-api-key': MADE_UP }, 'properties')).toEqual([{ path: 'properties["x-api-key"]', reason: 'name' }]);
  });
});

describe('schedule files', () => {
  it('scans only properties, and names the file and schedule', () => {
    expect(scanScheduleDocument('a-schedule.yaml', {
      id: 'nightly', runAs: { email: 'someone@example.test' }, properties: { password: MADE_UP }, retry: { token: 'x' },
    })).toEqual([{ file: 'a-schedule.yaml', scheduleId: 'nightly', path: 'properties.password', reason: 'name' }]);
    expect(scanScheduleDocument('b-schedule.yaml', { properties: { token: MADE_UP } })[0].scheduleId).toBeNull();
    expect(scanScheduleDocument('c-schedule.yaml', null)).toEqual([]);
  });

  it('reads the folder the file schedule store reads, the same files, and never returns a value', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-scan-'));
    try {
      const value = `not-real-${Date.now()}`;
      fs.writeFileSync(path.join(folder, 'report-schedule.yaml'), `id: report\nproperties:\n  apiKey: ${value}\n  audience: ops\n`);
      fs.writeFileSync(path.join(folder, 'broken-schedule.yml'), `id: [${value}\n`);
      fs.writeFileSync(path.join(folder, 'notes.yaml'), `properties:\n  password: ${value}\n`);
      const before = fs.readdirSync(folder).map((name) => fs.readFileSync(path.join(folder, name), 'utf8'));

      const result = scanScheduleDirectory(folder);
      expect(result.filesScanned).toBe(1);
      expect(result.findings).toEqual([
        { file: path.join(folder, 'report-schedule.yaml'), scheduleId: 'report', path: 'properties.apiKey', reason: 'name' },
      ]);
      expect(result.problems).toEqual([{ file: path.join(folder, 'broken-schedule.yml'), error: 'not valid YAML' }]);
      expect(JSON.stringify(result)).not.toContain(value);
      // Nothing was written.
      expect(fs.readdirSync(folder).map((name) => fs.readFileSync(path.join(folder, name), 'utf8'))).toEqual(before);
    } finally {
      (fs as any).rmSync(folder, { recursive: true, force: true });
    }
  });

  it('uses the store\'s file names and folder', () => {
    expect(isScheduleFileName('a-schedule.yaml')).toBe(true);
    expect(isScheduleFileName('a-schedule.yml')).toBe(true);
    expect(isScheduleFileName('a.yaml')).toBe(false);
    expect(scheduleDirectoryFor('/data')).toBe(path.join('/data', 'workflows', 'schedules'));
  });
});

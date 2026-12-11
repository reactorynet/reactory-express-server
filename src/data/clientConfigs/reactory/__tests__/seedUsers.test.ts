/**
 * The reactory client's seed accounts are created on every server that loads this
 * config, production images included, so users.yaml must not hold a password: a
 * service account takes its password from an environment variable with no
 * fallback (${NAME:}). When the variable is not set the password is empty and
 * UserService.createUser gives the account a random one. The application
 * account's password comes from REACTORY_APPLICATION_PASSWORD in users.ts, which
 * index.ts requires at startup.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import { loadSeedUsers } from '../authentication/users';

const USERS_YAML = path.resolve(__dirname, '../authentication/users.yaml');
// A whole-string variable reference with an empty fallback, or none.
const PASSWORD_FROM_VARIABLE = /^\$\{[A-Z0-9_]+:?\}$/;

describe('reactory seed users (authentication/users.yaml)', () => {
  const raw = yaml.load(fs.readFileSync(USERS_YAML, 'utf8')) as Array<Record<string, unknown>>;

  it('is a list of accounts with the fields loadUsers needs', () => {
    expect(Array.isArray(raw)).toBe(true);
    for (const user of raw) {
      expect(typeof user.email).toBe('string');
      expect(typeof user.firstName).toBe('string');
      expect(typeof user.lastName).toBe('string');
    }
  });

  it('takes every password from a variable with no fallback', () => {
    const written = raw.filter(
      (user) => 'password' in user && !PASSWORD_FROM_VARIABLE.test(String(user.password)),
    );
    expect(written.map((user) => user.email)).toEqual([]);
  });

  it('seeds the knowledge base system user from KB_SYSTEM_USER, defaulting to kb@reactory.net', () => {
    expect(loadSeedUsers(USERS_YAML, {}).map((user) => user.email)).toContain('kb@reactory.net');
    const kb = loadSeedUsers(USERS_YAML, {
      KB_SYSTEM_USER: 'kb@example.test',
      KB_SYSTEM_USER_PASSWORD: 'from-the-environment',
    }).find((user) => user.username === 'KnowledgeBase');
    expect(kb?.email).toBe('kb@example.test');
    expect(kb?.password).toBe('from-the-environment');
  });

  it('leaves a service account password empty when its variable is not set', () => {
    for (const user of loadSeedUsers(USERS_YAML, {})) {
      expect(user.password ?? '').toBe('');
    }
  });
});

describe('loadSeedUsers', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-users-'));
  });
  afterEach(() => {
    // The installed Node types predate fs.rmSync: remove the one file, then the folder.
    const file = path.join(dir, 'users.yaml');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  });

  it('replaces ${NAME} and ${NAME:fallback} in every field', () => {
    const file = path.join(dir, 'users.yaml');
    fs.writeFileSync(
      file,
      [
        '- email: ${SEED_EMAIL:fallback@example.test}',
        '  firstName: ${SEED_FIRST}',
        '  lastName: Account',
        '  password: ${SEED_PASSWORD:}',
        '  roles:',
        '    - ${SEED_ROLE:USER}',
      ].join('\n'),
    );
    expect(loadSeedUsers(file, { SEED_FIRST: 'Service', SEED_ROLE: 'ADMIN' })).toEqual([
      { email: 'fallback@example.test', firstName: 'Service', lastName: 'Account', password: '', roles: ['ADMIN'] },
    ]);
    expect(loadSeedUsers(file, { SEED_EMAIL: 'set@example.test', SEED_PASSWORD: 'secret' })[0]).toMatchObject({
      email: 'set@example.test',
      firstName: '',
      password: 'secret',
      roles: ['USER'],
    });
  });

  it('returns no accounts for a missing file', () => {
    expect(loadSeedUsers(path.join(dir, 'missing.yaml'), {})).toEqual([]);
  });
});

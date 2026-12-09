/**
 * The reactory client's seed accounts are created on every server that loads this
 * config, production images included. users.yaml is read as plain YAML (no ${VAR}
 * substitution), so a password written there is a known password on every server.
 * Accounts are seeded without one and get a random password from
 * UserService.createUser; the application account's password comes from
 * REACTORY_APPLICATION_PASSWORD in users.ts, which index.ts requires at startup.
 */
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

const USERS_YAML = path.resolve(__dirname, '../authentication/users.yaml');

describe('reactory seed users (authentication/users.yaml)', () => {
  const users = yaml.load(fs.readFileSync(USERS_YAML, 'utf8')) as Array<Record<string, unknown>>;

  it('is a list of accounts with the fields loadUsers needs', () => {
    expect(Array.isArray(users)).toBe(true);
    for (const user of users) {
      expect(typeof user.email).toBe('string');
      expect(typeof user.firstName).toBe('string');
      expect(typeof user.lastName).toBe('string');
    }
  });

  it('holds no passwords', () => {
    expect(users.filter((user) => 'password' in user).map((user) => user.email)).toEqual([]);
  });

  it('keeps the knowledge base system user, which the KB workflows act as by default', () => {
    expect(users.map((user) => user.email)).toContain('kb@reactory.net');
  });
});

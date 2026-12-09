import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadClientConfigFromYaml, loadEnabledClientConfigsFromYaml } from '../configLoader';

describe('Client Config YAML Loader', () => {
  const originalEnv = { ...process.env };
  let tempRoot: string;

  const writeFile = (relativePath: string, content: string) => {
    const filePath = path.resolve(tempRoot, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
  };

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'reactory-client-configs-'));
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('loads base config.yaml and interpolates environment variables', () => {
    process.env.APP_NAME = 'Test App';
    process.env.APP_USER = 'test-user';

    writeFile(
      'foo/config.yaml',
      [
        'key: foo',
        'name: ${APP_NAME:Default App}',
        'username: ${APP_USER}',
        'email: test@example.com',
        'salt: generate',
        'password: ${APP_PASSWORD:secret}',
        'avatar: https://cdn.example.com/avatar.png',
        'siteUrl: http://localhost:3000',
        'emailSendVia: sendgrid',
        'emailApiKey: ${EMAIL_API_KEY:SG.disabled}',
        'resetEmailRoute: /forgot-password',
        'applicationRoles: ["USER", "ANON"]',
        'menus: []',
        'routes: []',
      ].join('\n'),
    );

    const result = loadClientConfigFromYaml('foo', { clientConfigsDir: tempRoot });
    expect(result).not.toBeNull();
    expect(result?.config.name).toBe('Test App');
    expect(result?.config.username).toBe('test-user');
    expect(result?.config.password).toBe('secret');
    expect(result?.config.emailApiKey).toBe('SG.disabled');
  });

  it('overrides base fields with element-level YAML files', () => {
    writeFile(
      'bar/config.yaml',
      [
        'key: bar',
        'name: Bar App',
        'username: bar',
        'email: bar@example.com',
        'salt: generate',
        'password: bar-password',
        'avatar: https://cdn.example.com/bar.png',
        'siteUrl: http://localhost:3001',
        'emailSendVia: sendgrid',
        'emailApiKey: SG.bar',
        'resetEmailRoute: /forgot-password',
        'applicationRoles: ["USER", "ANON"]',
        'menus: []',
        'routes: []',
      ].join('\n'),
    );

    writeFile(
      'bar/menus.yaml',
      [
        '- name: Main',
        '  key: left-nav',
        '  target: left-nav',
        '  roles: ["USER"]',
        '  entries:',
        '    - title: Dashboard',
        '      link: /',
        '      roles: ["USER"]',
      ].join('\n'),
    );

    const result = loadClientConfigFromYaml('bar', { clientConfigsDir: tempRoot });
    expect(result).not.toBeNull();
    expect(Array.isArray(result?.config.menus)).toBe(true);
    expect((result?.config.menus as unknown[]).length).toBe(1);
  });

  it('loads enabled client list and skips missing configs', () => {
    writeFile(
      'enabled-clients.reactory.json',
      JSON.stringify(['alpha', 'missing-client'], null, 2),
    );

    writeFile(
      'alpha/config.yaml',
      [
        'key: alpha',
        'name: Alpha',
        'username: alpha',
        'email: alpha@example.com',
        'salt: generate',
        'password: alpha-password',
        'avatar: https://cdn.example.com/alpha.png',
        'siteUrl: http://localhost:3002',
        'emailSendVia: sendgrid',
        'emailApiKey: SG.alpha',
        'resetEmailRoute: /forgot-password',
        'applicationRoles: ["USER", "ANON"]',
        'menus: []',
        'routes: []',
      ].join('\n'),
    );

    const results = loadEnabledClientConfigsFromYaml({ clientConfigsDir: tempRoot });
    expect(results.length).toBe(1);
    expect(results[0].config.key).toBe('alpha');
  });

  it('interpolates nested values in arrays and objects', () => {
    process.env.NESTED_VALUE = 'nested';

    writeFile(
      'nested/config.yaml',
      [
        'key: nested',
        'name: Nested',
        'username: nested',
        'email: nested@example.com',
        'salt: generate',
        'password: nested-password',
        'avatar: https://cdn.example.com/nested.png',
        'siteUrl: http://localhost:3003',
        'emailSendVia: sendgrid',
        'emailApiKey: SG.nested',
        'resetEmailRoute: /forgot-password',
        'applicationRoles: ["USER", "ANON"]',
        'menus:',
        '  - name: Main',
        '    key: left-nav',
        '    target: left-nav',
        '    roles: ["USER"]',
        '    entries:',
        '      - title: ${NESTED_VALUE}',
        '        link: /',
        '        roles: ["USER"]',
        'routes: []',
      ].join('\n'),
    );

    const result = loadClientConfigFromYaml('nested', { clientConfigsDir: tempRoot });
    const menus = result?.config.menus as Array<{ entries: Array<{ title: string }> }>;
    expect(menus[0].entries[0].title).toBe('nested');
  });

  // What ReactoryClient.onStartup seeds: every client in the enabled list that has a
  // YAML config, with its authentication/users.yaml substituted, ready for loadUsers.
  const writeYamlClient = (key: string) => {
    writeFile(`${key}/config.yaml`, [`key: ${key}`, `name: ${key}`].join('\n'));
    writeFile(
      `${key}/authentication/users.yaml`,
      [
        `- email: \${SERVICE_EMAIL:service@${key}.test}`,
        '  firstName: Service',
        '  lastName: Account',
        '  password: ${SERVICE_PASSWORD:}',
        '  roles:',
        '    - SYSTEM',
      ].join('\n'),
    );
  };

  it('returns the users of every enabled YAML client, with variables substituted', () => {
    writeFile('enabled-clients.reactory.json', JSON.stringify(['reactory', 'app-a']));
    writeFile('reactory/index.ts', 'export default {};'); // a code config: not the YAML loader's
    writeYamlClient('app-a');

    const unset = loadEnabledClientConfigsFromYaml({ clientConfigsDir: tempRoot, env: {} });
    expect(unset.map((result) => result.config.key)).toEqual(['app-a']);
    expect(unset[0].config.users).toEqual([
      { email: 'service@app-a.test', firstName: 'Service', lastName: 'Account', password: '', roles: ['SYSTEM'] },
    ]);

    const set = loadEnabledClientConfigsFromYaml({
      clientConfigsDir: tempRoot,
      env: { SERVICE_EMAIL: 'svc@example.test', SERVICE_PASSWORD: 'from-ssm' },
    });
    expect(set[0].config.users).toMatchObject([{ email: 'svc@example.test', password: 'from-ssm' }]);
  });

  it('reads the enabled list that CLIENTS_ENABLED names, as the code configs do', () => {
    writeFile('enabled-clients.reactory.json', JSON.stringify(['app-a']));
    writeFile('enabled-clients.other.json', JSON.stringify(['app-b']));
    writeYamlClient('app-a');
    writeYamlClient('app-b');
    const keys = (env: NodeJS.ProcessEnv) =>
      loadEnabledClientConfigsFromYaml({ clientConfigsDir: tempRoot, env }).map((result) => result.config.key);

    expect(keys({ CLIENTS_ENABLED: 'enabled-clients.other' })).toEqual(['app-b']);
    expect(keys({ CLIENTS_ENABLED: 'enabled-clients.other.json' })).toEqual(['app-b']);
    expect(keys({ CLIENTS_ENABLED: 'enabled-clients.missing' })).toEqual(['app-a']);
    expect(keys({})).toEqual(['app-a']);
  });
});

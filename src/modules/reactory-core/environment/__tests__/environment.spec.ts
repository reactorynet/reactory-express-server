import Reactory from '@reactorynet/reactory-core';
import {
  buildEnvironmentDefinitions,
  describeEnvironmentVariable,
  searchEnvironmentDefinitions,
} from '../index';

const moduleDef = (id: string, env: unknown): Reactory.Server.IReactoryModule =>
  ({ id, nameSpace: 'test', name: id, version: '1.0.0', priority: 0, env } as unknown as Reactory.Server.IReactoryModule);

const definitionOf = (declaration: Record<string, unknown>) =>
  buildEnvironmentDefinitions([moduleDef('one', [declaration])])[0];

describe('buildEnvironmentDefinitions', () => {
  it('merges a key that several modules use, in load order', () => {
    const definitions = buildEnvironmentDefinitions([
      moduleDef('one', [{ key: 'SHARED', description: 'First' }, { key: 'B_ONLY' }]),
      moduleDef('two', [
        { key: 'SHARED', description: 'Second', defaultValue: 'x', componentFqn: 'core.Editor@1.0.0' },
        { key: 'A_ONLY' },
      ]),
    ]);

    expect(definitions.map(({ key }) => key)).toEqual(['A_ONLY', 'B_ONLY', 'SHARED']);
    expect(definitions[2]).toEqual({
      key: 'SHARED',
      description: 'First',
      defaultValue: 'x',
      componentFqn: 'core.Editor@1.0.0',
      secret: false,
      modules: ['one', 'two'],
    });
  });

  it('keeps a secret secret when another module declares it as plain', () => {
    const [definition] = buildEnvironmentDefinitions([
      moduleDef('one', [{ key: 'SHARED', secret: false }]),
      moduleDef('two', [{ key: 'SHARED', secret: true }]),
    ]);
    expect(definition.secret).toBe(true);
  });

  it.each(['DB_PASSWORD', 'SMTP_PASS', 'API_TOKEN', 'SERVICE_API_KEY', 'CLIENT_SECRET'])(
    'treats %s as a secret when the module does not say',
    (key) => {
      expect(definitionOf({ key }).secret).toBe(true);
      expect(definitionOf({ key, secret: false }).secret).toBe(false);
    },
  );

  it('ignores modules without declarations and blank keys', () => {
    expect(buildEnvironmentDefinitions(null)).toEqual([]);
    expect(buildEnvironmentDefinitions([moduleDef('one', undefined), moduleDef('two', [null, { key: ' ' }])])).toEqual([]);
  });
});

describe('describeEnvironmentVariable', () => {
  it('returns the value of a plain variable', () => {
    const definition = definitionOf({ key: 'PLAIN', defaultValue: 'd' });
    expect(describeEnvironmentVariable(definition, { PLAIN: 'v' })).toMatchObject({ value: 'v', defaultValue: 'd', isSet: true, secret: false });
    expect(describeEnvironmentVariable(definition, {})).toMatchObject({ value: null, isSet: false });
    expect(describeEnvironmentVariable(definition, { PLAIN: '' })).toMatchObject({ value: '', isSet: false });
  });

  it('never returns the value or default of a secret', () => {
    const described = describeEnvironmentVariable(
      definitionOf({ key: 'HIDDEN', secret: true, defaultValue: 'default-value' }),
      { HIDDEN: 'actual-value' },
    );
    expect(described).toMatchObject({ value: null, defaultValue: null, isSet: true, secret: true });
    expect(JSON.stringify(described)).not.toMatch(/default-value|actual-value/);
  });

  it('hides a plain variable whose value contains a password', () => {
    const definition = definitionOf({ key: 'DATABASE', secret: false });
    expect(describeEnvironmentVariable(definition, { DATABASE: 'mongodb://user:pass@host/db' })).toMatchObject({ value: null, secret: true });
    expect(describeEnvironmentVariable(definition, { DATABASE: 'mongodb://:pass@host/db' })).toMatchObject({ value: null, secret: true });
    expect(describeEnvironmentVariable(definition, { DATABASE: 'http://host:4000/a@b' })).toMatchObject({ value: 'http://host:4000/a@b', secret: false });
  });
});

describe('searchEnvironmentDefinitions', () => {
  const definitions = buildEnvironmentDefinitions([
    moduleDef('mail', [{ key: 'SMTP_HOST', description: 'Mail server' }]),
    moduleDef('chat', [{ key: 'CHAT_URL', description: 'Chat address' }]),
  ]);

  it('matches keys, descriptions and modules in any case', () => {
    expect(searchEnvironmentDefinitions(definitions, 'smtp')).toHaveLength(1);
    expect(searchEnvironmentDefinitions(definitions, 'CHAT ADDRESS')).toHaveLength(1);
    expect(searchEnvironmentDefinitions(definitions, 'mail')).toHaveLength(1);
    expect(searchEnvironmentDefinitions(definitions, ' ')).toHaveLength(2);
    expect(searchEnvironmentDefinitions(definitions, 'nothing')).toHaveLength(0);
  });
});

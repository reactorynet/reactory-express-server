import fs from 'fs';
import path from 'path';
import { parse, print, Kind, FieldDefinitionNode, TypeNode, UnionTypeDefinitionNode } from 'graphql';

/**
 * WP-05 - the schema contract of the user secret wallet.
 *
 * Parsing the SDL is enough to prove it: the wallet type has no field for the
 * value or its ciphertext, no query or mutation takes a user id, and every
 * entry point requires a signed-in user (USER or ADMIN).
 *
 * DECISION B (2026-12-31): the secret is the `ciphertext` on a
 * `ReactorUserSecret` document, not an entry in `User.authentications[]`.
 */
const typesDir = path.resolve(__dirname, '..');
const sdl = fs.readFileSync(path.join(typesDir, 'System/UserSecret.graphql'), 'utf-8');
const definitions = parse(sdl).definitions;

const fieldsOf = (typeName: string): Record<string, FieldDefinitionNode> => {
  const fields: Record<string, FieldDefinitionNode> = {};
  definitions.forEach((definition: any) => {
    if (
      (definition.kind === Kind.OBJECT_TYPE_DEFINITION ||
        definition.kind === Kind.OBJECT_TYPE_EXTENSION) &&
      definition.name.value === typeName
    ) {
      (definition.fields || []).forEach((field: any) => {
        fields[field.name.value] = field;
      });
    }
  });
  return fields;
};

const declaredType = (field: FieldDefinitionNode): string => print(field.type as TypeNode);

const directiveRoles = (field: FieldDefinitionNode, directiveName: string): string[] | null => {
  const directive = (field.directives || []).find((item) => item.name.value === directiveName);
  if (!directive) return null;

  const argument = (directive.arguments || []).find((item) => item.name.value === 'roles');
  if (!argument || argument.value.kind !== Kind.LIST) return null;

  return (argument.value as any).values.map((value: any) => value.value);
};

describe('ReactoryUserSecret type', () => {
  it('declares metadata only - no value and no ciphertext', () => {
    const fields = Object.keys(fieldsOf('ReactoryUserSecret'));

    expect(fields).toEqual(expect.arrayContaining([
      'key', 'label', 'kind', 'host', 'createdAt', 'rotatedAt', 'lastUsedAt', 'revoked',
    ]));
    expect(fields).not.toContain('secret');
    expect(fields).not.toContain('value');
    expect(fields).not.toContain('ciphertext');
    expect(fields).not.toContain('plaintext');
  });

  it('declares the key, label and kind as non-null strings', () => {
    const fields = fieldsOf('ReactoryUserSecret');

    expect(declaredType(fields.key)).toBe('String!');
    expect(declaredType(fields.label)).toBe('String!');
    expect(declaredType(fields.kind)).toBe('ReactorySecretKind!');
    expect(declaredType(fields.revoked)).toBe('Boolean!');
    expect(declaredType(fields.host)).toBe('String');
  });

  it('prints the type without a secret field', () => {
    const userSecretType = definitions.find(
      (definition: any) =>
        definition.kind === Kind.OBJECT_TYPE_DEFINITION && definition.name.value === 'ReactoryUserSecret',
    );

    const printed = print(userSecretType as any);
    expect(printed).not.toMatch(/^\s+(secret|ciphertext|value)\s*:/m);
  });
});

describe('ReactorySecretKind', () => {
  it('has the five kinds the wallet stores', () => {
    const enumType: any = definitions.find(
      (definition: any) =>
        definition.kind === Kind.ENUM_TYPE_DEFINITION && definition.name.value === 'ReactorySecretKind',
    );

    expect(enumType.values.map((value: any) => value.name.value)).toEqual([
      'PAT', 'GIT_HOST_TOKEN', 'API_KEY', 'WEBHOOK_CUSTOM', 'OTHER',
    ]);
  });
});

describe('ReactoryUserSecretResult', () => {
  it('is the secret or a coded error', () => {
    const union: any = definitions.find(
      (definition): definition is UnionTypeDefinitionNode =>
        definition.kind === Kind.UNION_TYPE_DEFINITION &&
        definition.name.value === 'ReactoryUserSecretResult',
    );

    expect(union.types.map((type: any) => type.name.value)).toEqual([
      'ReactoryUserSecret', 'ReactoryUserSecretError',
    ]);
  });

  it('gives the error member a code and a message, and nothing else', () => {
    const fields = Object.keys(fieldsOf('ReactoryUserSecretError'));

    expect(fields.sort()).toEqual(['code', 'message']);
  });
});

describe('the wallet entry points', () => {
  const query = fieldsOf('Query');
  const mutation = fieldsOf('Mutation');

  it('lists the caller\'s own secrets as a non-null list', () => {
    expect(declaredType(query.ReactoryUserSecrets)).toBe('[ReactoryUserSecret!]!');
    expect(directiveRoles(query.ReactoryUserSecrets, 'auth')).toEqual(['USER', 'ADMIN']);
  });

  it('declares the three mutations the ticket asks for', () => {
    expect(declaredType(mutation.ReactorySaveUserSecret)).toBe('ReactoryUserSecretResult');
    expect(declaredType(mutation.ReactoryRotateUserSecret)).toBe('ReactoryUserSecretResult');
    expect(declaredType(mutation.ReactoryRevokeUserSecret)).toBe('ReactoryUserSecretResult');
  });

  it('requires USER or ADMIN on every mutation', () => {
    Object.values(mutation).forEach((field) => {
      expect(directiveRoles(field, 'auth')).toEqual(['USER', 'ADMIN']);
    });
  });

  it('takes no user id on any argument - a secret is always the caller\'s own', () => {
    [...Object.values(query), ...Object.values(mutation)].forEach((field) => {
      const argumentNames = (field.arguments || []).map((argument) => argument.name.value);
      expect(argumentNames).not.toContain('userId');
      expect(argumentNames).not.toContain('user');
      expect(argumentNames).not.toContain('owner');
    });
  });

  it('exposes no query or mutation that returns a secret value', () => {
    const names = [...Object.keys(query), ...Object.keys(mutation)];

    expect(names).not.toEqual(expect.arrayContaining(['ReactoryUserSecretValue']));
    expect(names.some((name) => /secret(value|resolve)/i.test(name))).toBe(false);
  });
});

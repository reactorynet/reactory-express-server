import fs from 'fs';
import path from 'path';
import { buildSchema, parse, print, Kind, FieldDefinitionNode, TypeNode } from 'graphql';

/**
 * Schema-level assertions for the module catalogue (ReactoryModules). Parsing
 * the SDL is enough to prove the contract without building the whole schema.
 */
const sdl = fs.readFileSync(path.resolve(__dirname, '..', 'System/ReactoryModule.graphql'), 'utf-8');
const definitions = parse(sdl).definitions;

const fieldsOf = (typeName: string): Record<string, string> => {
  const fields: Record<string, string> = {};
  definitions.forEach((definition: any) => {
    if (
      (definition.kind === Kind.OBJECT_TYPE_DEFINITION || definition.kind === Kind.OBJECT_TYPE_EXTENSION) &&
      definition.name.value === typeName
    ) {
      (definition.fields || []).forEach((field: FieldDefinitionNode) => {
        fields[field.name.value] = print(field.type as TypeNode);
      });
    }
  });
  return fields;
};

describe('ReactoryModules GraphQL surface', () => {
  it('builds on its own', () => {
    expect(() => buildSchema(`type Query { _: Boolean }\n${sdl}`)).not.toThrow();
  });

  it('returns a non-null list of modules', () => {
    expect(fieldsOf('Query')).toEqual({ ReactoryModules: '[ReactoryModule!]!' });
  });

  it('lists what each module supplies as non-null lists', () => {
    const fields = fieldsOf('ReactoryModule');
    for (const list of ['workflows', 'personas', 'macros', 'tools', 'services', 'forms']) {
      expect(fields[list]).toBe('[ReactoryModuleItem!]!');
    }
    expect(fields).toMatchObject({
      id: 'String!',
      nameSpace: 'String!',
      name: 'String!',
      version: 'String!',
      description: 'String',
      priority: 'Int!',
      dependencies: '[String!]!',
      roles: '[String!]!',
    });
    expect(fieldsOf('ReactoryModuleItem')).toEqual({ id: 'String!', name: 'String!', description: 'String' });
  });
});

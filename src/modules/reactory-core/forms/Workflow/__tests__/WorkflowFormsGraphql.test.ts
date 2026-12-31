/**
 * Every GraphQL document the workflow forms and their widgets send must exist
 * in the server's schema: each operation, argument and selected field.
 *
 * The schema is built from the core SDL files the way the server assembles it.
 * The documents are the forms' own graphql definitions and every operation
 * written in a source file under this folder, widgets and form components
 * included (they are compiled and run in the browser, so nothing else checks
 * them before a user does).
 */
jest.mock('@reactory/server-core/logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() }));

import fs from 'fs';
import path from 'path';
import { GraphQLSchema, parse, validate } from 'graphql';
import { makeExecutableSchema } from '@graphql-tools/schema';
import CoreTypeDefinitions from '../../../graph/types/index';
import WorkflowForms from '../index';

const FORMS_DIR = path.resolve(__dirname, '..');

const buildCoreSchema = (): GraphQLSchema => makeExecutableSchema({
  typeDefs: [
    'type Query { _: Boolean } type Mutation { _: Boolean } type Subscription { _: Boolean }',
    ...(CoreTypeDefinitions as unknown[]).map((sdl) => String(sdl)),
  ],
});

interface SentDocument {
  where: string;
  text: string;
}

/** The documents in a form's graphql definition: query, queries and mutation. */
const formDocuments = (form: any): SentDocument[] => {
  const graph = form?.graphql || {};
  const entries: Array<[string, any]> = [];
  if (graph.query) entries.push(['query', graph.query]);
  for (const [key, value] of Object.entries(graph.queries || {})) entries.push([`queries.${key}`, value]);
  for (const [key, value] of Object.entries(graph.mutation || {})) entries.push([`mutation.${key}`, value]);
  return entries
    .filter(([, definition]) => typeof definition?.text === 'string')
    .map(([key, definition]) => ({ where: `${form.id} graphql.${key}`, text: definition.text }));
};

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

/** Template literals that start with an operation keyword. */
const OPERATION_LITERAL = /`(\s*(?:query|mutation|subscription|fragment)\s+[A-Za-z_][\w]*\s*[({][^`]*)`/g;

const literalDocuments = (file: string): SentDocument[] => {
  const source = fs.readFileSync(file, 'utf8');
  return Array.from(source.matchAll(OPERATION_LITERAL)).map((match) => ({
    where: `${path.relative(FORMS_DIR, file)}:${source.slice(0, match.index).split('\n').length}`,
    text: match[1],
  }));
};

const fromForms = (WorkflowForms as any[]).flatMap(formDocuments);
const fromSources = sourceFiles(FORMS_DIR).flatMap(literalDocuments);
const documents = [...fromForms, ...fromSources];

describe('workflow forms send only what the server schema has', () => {
  const schema = buildCoreSchema();

  it('finds the documents the forms and widgets send', () => {
    // A guard against a check that passes because it found nothing.
    expect(fromForms.length).toBeGreaterThanOrEqual(10);
    expect(fromSources.length).toBeGreaterThanOrEqual(20);
    const texts = documents.map((doc) => doc.text);
    for (const name of ['RegisteredWorkflows', 'WorkflowSchedules', 'CreateWorkflowSchedule', 'StartWorkflow', 'WorkflowInstances']) {
      expect(texts.some((text) => new RegExp(`\\b(query|mutation) ${name}\\b`).test(text))).toBe(true);
    }
  });

  it('writes every document out in full', () => {
    // An interpolated document cannot be checked before it runs.
    const interpolated = documents.filter((doc) => doc.text.includes('${')).map((doc) => doc.where);
    expect(interpolated).toEqual([]);
  });

  it.each(documents.map((doc) => [doc.where, doc] as const))('%s is valid against the schema', (_where, doc) => {
    const errors = validate(schema, parse(doc.text)).map((error) => error.message);
    expect(errors).toEqual([]);
  });
});

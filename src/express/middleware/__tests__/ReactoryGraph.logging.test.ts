import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import logger from '@reactory/server-core/logging';
import ReactoryGraph from '../ReactoryGraph';
import ReactoryErrorHandler from '../ReactoryErrorHandler';
import { summariseGraphQLBody } from '@reactory/server-core/express/utils/graphqlBodySummary';

jest.mock('@reactory/server-core/logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

// The GraphQL stack is not under test, only the multipart request handler.
jest.mock('@apollo/server', () => ({
  ApolloServer: jest.fn().mockImplementation(() => ({ start: jest.fn().mockResolvedValue(undefined) })),
}));
jest.mock('@apollo/server/express4', () => ({ expressMiddleware: jest.fn(() => 'apollo-middleware') }));
jest.mock('@apollo/server/plugin/drainHttpServer', () => ({ ApolloServerPluginDrainHttpServer: jest.fn(() => ({})) }));
jest.mock('@graphql-tools/schema', () => ({ makeExecutableSchema: jest.fn(() => ({})) }));
jest.mock('passport', () => ({ authenticate: jest.fn(() => 'passport-middleware') }));
jest.mock('@reactory/server-core/models/graphql/types', () => ({ __esModule: true, default: [] }));
jest.mock('@reactory/server-core/models/graphql/resolvers', () => ({ __esModule: true, default: {} }));
jest.mock('@reactory/server-core/models/graphql/directives', () => ({ __esModule: true, default: [] }));
jest.mock('@reactory/server-core/models/graphql/plugins', () => ({ __esModule: true, default: [] }));
jest.mock('@reactory/server-core/graph/schemaRegistry', () => ({ setReactorySchema: jest.fn() }));
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({ __esModule: true, default: jest.fn() }));

const SECRET_VALUE = 'hunter2-super-secret-value';
const SECRET_FILE_VARIABLE = 'file-variable-secret';

const loggedCalls = () =>
  (['debug', 'info', 'warn', 'error'] as const).flatMap((level) =>
    (logger[level] as jest.Mock).mock.calls.map((args) => ({ level, args })),
  );

const loggedText = () =>
  JSON.stringify(loggedCalls().map((call) => call.args), (_key, value) =>
    value instanceof Error ? { name: value.name, message: value.message } : value,
  );

/** Boots the middleware against a fake app and returns the multipart handler it registers. */
const getMultipartHandler = async () => {
  const app: any = { use: jest.fn() };
  await (ReactoryGraph.component as any)(app, {} as any);
  const registered = app.use.mock.calls[0];
  // app.use(path, multipartHandler, ...)
  return registered[1] as (req: any, res: any, next: any) => void;
};

const BOUNDARY = 'testboundary';

const multipartBody = (parts: Record<string, string>, file?: { name: string; filename: string; content: string }) => {
  let body = '';
  Object.entries(parts).forEach(([name, value]) => {
    body += `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  });
  if (file) {
    body += `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\n`;
    body += `Content-Type: text/plain\r\n\r\n${file.content}\r\n`;
  }
  body += `--${BOUNDARY}--\r\n`;
  return body;
};

/** A request-shaped stream that busboy can be piped from. */
const makeRequest = (rawBody: string) => {
  const req: any = new PassThrough();
  req.headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
  req.end(rawBody);
  return req;
};

const run = (handler: any, req: any) =>
  new Promise<{ next: jest.Mock; res: any }>((resolve) => {
    const next: jest.Mock = jest.fn();
    const res: any = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => resolve({ next, res }));
    next.mockImplementation(() => resolve({ next, res }));
    handler(req, res, next);
  });

describe('multipart GraphQL request logging', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('never writes variable values to the logger', async () => {
    const handler = await getMultipartHandler();
    const operations = JSON.stringify({
      query: 'mutation Set($input: SecretInput!) { setUserSecret(input: $input) { name } }',
      variables: { input: { name: 'api-key', value: SECRET_VALUE }, file: null, token: SECRET_VALUE },
    });
    const body = multipartBody(
      { operations, map: JSON.stringify({ '0': ['variables.file'] }) },
      { name: '0', filename: 'a.txt', content: SECRET_FILE_VARIABLE },
    );

    const { next } = await run(handler, makeRequest(body));

    expect(next).toHaveBeenCalled();
    expect(loggedCalls().length).toBeGreaterThan(0);
    expect(loggedText()).not.toContain(SECRET_VALUE);
    expect(loggedText()).not.toContain(SECRET_FILE_VARIABLE);
  });

  it('still records the variable names for diagnostics', async () => {
    const handler = await getMultipartHandler();
    const operations = JSON.stringify({
      query: 'mutation { noop }',
      variables: { input: { name: 'n', value: SECRET_VALUE }, token: SECRET_VALUE },
    });

    await run(handler, makeRequest(multipartBody({ operations })));

    const parsed = loggedCalls().find((call) => call.args[0] === 'Parsed GraphQL operation:');
    expect(parsed).toBeDefined();
    expect(parsed!.args[1]).toEqual({ query: 'present', variableKeys: ['input', 'token'] });
  });

  it('does not log a malformed operations payload', async () => {
    const handler = await getMultipartHandler();
    // On some payloads JSON.parse quotes the first characters of the source in
    // its error message (`Unexpected token 'h', "hunter2-su"... is not valid JSON`).
    const operations = `${SECRET_VALUE} is not json`;

    const { res } = await run(handler, makeRequest(multipartBody({ operations })));

    expect(res.status).toHaveBeenCalledWith(400);
    expect(logger.error).toHaveBeenCalled();
    expect(loggedText()).not.toContain(SECRET_VALUE.slice(0, 8));
  });
});

describe('express error handler logging', () => {
  it('does not log GraphQL variable values from the request body', () => {
    const handler: any = ReactoryErrorHandler.component;
    const res: any = { headersSent: true };
    const req: any = {
      method: 'POST',
      url: '/graph',
      headers: {},
      params: {},
      query: {},
      body: {
        operationName: 'SetSecret',
        query: 'mutation SetSecret($input: SecretInput!) { setUserSecret(input: $input) { name } }',
        variables: { input: { name: 'api-key', value: SECRET_VALUE } },
      },
    };
    (logger.error as jest.Mock).mockClear();

    handler(new Error('boom'), req, res, jest.fn());

    const text = JSON.stringify((logger.error as jest.Mock).mock.calls);
    expect(text).not.toContain(SECRET_VALUE);
    expect(text).toContain('SetSecret');
    expect(text).toContain('input');
  });
});

describe('summariseGraphQLBody', () => {
  it('reduces an operation to its name and variable names', () => {
    expect(
      summariseGraphQLBody({ operationName: 'Op', query: 'query Op { a }', variables: { a: SECRET_VALUE, b: 1 } }),
    ).toEqual({ operationName: 'Op', hasQuery: true, variableKeys: ['a', 'b'] });
  });

  it('summarises each operation of a batched request', () => {
    const summary = summariseGraphQLBody([
      { query: 'query { a }', variables: { a: SECRET_VALUE } },
      { query: 'query { b }' },
    ]);
    expect(summary).toEqual([
      { operationName: undefined, hasQuery: true, variableKeys: ['a'] },
      { operationName: undefined, hasQuery: true, variableKeys: [] },
    ]);
    expect(JSON.stringify(summary)).not.toContain(SECRET_VALUE);
  });

  it('copes with missing and non-object bodies', () => {
    expect(summariseGraphQLBody(undefined)).toBeUndefined();
    expect(summariseGraphQLBody(null)).toBeUndefined();
    expect(summariseGraphQLBody(SECRET_VALUE)).toBeUndefined();
  });
});

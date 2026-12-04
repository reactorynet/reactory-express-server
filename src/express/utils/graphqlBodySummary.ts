/**
 * Log-safe summary of a GraphQL request body.
 *
 * GraphQL variables can carry credentials (a secret value, a password, a
 * token), so request variables and operation arguments must never reach a log
 * line. This reduces a parsed request body to its shape: the operation name
 * and the variable *names*, never the values.
 *
 * Handles batched requests (`allowBatchedHttpRequests`), where the body is an
 * array of operations.
 */
export interface GraphQLBodySummary {
  operationName?: string;
  hasQuery: boolean;
  variableKeys: string[];
}

const summariseOperation = (operation: any): GraphQLBodySummary => {
  const variables = operation && typeof operation === 'object' ? operation.variables : undefined;
  const operationName = operation && typeof operation === 'object' ? operation.operationName : undefined;
  return {
    operationName: typeof operationName === 'string' ? operationName : undefined,
    hasQuery: !!(operation && typeof operation === 'object' && operation.query),
    variableKeys: variables && typeof variables === 'object' ? Object.keys(variables) : [],
  };
};

export const summariseGraphQLBody = (body: any): GraphQLBodySummary | GraphQLBodySummary[] | undefined => {
  if (body === undefined || body === null) return undefined;
  if (Array.isArray(body)) return body.map(summariseOperation);
  if (typeof body !== 'object') return undefined;
  return summariseOperation(body);
};

export default summariseGraphQLBody;

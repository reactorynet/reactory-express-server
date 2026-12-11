/**
 * Service methods a restricted (user-authored) workflow may call through
 * `service_invoke`.
 *
 * A trusted run may call any method on any service. A restricted run may call a
 * method only when the service has opted that method in from code, one method at
 * a time, by calling `allowServiceMethodForRestrictedWorkflows`. The call should
 * sit next to the service it opens, so every opt-in shows up in review together
 * with the code it exposes.
 *
 * Before opting a method in, check that it:
 *   - acts only as the caller (the run's identity, `this.context`), never as the
 *     system user, and applies the caller's own access checks;
 *   - takes no argument that names a file, a URL, a host, a query or code;
 *   - returns nothing the caller could not read through the API anyway.
 *
 * The list is empty until a service opts in. It is held in memory and built at
 * module load; nothing a workflow does can add to it.
 */

export class ServiceMethodNotAllowedError extends Error {
  public readonly code = 'SERVICE_METHOD_NOT_ALLOWED';

  constructor(
    public readonly serviceId: string,
    public readonly method: string,
  ) {
    super(
      `Service method "${serviceId}.${method}" is not on the allowlist for restricted workflows; ` +
        'only methods a service has opted in can be called from a user-authored workflow',
    );
    this.name = 'ServiceMethodNotAllowedError';
  }
}

const allowed = new Map<string, Set<string>>();

const SERVICE_ID = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+@\d+\.\d+\.\d+$/;
const METHOD_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/** Names that reach the object's machinery rather than a service method. */
const FORBIDDEN_METHODS = new Set(['constructor', '__proto__', 'prototype', 'toString', 'valueOf']);

/**
 * Let restricted workflows call one method of one service.
 *
 * @param serviceId fully qualified service id, `namespace.Name@1.0.0`
 * @param method    the method name, exactly as defined on the service
 */
export function allowServiceMethodForRestrictedWorkflows(serviceId: string, method: string): void {
  if (typeof serviceId !== 'string' || !SERVICE_ID.test(serviceId)) {
    throw new Error(`allowServiceMethodForRestrictedWorkflows: "${String(serviceId)}" is not a fully qualified service id (namespace.Name@1.0.0)`);
  }
  if (typeof method !== 'string' || !METHOD_NAME.test(method) || FORBIDDEN_METHODS.has(method)) {
    throw new Error(`allowServiceMethodForRestrictedWorkflows: "${String(method)}" is not a method name that can be allowed`);
  }
  let methods = allowed.get(serviceId);
  if (!methods) {
    methods = new Set();
    allowed.set(serviceId, methods);
  }
  methods.add(method);
}

/** Whether a restricted workflow may call `serviceId.method`. Exact match only. */
export function isServiceMethodAllowedForRestrictedWorkflows(serviceId: string, method: string): boolean {
  if (typeof serviceId !== 'string' || typeof method !== 'string') return false;
  return allowed.get(serviceId)?.has(method) === true;
}

/** Every allowed method, as `serviceId.method`, sorted. For diagnostics. */
export function listServiceMethodsAllowedForRestrictedWorkflows(): string[] {
  const out: string[] = [];
  for (const [serviceId, methods] of allowed) {
    for (const method of methods) out.push(`${serviceId}.${method}`);
  }
  return out.sort();
}

/** Remove one entry. For tests. */
export function revokeServiceMethodForRestrictedWorkflows(serviceId: string, method: string): void {
  const methods = allowed.get(serviceId);
  if (!methods) return;
  methods.delete(method);
  if (methods.size === 0) allowed.delete(serviceId);
}

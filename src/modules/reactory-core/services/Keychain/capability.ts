/**
 * The capability that `UserKeychainService.resolve` requires.
 *
 * `resolve` returns a secret value for an owner named by the caller, so it must
 * not be reachable from anything that only knows the service's id and method
 * name. That rules out GraphQL (no field calls it) and the workflow
 * `service_invoke` step, which calls `service[method](params)` with a single
 * plain object built from YAML.
 *
 * The guard is object identity. `resolve` takes a capability as its first
 * argument and accepts only objects this module issued, which it tracks in a
 * private `WeakSet`. A copy fails, a JSON round trip fails, and so does any
 * object a template or a YAML document can produce. Holding a capability means
 * having imported `issueUserKeychainCapability` from this module, which only
 * server code can do.
 *
 * Usage, in server code that has a legitimate need (the workflow engine's
 * secret pre-resolution, WP-12):
 *
 *   import { issueUserKeychainCapability, USER_KEYCHAIN_SERVICE_ID } from '.../services/Keychain';
 *   const KEYCHAIN = issueUserKeychainCapability('core.workflow-secrets');
 *   ...
 *   const keychain = context.getService<UserKeychainService>(USER_KEYCHAIN_SERVICE_ID);
 *   const value = await keychain.resolve(KEYCHAIN, {
 *     owner: { userId, clientId },
 *     name: 'GITHUB_TOKEN',
 *     purpose: { reason: 'workflow step', workflowId, instanceId, stepId },
 *   });
 *
 * Issue the capability once, at module level, and keep it in a module-private
 * constant. Never put it on a context, in workflow data or anywhere a template
 * can read it. The holder name is recorded in every audit event.
 */

export interface UserKeychainCapability {
  /** Names the server component that holds the capability. Audited. */
  readonly holder: string;
}

const issued = new WeakSet<object>();

/** Letters, digits and `._:@/-`, 1-100 characters. */
const HOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$/;

export const issueUserKeychainCapability = (holder: string): UserKeychainCapability => {
  if (typeof holder !== 'string' || !HOLDER_PATTERN.test(holder)) {
    throw new TypeError(
      'A keychain capability holder is 1-100 letters, digits, ".", "_", ":", "@", "/" or "-".',
    );
  }
  const capability: UserKeychainCapability = Object.freeze({ holder });
  issued.add(capability);
  return capability;
};

/** True only for an object returned by `issueUserKeychainCapability`. */
export const isUserKeychainCapability = (value: unknown): value is UserKeychainCapability =>
  typeof value === 'object' && value !== null && issued.has(value);

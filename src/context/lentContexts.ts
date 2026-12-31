/**
 * Contexts the server lends to one approved workflow step (WP-37, decision D12).
 *
 * When a run of a promoted workflow, started by someone other than its owner,
 * reaches a privileged step and someone approves it, that one execution runs
 * with a Reactory context built from the approver's identity
 * (`useApproval` in `workflow/YamlFlow/execution/StepApprovalGate.ts`). The
 * server registers that context here as soon as it is built. Services that act
 * on the signed-in person's own data, and that an approval must not open, ask
 * `lentContextOf(context)` and refuse when it answers. The user keychain is one
 * (`services/Keychain/UserKeychainService.ts`).
 *
 * The record is a module-private `WeakMap`, not a property of the context:
 *
 * - nothing a step can copy carries it, and nothing a step can do to the
 *   context clears it. There is no function that removes an entry; an entry
 *   goes when the context is garbage collected.
 * - The lent context is given its own reference to its user document (a
 *   transparent proxy: reads, writes and methods go to the document) and that
 *   reference is registered with it. A context derived or copied from the lent
 *   one (a spread, `Object.create`, `new ReactoryContext(session, lent)`,
 *   `extend()`) holds the same reference, so it still answers. The document
 *   itself is not registered: any other context of the same person, even one
 *   that shares the document, is unaffected.
 *
 * Registering a context can only take rights away from whoever holds it.
 */

export interface ILentContext {
  /** The approver whose identity the context carries. */
  readonly approverId: string;
  /** The approver's client (the run's client), by id, when known. */
  readonly clientId: string | null;
  /** The run's client key. */
  readonly clientKey: string;
  /** The approval request the execution runs under. */
  readonly requestId: string;
  /** The run: engine instance id. */
  readonly instanceId: string;
  /** The execution: engine execution pointer id. */
  readonly executionId: string;
  /** The step, by id and type. */
  readonly stepId: string;
  readonly stepType: string;
}

const lent = new WeakMap<object, ILentContext>();

const isObject = (value: unknown): value is object =>
  value !== null && (typeof value === 'object' || typeof value === 'function');

/**
 * Register `context` as lent to one approved execution, and replace its `user`
 * with a reference of its own to the same document (registered too). Called by
 * the server at the one place it builds such a context. Lending it again keeps
 * the first record.
 */
export function lendContext(context: object, record: ILentContext): void {
  if (!isObject(context)) throw new TypeError('Only a context object can be lent.');
  if (lent.has(context)) return;
  const frozen = Object.freeze({ ...record });
  lent.set(context, frozen);
  const holder = context as { user?: unknown };
  const user = holder.user;
  if (isObject(user)) {
    const own = new Proxy(user, {});
    lent.set(own, frozen);
    holder.user = own;
  }
}

/**
 * The record of the approved execution `context` was lent to, or null when it
 * is not a lent context and was not derived or copied from one.
 */
export function lentContextOf(context: unknown): ILentContext | null {
  if (!isObject(context)) return null;
  const own = lent.get(context);
  if (own) return own;
  let user: unknown;
  try {
    user = (context as { user?: unknown }).user;
  } catch {
    return null;
  }
  return (isObject(user) && lent.get(user)) || null;
}

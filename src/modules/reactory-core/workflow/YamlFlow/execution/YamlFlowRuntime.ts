/**
 * YamlFlow runtime provider.
 *
 * When YAML workflows execute through the workflow-es durable engine, individual
 * steps run inside the engine host — potentially on resume after a process
 * restart — so they cannot capture the original request-scoped Reactory context
 * (it is non-serializable and may no longer exist). Instead, steps rebuild a
 * Reactory context at run time from serializable identity carried in the
 * workflow data. A run with no identity uses the long-lived system context; a
 * run whose identity cannot be resolved fails (see WorkflowIdentity.ts) and is
 * never handed the system context instead.
 *
 * This module is a tiny process-level provider that the WorkflowRunner populates
 * at startup with the shared step registry and the system context. The
 * YamlStepBody adapter reads from here rather than importing the WorkflowRunner
 * (which would create an import cycle).
 */

import Reactory from '@reactorynet/reactory-core';
import { YamlStepRegistry } from '../steps/registry/YamlStepRegistry';
import {
  WorkflowIdentityError,
  hasWorkflowIdentity,
  namesWorkflowUser,
  resolveWorkflowClient,
  resolveWorkflowUser,
  userIdOf,
} from './WorkflowIdentity';

/**
 * Lazily resolve the Reactory context factory. Imported on demand (not at module
 * load) so the YAML bridge does not eagerly pull in the entire app module graph
 * — which is heavy and, in some load orders, not yet initialised.
 */
function getContextFactory(): (session: any, current?: any) => Promise<Reactory.Server.IReactoryContext> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
  const mod = require('@reactory/server-core/context/ReactoryContextProvider');
  return mod.default || mod;
}

/** Serializable identity carried in workflow data so a context can be rebuilt. */
export interface WorkflowIdentity {
  /**
   * User id — the authoritative reference. Stamped at start from the start
   * context's user, or from a resolved start-time override (a schedule's runAs).
   */
  userId?: string;
  /**
   * User email. Used to find the user only when `userId` is absent, i.e. for
   * instances persisted before `userId` was stamped.
   */
  userEmail?: string;
  /** Reactory client key (tenant). Must resolve when present. */
  partnerKey?: string;
}

interface YamlFlowRuntimeState {
  registry: YamlStepRegistry | null;
  systemContext: Reactory.Server.IReactoryContext | null;
}

const state: YamlFlowRuntimeState = {
  registry: null,
  systemContext: null,
};

/** Default lifetime of a rebuilt context in the cache: five minutes. */
export const DEFAULT_WORKFLOW_CONTEXT_TTL_MS = 5 * 60 * 1000;

/**
 * How long a rebuilt context may be reused, in ms. Read from
 * `WORKFLOW_CONTEXT_CACHE_TTL_MS` at call time; `0` disables the cache, and an
 * unset or invalid value means the default. This bounds how long a role change,
 * a membership change or a user deletion can go unnoticed by a running workflow.
 */
export function getWorkflowContextTtlMs(): number {
  const raw = process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_WORKFLOW_CONTEXT_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_WORKFLOW_CONTEXT_TTL_MS;
}

interface CachedWorkflowContext {
  context: Promise<Reactory.Server.IReactoryContext>;
  expiresAt: number;
}

/**
 * Cache of rebuilt contexts keyed by user id and client key. Building a context
 * performs user and client lookups and wires services, so one is reused per
 * principal until its time-to-live runs out. Services are process-wide
 * singletons regardless. Failures are never cached.
 */
const contextCache = new Map<string, CachedWorkflowContext>();

/**
 * Called once by the WorkflowRunner during initialization to share its registry
 * and system context with the YAML step adapter.
 */
export function configureYamlFlowRuntime(opts: {
  registry: YamlStepRegistry;
  systemContext: Reactory.Server.IReactoryContext | null;
}): void {
  state.registry = opts.registry;
  state.systemContext = opts.systemContext;
}

/**
 * Get the shared step registry. Falls back to a fresh registry with core
 * defaults only (used in standalone/test scenarios where the runner has not
 * configured the runtime).
 */
export function getYamlStepRegistry(): YamlStepRegistry {
  if (!state.registry) {
    state.registry = new YamlStepRegistry();
  }
  return state.registry;
}

/** The long-lived system context, if configured. */
export function getSystemContext(): Reactory.Server.IReactoryContext | null {
  return state.systemContext;
}

function contextCacheKey(userId: string | undefined, clientKey: string | undefined): string {
  return `${userId ?? '-'}|${clientKey ?? '-'}`;
}

function pruneExpiredContexts(now: number): void {
  for (const [key, entry] of Array.from(contextCache.entries())) {
    if (entry.expiresAt <= now) contextCache.delete(key);
  }
}

/**
 * Rebuild a Reactory context for a workflow step run.
 *
 * - No identity (nothing names a user or a client): the configured system
 *   context, as before. Platform runs started without a user rely on this.
 * - An identity: the user is loaded by id (by email for instances persisted
 *   before `userId` was stamped) and must exist and not be deleted; a client key,
 *   when present, must resolve. The context is cached per user id and client key
 *   for `getWorkflowContextTtlMs()`.
 *
 * Throws `WorkflowIdentityError` when an identity cannot be resolved. It never
 * substitutes the system context for a failed identity.
 */
export async function createWorkflowContext(
  identity?: WorkflowIdentity,
  options: {
    /**
     * Build a new context from freshly loaded documents, and keep it out of
     * the cache. For an approved step, whose approver was checked just now
     * (WP-37): a cached context could carry roles from before the check.
     */
    fresh?: boolean;
  } = {},
): Promise<Reactory.Server.IReactoryContext | undefined> {
  if (!identity || !hasWorkflowIdentity(identity)) {
    return state.systemContext ?? undefined;
  }

  const namesUser = namesWorkflowUser(identity);
  const clientKey = identity.partnerKey || undefined;

  // An identity without a user id (persisted before ids were stamped) is resolved
  // by email first, so the cache is keyed by user id for every identity.
  let preloadedUser: Reactory.Models.IUserDocument | null = null;
  let userId = identity.userId ? String(identity.userId) : undefined;
  if (namesUser && !userId) {
    preloadedUser = await resolveWorkflowUser(identity);
    userId = userIdOf(preloadedUser);
  }

  const key = contextCacheKey(userId, clientKey);
  const now = Date.now();
  const cached = options.fresh ? undefined : contextCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.context;
  }

  const build = (async (): Promise<Reactory.Server.IReactoryContext> => {
    const user = namesUser ? preloadedUser || (await resolveWorkflowUser(identity)) : null;
    const client = clientKey ? await resolveWorkflowClient(clientKey, identity) : null;

    let ctx: any;
    try {
      const contextFactory = getContextFactory();
      ctx = await contextFactory(null, {});
    } catch (error) {
      throw new WorkflowIdentityError(
        'LOOKUP_FAILED',
        `Workflow context could not be built: ${error instanceof Error ? error.message : String(error)}`,
        identity,
        error,
      );
    }

    // Equivalent to forUser()/forPartner(), using the documents already checked
    // above rather than looking them up again (forUser() is by email only).
    ctx.user = user;
    ctx.partner = client;
    return ctx as Reactory.Server.IReactoryContext;
  })();

  const ttlMs = options.fresh ? 0 : getWorkflowContextTtlMs();
  if (ttlMs > 0) {
    pruneExpiredContexts(now);
    contextCache.set(key, { context: build, expiresAt: now + ttlMs });
  }

  try {
    return await build;
  } catch (error) {
    // Never cache a failure, and never fall back to the system context.
    if (contextCache.get(key)?.context === build) {
      contextCache.delete(key);
    }
    throw error;
  }
}

/** Test/maintenance helper — clears the rehydrated-context cache. */
export function clearWorkflowContextCache(): void {
  contextCache.clear();
}

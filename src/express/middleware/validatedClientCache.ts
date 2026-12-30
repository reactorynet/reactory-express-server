/**
 * Applications whose credentials the client middleware has checked, kept in
 * this process so that a request does not load the application and check its
 * secret again.
 *
 * An entry is keyed by the application key, the credential and, for a public
 * key, the origin. It holds the application document that the middleware puts
 * on `context.partner`, so routes, menus, settings, roles and themes come from
 * it until the entry expires or is dropped.
 */

/** How long a checked application stays in memory, in milliseconds. */
export const VALIDATED_CLIENT_TTL_MS = 300000;

interface IValidatedClientEntry {
  client: Reactory.Models.IReactoryClientDocument;
  timestamp: number;
}

const validatedClients = new Map<string, IValidatedClientEntry>();

/** The application cached under this key, or undefined when there is none or it expired. */
export const getValidatedClient = (cacheKey: string): Reactory.Models.IReactoryClientDocument | undefined => {
  const entry = validatedClients.get(cacheKey);
  if (entry === undefined || entry.timestamp <= Date.now() - VALIDATED_CLIENT_TTL_MS) return undefined;
  return entry.client;
};

/** Keeps an application whose credential was just checked. */
export const setValidatedClient = (cacheKey: string, client: Reactory.Models.IReactoryClientDocument): void => {
  validatedClients.set(cacheKey, { client, timestamp: Date.now() });
};

/** Identifies an application by its document id, its key, or both. */
export interface IApplicationIdentity {
  id?: unknown;
  key?: string;
}

/**
 * Drops every entry that holds this application, whatever credential or
 * origin it was checked with. The next request for it loads the stored
 * application and checks its credential again. Entries of other applications
 * stay.
 *
 * This only reaches the process it runs in.
 *
 * @returns how many entries were dropped
 */
export const invalidateValidatedClient = (application: IApplicationIdentity): number => {
  const id = application?.id === undefined || application?.id === null ? undefined : String(application.id);
  const { key } = application || {};
  if (!id && !key) return 0;

  let dropped = 0;
  for (const [cacheKey, entry] of validatedClients) {
    const cached: any = entry.client;
    const sameId = id !== undefined && cached?._id !== undefined && cached?._id !== null && String(cached._id) === id;
    const sameKey = key !== undefined && cached?.key === key;
    if (sameId || sameKey) {
      validatedClients.delete(cacheKey);
      dropped += 1;
    }
  }
  return dropped;
};

/** Empties the cache. For tests. */
export const clearValidatedClients = (): void => {
  validatedClients.clear();
};

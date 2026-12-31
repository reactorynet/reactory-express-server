/**
 * What a run event carries for its visibility check: who started the run and
 * which client it belongs to, read from a run exactly as the workflow service
 * reads them (`runIdentityOf` and `runClientKey` in
 * `services/Workflow/runAccess.ts`), and turned back into the run the access
 * service's instance rule evaluates.
 *
 * These facts never leave the server: `visibleTo` removes them from an event
 * before it is written to a stream.
 */
import { runClientKey, runIdentityOf } from '@reactory/server-modules/reactory-core/services/Workflow/runAccess';
import type { ActivityRunCheck, ActivityRunFacts } from './index';

/**
 * The facts of a run: an engine instance or history item (`data.__identity`,
 * `tenantId`), or the data and tenant a run is started with. A run without a
 * stamped identity has no starter; a run without a client yields no `client`,
 * and its events then reach no one.
 */
export const runFactsOf = (run: unknown): ActivityRunFacts => {
  const identity = runIdentityOf(run);
  const client = runClientKey(run);
  return {
    ...(identity?.userId ? { startedBy: identity.userId } : {}),
    ...(identity?.userEmail ? { startedByEmail: identity.userEmail } : {}),
    ...(client ? { client } : {}),
  };
};

/**
 * The run an event reports, shaped as the workflow service sees a run, for
 * `runAccessResource`. Its client is the event's client.
 */
export const runOfCheck = (check: ActivityRunCheck): {
  id: string;
  data: { __identity: { userId?: string; userEmail?: string; partnerKey?: string } };
} => ({
  id: check.instanceId,
  data: {
    __identity: {
      ...(check.startedBy ? { userId: check.startedBy } : {}),
      ...(check.startedByEmail ? { userEmail: check.startedByEmail } : {}),
      ...(check.client ? { partnerKey: check.client } : {}),
    },
  },
});

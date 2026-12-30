/**
 * WP-34: in a shared run of a promoted user-owned definition, the run-time
 * step guard checks steps as restricted. End to end in
 * `WorkflowRunner/__tests__/WorkflowRunner.promotion.engine.test.ts`.
 */
import { sharedRunOfPromotedMessage, stepGuardTier } from '../../execution/PromotedSharedRunGuard';
import { RUN_AUTHORITY_KEY } from '../../execution/RunAuthority';

const OWNER = { ownerId: 'a34000000000000000000021', clientKey: 'client-a' };
const asUser = (userId: string, extra: Record<string, unknown> = {}) => ({ __identity: { userId }, ...extra });

describe('stepGuardTier', () => {
  it('keeps the trusted tier in the owner\'s own run', () => {
    expect(stepGuardTier('trusted', OWNER, asUser(OWNER.ownerId))).toEqual({ tier: 'trusted', sharedRunOfPromoted: false });
  });

  it('checks as restricted when someone else runs it, whatever the run data says', () => {
    const notShared = { [RUN_AUTHORITY_KEY]: { shared: false, owners: [] as unknown[], starterSecrets: [] as unknown[], startedByRun: false } };
    expect(stepGuardTier('trusted', OWNER, asUser('a34000000000000000000022', notShared)))
      .toEqual({ tier: 'restricted', sharedRunOfPromoted: true });
    expect(stepGuardTier('trusted', OWNER, {} as any)).toEqual({ tier: 'restricted', sharedRunOfPromoted: true });
  });

  it('checks as restricted when the owner\'s run was started by a shared run', () => {
    const startedByShared = { [RUN_AUTHORITY_KEY]: { shared: true, owners: [{ userId: 'a34000000000000000000099', clientKey: 'client-a' }], starterSecrets: [] as unknown[], startedByRun: true } };
    expect(stepGuardTier('trusted', OWNER, asUser(OWNER.ownerId, startedByShared)).tier).toBe('restricted');
  });

  it('leaves platform and restricted definitions as they are', () => {
    expect(stepGuardTier('trusted', null, asUser('a34000000000000000000022'))).toEqual({ tier: 'trusted', sharedRunOfPromoted: false });
    expect(stepGuardTier(undefined, null, asUser('a34000000000000000000022')).tier).toBeUndefined();
    expect(stepGuardTier('restricted', OWNER, asUser('a34000000000000000000022')).tier).toBe('restricted');
  });

  it('says why the step was refused', () => {
    expect(sharedRunOfPromotedMessage('custom')).toMatch(/runs only in runs of the workflow's owner/);
    expect(sharedRunOfPromotedMessage('nope', false)).toMatch(/not registered/);
  });
});

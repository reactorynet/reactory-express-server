/**
 * WP-34 and WP-37: in a shared run of a promoted user-owned definition, the
 * run-time step guard checks steps as restricted, and a registered privileged
 * step needs an approval instead of being refused. `decideStepTrust` is the
 * one decision the step body acts on. End to end in
 * `WorkflowRunner/__tests__/WorkflowRunner.promotion.engine.test.ts` and
 * `WorkflowRunner.stepApproval.engine.test.ts`.
 */
import { sharedRunOfPromotedMessage, stepGuardTier } from '../../execution/PromotedSharedRunGuard';
import { decideStepTrust } from '../../execution/StepTrustGuard';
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

describe('decideStepTrust: the one decision the step body acts on', () => {
  const registry: any = {
    getStepTrust: (type: string) => (type === 'log' ? 'safe' : 'privileged'),
    hasStep: (type: string) => type !== 'unknown_step',
  };
  const step = (type: string) => ({ id: 's1', type });
  const decide = (tier: any, owner: any, data: any, type: string) => decideStepTrust({ tier, definitionOwner: owner, data, step: step(type), registry });

  it('runs every step of a promoted definition in its owner\'s run', () => {
    expect(decide('trusted', OWNER, asUser(OWNER.ownerId), 'custom')).toEqual({ outcome: 'run' });
  });

  it('asks for an approval for a privileged step of a promoted definition in anyone else\'s run (WP-37)', () => {
    expect(decide('trusted', OWNER, asUser('a34000000000000000000022'), 'custom')).toEqual({
      outcome: 'approval', stepType: 'custom', tier: 'restricted',
    });
  });

  it('asks for an approval in the owner\'s run when a shared run started it', () => {
    const startedByShared = { [RUN_AUTHORITY_KEY]: { shared: true, owners: [{ userId: 'a34000000000000000000099', clientKey: 'client-a' }], starterSecrets: [] as unknown[], startedByRun: true } };
    expect(decide('trusted', OWNER, asUser(OWNER.ownerId, startedByShared), 'custom')).toMatchObject({ outcome: 'approval' });
  });

  it('refuses a step type that is not registered, and runs a safe step', () => {
    expect(decide('trusted', OWNER, asUser('a34000000000000000000022'), 'unknown_step')).toEqual({
      outcome: 'refuse', stepType: 'unknown_step', tier: 'restricted', sharedRunOfPromoted: true,
      reason: sharedRunOfPromotedMessage('unknown_step', false),
    });
    expect(decide('trusted', OWNER, asUser('a34000000000000000000022'), 'log')).toEqual({ outcome: 'run' });
  });

  it('keeps the restricted tier\'s answer and the platform default', () => {
    expect(decide('restricted', OWNER, asUser(OWNER.ownerId), 'custom')).toMatchObject({
      outcome: 'refuse', sharedRunOfPromoted: false, reason: expect.stringMatching(/cannot run in a restricted workflow/),
    });
    // A restricted definition in someone else's run is refused too, never asked for.
    expect(decide('restricted', OWNER, asUser('a34000000000000000000022'), 'custom')).toMatchObject({
      outcome: 'refuse', sharedRunOfPromoted: false,
    });
    expect(decide(undefined, null, asUser('a34000000000000000000022'), 'custom')).toEqual({ outcome: 'run' });
  });
});

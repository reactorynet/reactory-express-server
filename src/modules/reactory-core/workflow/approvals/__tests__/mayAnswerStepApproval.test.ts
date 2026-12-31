/**
 * WP-37: who may answer a step approval request. The one decision; each case
 * on its own.
 */
import { mayAnswerStepApproval } from '../mayAnswerStepApproval';
import type { IWorkflowPrincipal } from '../../access/types';

const OWNER = 'a37000000000000000000011';
const STARTER = 'a37000000000000000000012';
const request = { clientKey: 'client-a', ownerId: OWNER, starter: { id: STARTER, email: null as string | null, name: null as string | null } };

const principal = (userId: string | null, roles: string[], overrides: Partial<IWorkflowPrincipal> = {}): IWorkflowPrincipal => ({
  userId,
  clientId: 'ca3700000000000000000000',
  clientKey: 'client-a',
  memberships: [{ clientId: 'ca3700000000000000000000', organizationId: null, businessUnitId: null, roles }],
  businessUnits: [],
  teamIds: [],
  platformRoles: [],
  ...overrides,
});

describe('mayAnswerStepApproval', () => {
  it('allows the workflow\'s owner, acting from the run\'s client', () => {
    expect(mayAnswerStepApproval(request, principal(OWNER, ['USER']))).toEqual({ allowed: true, grant: 'owner', samePerson: false });
  });

  it('allows ADMIN and WORKFLOW_ADMIN of the run\'s client', () => {
    expect(mayAnswerStepApproval(request, principal('a1', ['USER', 'ADMIN']))).toEqual({ allowed: true, grant: 'client_admin', samePerson: false });
    expect(mayAnswerStepApproval(request, principal('a2', ['WORKFLOW_ADMIN']))).toEqual({ allowed: true, grant: 'client_admin', samePerson: false });
  });

  it('allows a starter who is a workflow administrator, and says it is the same person', () => {
    expect(mayAnswerStepApproval(request, principal(STARTER, ['USER', 'WORKFLOW_ADMIN']))).toEqual({ allowed: true, grant: 'client_admin', samePerson: true });
  });

  it('refuses the starter who is no administrator', () => {
    expect(mayAnswerStepApproval(request, principal(STARTER, ['USER']))).toEqual({ allowed: false });
  });

  it('refuses someone the workflow is shared with, an operator and an author', () => {
    expect(mayAnswerStepApproval(request, principal('s1', ['USER'], { teamIds: ['t1'] })).allowed).toBe(false);
    expect(mayAnswerStepApproval(request, principal('s2', ['USER', 'WORKFLOW_OPERATOR'])).allowed).toBe(false);
    expect(mayAnswerStepApproval(request, principal('s3', ['USER', 'WORKFLOW_AUTHOR'])).allowed).toBe(false);
  });

  it('refuses an administrator of another client, and the owner acting from another client', () => {
    const elsewhere = { clientId: 'cb3700000000000000000000', clientKey: 'client-b' };
    expect(mayAnswerStepApproval(request, principal('b1', ['ADMIN', 'WORKFLOW_ADMIN'], {
      ...elsewhere, memberships: [{ clientId: elsewhere.clientId, organizationId: null, businessUnitId: null, roles: ['ADMIN'] }],
    })).allowed).toBe(false);
    expect(mayAnswerStepApproval(request, principal(OWNER, ['USER'], {
      ...elsewhere, memberships: [{ clientId: elsewhere.clientId, organizationId: null, businessUnitId: null, roles: ['USER'] }],
    })).allowed).toBe(false);
  });

  it('refuses a platform role without a workflow administrator role in the client', () => {
    expect(mayAnswerStepApproval(request, principal('p1', ['USER'], { platformRoles: ['SYSADMIN', 'SYSTEM'] })).allowed).toBe(false);
    expect(mayAnswerStepApproval(request, principal('p2', ['USER', 'ADMIN'], { platformRoles: ['SYSADMIN'] })).allowed).toBe(true);
  });

  it('refuses an administrator role held only in an organisation or business unit of the client', () => {
    expect(mayAnswerStepApproval(request, principal('o1', [], {
      memberships: [{ clientId: 'ca3700000000000000000000', organizationId: 'org', businessUnitId: null, roles: ['ADMIN'] }],
    })).allowed).toBe(false);
  });

  it('refuses anyone without an enabled membership in the client, and anyone not signed in', () => {
    expect(mayAnswerStepApproval(request, principal(OWNER, [], { memberships: [] })).allowed).toBe(false);
    expect(mayAnswerStepApproval(request, principal(null, ['ADMIN'])).allowed).toBe(false);
    expect(mayAnswerStepApproval(request, null).allowed).toBe(false);
    expect(mayAnswerStepApproval({ ...request, clientKey: '' }, principal(OWNER, ['USER'])).allowed).toBe(false);
  });
});

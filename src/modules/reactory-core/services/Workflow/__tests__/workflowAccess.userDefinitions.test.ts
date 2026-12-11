/**
 * WP-31: how a user-owned registry entry is described to the access service,
 * hidden once retired, and matched by a start.
 *
 * The decisions themselves are the access policy's (`workflow/access/policy.ts`);
 * these tests feed it the resource `workflowAccessResource` builds and check
 * the outcome for each kind of caller.
 */
import {
  findStartTarget,
  isHiddenWorkflow,
  matchesStartId,
  selectWorkflowByName,
  userWorkflowAccess,
  workflowAccessResource,
  workflowOriginOf,
  type IRegisteredWorkflowEntry,
} from '../workflowAccess';
import { evaluateWorkflowAccess } from '../../../workflow/access/policy';
import type { IWorkflowPrincipal, WorkflowPermission } from '../../../workflow/access/types';

const OWNER = 'a00000000000000000000001';
const COLLEAGUE = 'a00000000000000000000002';
const STRANGER = 'a00000000000000000000003';
const UNIT = 'b00000000000000000000001';
const CLIENT_A = { id: 'ca0000000000000000000000', key: 'tenant-a' };
const CLIENT_B = { id: 'cb0000000000000000000000', key: 'tenant-b' };

const entry = (overrides: Partial<IRegisteredWorkflowEntry> = {}): IRegisteredWorkflowEntry => ({
  nameSpace: `user-${OWNER}`,
  name: 'Flow',
  version: '1.0.0',
  category: 'user-definition',
  workflowType: 'YAML',
  origin: 'user',
  ownerId: OWNER,
  clientId: CLIENT_A.id,
  clientKey: CLIENT_A.key,
  trustTier: 'restricted',
  props: { steps: [{ id: 'a', type: 'log' }], metadata: { security: { roles: ['USER'] } } },
  access: { ownerId: OWNER, clients: [CLIENT_A.key], visibility: 'private' },
  retired: null,
  ...overrides,
});

const principal = (userId: string, client: { id: string; key: string }, roles: string[] = ['USER'], businessUnitId: string | null = null): IWorkflowPrincipal => ({
  userId,
  clientId: client.id,
  clientKey: client.key,
  memberships: [{ clientId: client.id, organizationId: null, businessUnitId, roles }],
  businessUnits: businessUnitId ? [{ businessUnitId, organizationId: null }] : [],
  teamIds: [],
  platformRoles: [],
});

const allowed = (who: IWorkflowPrincipal, workflow: IRegisteredWorkflowEntry, permission: WorkflowPermission = 'execute') =>
  evaluateWorkflowAccess(who, permission, workflowAccessResource(workflow), { platformDefault: 'legacy-open' }).allowed;

describe('the access description of a user-owned entry', () => {
  it('takes owner and client from the entry, and ignores what else the stored block claims', () => {
    const access = userWorkflowAccess(entry({
      access: { ownerId: STRANGER, clients: [CLIENT_A.key, CLIENT_B.key], visibility: 'shared', users: [COLLEAGUE] },
    }));
    expect(access).toEqual({
      ownerId: OWNER,
      clients: [CLIENT_A.key],
      visibility: 'shared',
      roles: [],
      organizations: [],
      businessUnits: [],
      users: [COLLEAGUE],
      teams: [],
    });
  });

  it('is private when the stored visibility is missing or unknown', () => {
    expect(userWorkflowAccess(entry({ access: undefined })).visibility).toBe('private');
    expect(userWorkflowAccess(entry({ access: { visibility: 'public' as any } })).visibility).toBe('private');
  });

  it('keeps a client boundary that nobody passes when the entry names no client', () => {
    const access = userWorkflowAccess(entry({ clientKey: undefined, clientId: undefined }));
    expect(access.clients).toHaveLength(1);
    expect(allowed(principal(OWNER, CLIENT_A), entry({ clientKey: undefined, clientId: undefined }))).toBe(false);
  });

  it('is a user resource whose YAML roles count for nothing', () => {
    const resource = workflowAccessResource(entry());
    expect(resource.origin).toBe('user');
    expect(resource.access?.roles).toEqual([]);
    expect(workflowOriginOf(entry())).toBe('user');
  });

  it('lets the owner do anything, and nobody else in the client, while private', () => {
    for (const permission of ['view', 'execute', 'schedule', 'edit', 'manage'] as WorkflowPermission[]) {
      expect(allowed(principal(OWNER, CLIENT_A), entry(), permission)).toBe(true);
    }
    expect(allowed(principal(STRANGER, CLIENT_A), entry(), 'view')).toBe(false);
    expect(allowed(principal(COLLEAGUE, CLIENT_A), entry(), 'view')).toBe(false);
  });

  it('lets the people and the locks it is shared with view and start it, never edit it', () => {
    const shared = entry({ access: { visibility: 'shared', users: [COLLEAGUE], businessUnits: [UNIT] } });
    expect(allowed(principal(COLLEAGUE, CLIENT_A), shared, 'execute')).toBe(true);
    expect(allowed(principal(COLLEAGUE, CLIENT_A), shared, 'edit')).toBe(false);
    expect(allowed(principal(STRANGER, CLIENT_A, ['USER'], UNIT), shared, 'view')).toBe(true);
    expect(allowed(principal(STRANGER, CLIENT_A), shared, 'view')).toBe(false);
  });

  it('lets a workflow admin of its client in, and nobody from another client', () => {
    expect(allowed(principal(STRANGER, CLIENT_A, ['WORKFLOW_ADMIN']), entry())).toBe(true);
    expect(allowed(principal(STRANGER, CLIENT_B, ['WORKFLOW_ADMIN', 'ADMIN']), entry())).toBe(false);
    // Not even its owner, acting in another client.
    expect(allowed(principal(OWNER, CLIENT_B), entry())).toBe(false);
    const sharedWithAll = entry({ access: { visibility: 'shared', users: [COLLEAGUE] } });
    expect(allowed(principal(COLLEAGUE, CLIENT_B), sharedWithAll)).toBe(false);
  });
});

describe('a retired user-owned entry', () => {
  const retired = entry({ version: '1.0.1', retired: { reason: 'disabled', at: new Date(0) } });

  it('is hidden from every caller', () => {
    expect(isHiddenWorkflow(retired)).toBe(true);
    expect(isHiddenWorkflow(entry())).toBe(false);
    expect(isHiddenWorkflow({ nameSpace: 'core' })).toBe(false);
  });

  it('is never picked by a lookup by name', () => {
    expect(selectWorkflowByName([entry(), retired], `user-${OWNER}`, 'Flow')?.version).toBe('1.0.0');
    expect(selectWorkflowByName([entry(), retired], `user-${OWNER}`, 'Flow', '1.0.1')).toBeUndefined();
    expect(selectWorkflowByName([retired], `user-${OWNER}`, 'Flow')).toBeUndefined();
  });
});

describe('matching a start', () => {
  const platform: IRegisteredWorkflowEntry = { nameSpace: 'core', name: 'Flow', version: '1.0.0', category: 'workflow' };

  it('reaches a user-owned entry by its full id only', () => {
    expect(matchesStartId(entry(), `user-${OWNER}.Flow@1.0.0`)).toBe(true);
    expect(matchesStartId(entry(), 'Flow')).toBe(false);
    expect(matchesStartId(entry({ origin: undefined }), 'Flow')).toBe(false);
    expect(matchesStartId(platform, 'Flow')).toBe(true);
  });

  it('starts the platform workflow for a bare name, even when a user workflow comes first', () => {
    expect(findStartTarget([entry(), platform], 'Flow')).toBe(platform);
    expect(findStartTarget([entry()], 'Flow')).toBeUndefined();
  });
});

/**
 * WP-62: the workflow audit log and the refusal events it shows.
 */
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { buildWorkflowPrincipal } from '../../../workflow/access/principal';
import {
  ACCESS_REFUSAL_AUDIT_ACTION,
  accessRefusalEvent,
  auditAccessRefusal,
  isRecordedRefusal,
} from '../accessRefusals';
import {
  presentWorkflowAuditRow,
  readWorkflowAuditLog,
  WORKFLOW_AUDIT_MAX_LIMIT,
  WORKFLOW_AUDIT_RESOURCE_TYPES,
  workflowAuditQuery,
} from '../workflowAuditLog';

const CLIENT_A = { _id: 'ca6210000000000000000000', key: 'client-a' };
const ACTOR = 'a62100000000000000000001';

const principal = (roles: string[], documentRoles: string[] = [], client: any = CLIENT_A) => buildWorkflowPrincipal(
  { _id: ACTOR, roles: documentRoles, memberships: [{ clientId: CLIENT_A._id, organizationId: null, businessUnitId: null, roles, enabled: true }] },
  client,
  { teamIds: [], businessUnits: [] },
);

const contextWith = (audit: any, partner: any = CLIENT_A) => ({
  user: { _id: ACTOR },
  partner,
  log: jest.fn(),
  getService: (id: string) => (id === 'core.ReactoryAuditService@1.0.0' ? audit : undefined),
}) as any;

describe('refusal events', () => {
  const refusal = (rule: any, id = 'team.Report@1.2.0', kind: 'workflow' | 'schedule' = 'workflow') => ({
    operation: 'start' as const,
    permission: 'execute' as const,
    resource: kind === 'workflow' ? { kind, id, origin: 'module' as const, access: null as null } : { kind, id },
    decision: { allowed: false, rule, reason: 'The workflow is private to its owner' },
  });

  it('records the caller, their client, the permission and the reason, not the workflow', () => {
    expect(accessRefusalEvent(contextWith(null), refusal('private') as any)).toEqual({
      action: ACCESS_REFUSAL_AUDIT_ACTION,
      source: 'core.ReactoryWorkflowService',
      actorType: 'user',
      actorId: ACTOR,
      user: ACTOR,
      eventType: 'access',
      resourceType: 'workflow_access',
      resourceId: 'team.Report',
      organizationId: CLIENT_A._id,
      success: false,
      errorMessage: 'The workflow is private to its owner',
      metadata: {
        operation: 'start', permission: 'execute', resourceKind: 'workflow', version: '1.2.0',
        rule: 'private', reason: 'The workflow is private to its owner',
      },
    });
  });

  it('keeps a schedule id whole', () => {
    expect(accessRefusalEvent(contextWith(null), refusal('no-grant', 'db:abc@x', 'schedule') as any)?.resourceId).toBe('db:abc@x');
  });

  it('records nothing for an allowed decision, or for a workflow of another client', () => {
    expect(isRecordedRefusal({ allowed: true, rule: 'owner' })).toBe(false);
    expect(isRecordedRefusal({ allowed: false, rule: 'client-boundary' })).toBe(false);
    expect(accessRefusalEvent(contextWith(null), refusal('client-boundary') as any)).toBeNull();
  });

  it('writes through the audit service and never throws', async () => {
    const audit = { logAuditEvent: jest.fn(async () => undefined) };
    await auditAccessRefusal(contextWith(audit), refusal('private') as any);
    expect(audit.logAuditEvent).toHaveBeenCalledTimes(1);
    const failing = { logAuditEvent: jest.fn(async () => { throw new Error('down'); }) };
    await expect(auditAccessRefusal(contextWith(failing), refusal('private') as any)).resolves.toBeUndefined();
    await expect(auditAccessRefusal(contextWith(null), refusal('private') as any)).resolves.toBeUndefined();
  });
});

describe('the query', () => {
  it('is always the caller\'s client and the workflow resource types, newest first', () => {
    expect(workflowAuditQuery(CLIENT_A._id, {}, 3, 20)).toEqual({
      organizationId: CLIENT_A._id,
      resourceType: [...WORKFLOW_AUDIT_RESOURCE_TYPES],
      limit: 20,
      offset: 40,
      sortBy: 'createdAt',
      sortOrder: 'DESC',
    });
    expect(WORKFLOW_AUDIT_RESOURCE_TYPES).not.toContain('user_secret');
    expect(WORKFLOW_AUDIT_RESOURCE_TYPES).toContain('workflow_step_approval');
  });

  it('presents a step approval event with its workflow and run (WP-37)', () => {
    const entry = presentWorkflowAuditRow({
      id: 9, createdAt: '2026-12-31T10:00:00Z', action: 'workflow_step_approval.approve', resourceType: 'workflow_step_approval',
      resourceId: 'user-a37.Probe', user: ACTOR, actorId: ACTOR, eventType: 'update', success: true,
      metadata: JSON.stringify({ requestId: 'r1', instanceId: 'run-9', stepId: 'probe', samePerson: true }),
    });
    expect(entry).toMatchObject({
      event: 'workflow_step_approval.approve', resource: 'APPROVAL', action: 'UPDATE',
      workflowNamespace: 'user-a37', workflowName: 'Probe', instanceId: 'run-9', userId: ACTOR,
      details: expect.objectContaining({ samePerson: true, stepId: 'probe' }),
    });
  });

  it.each([
    [{ resource: 'WORKFLOW' }, { resourceType: ['workflow_definition'] }],
    [{ resource: 'schedule' }, { resourceType: ['workflow_schedule'] }],
    [{ resource: 'ACCESS' }, { resourceType: ['workflow_access'] }],
    [{ resource: 'CONFIGURATION' }, { resourceType: ['workflow_settings'] }],
    [{ resource: 'INSTANCE' }, { resourceType: ['workflow_run'] }],
    [{ resource: 'APPROVAL' }, { resourceType: ['workflow_step_approval'] }],
    [{ action: 'CREATE' }, { eventType: 'create' }],
    [{ action: 'DELETE' }, { eventType: 'delete' }],
    [{ action: 'ACCESS' }, { eventType: 'access', success: true }],
    [{ action: 'DENY' }, { success: false }],
    [{ nameSpace: 'team', workflowName: 'Report' }, { resourceId: 'team.Report' }],
    [{ userId: ACTOR }, { userId: ACTOR }],
    [{ success: true }, { success: true }],
    [{ timestampFrom: '2026-12-01T00:00:00Z' }, { startDate: new Date('2026-12-01T00:00:00Z') }],
  ])('maps %p', (filter, expected) => {
    expect(workflowAuditQuery(CLIENT_A._id, filter as any, 1, 10)).toMatchObject(expected);
  });

  it('ignores one name filter alone, and matches nothing for actions no event has', () => {
    expect(workflowAuditQuery(CLIENT_A._id, { nameSpace: 'team' } as any, 1, 10)).not.toHaveProperty('resourceId');
    expect(workflowAuditQuery(CLIENT_A._id, { action: 'EXECUTE' } as any, 1, 10)).toBeNull();
    expect(workflowAuditQuery(CLIENT_A._id, { resource: 'BOGUS' } as any, 1, 10)).toBeNull();
    expect(workflowAuditQuery(CLIENT_A._id, { action: 'DENY', success: true } as any, 1, 10)).toBeNull();
  });
});

describe('reading the log', () => {
  const rows = [
    {
      id: 7, createdAt: '2026-12-30T10:00:00Z', action: 'workflow_access.denied', resourceType: 'workflow_access',
      resourceId: 'team.Report', user: ACTOR, actorId: ACTOR, eventType: 'access', success: false,
      errorMessage: 'The workflow is private to its owner',
      metadata: JSON.stringify({ operation: 'start', permission: 'execute', resourceKind: 'workflow', version: '1.2.0', rule: 'private' }),
    },
    {
      id: 6, createdAt: '2026-12-30T09:00:00Z', action: 'workflow_definition.publish', resourceType: 'workflow_definition',
      resourceId: `user-${ACTOR}.Greeter`, user: ACTOR, actorId: 'a62100000000000000000002', eventType: 'update', success: true,
      metadata: '{"version":"1.0.1"}',
    },
  ];
  const audit = () => ({ queryAuditLogs: jest.fn(async () => ({ logs: rows, total: 23 })) });

  it('pages the caller\'s client for a workflow administrator', async () => {
    const service = audit();
    const page = await readWorkflowAuditLog(contextWith(service), principal(['USER', 'WORKFLOW_ADMIN']), {}, { page: 2, limit: 10 });
    expect(service.queryAuditLogs).toHaveBeenCalledWith(expect.objectContaining({ organizationId: CLIENT_A._id, offset: 10, limit: 10 }));
    expect(page.pagination).toEqual({ page: 2, pages: 3, limit: 10, total: 23 });
    expect(page.entries.map((entry) => entry.event)).toEqual(['workflow_access.denied', 'workflow_definition.publish']);
  });

  it('lets ADMIN of the client and a platform role read it, and limits the page size', async () => {
    const service = audit();
    await readWorkflowAuditLog(contextWith(service), principal(['USER', 'ADMIN']), {}, { limit: 5000 });
    await readWorkflowAuditLog(contextWith(service), principal(['USER'], ['SYSADMIN']));
    expect(service.queryAuditLogs.mock.calls.map(([query]: any[]) => query.limit)).toEqual([WORKFLOW_AUDIT_MAX_LIMIT, 10]);
  });

  it.each([
    ['an ordinary user', principal(['USER'])],
    ['a workflow operator', principal(['USER', 'WORKFLOW_OPERATOR'])],
    ['an author', principal(['USER', 'WORKFLOW_AUTHOR'])],
  ])('refuses %s', async (_label, who) => {
    const service = audit();
    await expect(readWorkflowAuditLog(contextWith(service), who)).rejects.toBeInstanceOf(InsufficientPermissions);
    expect(service.queryAuditLogs).not.toHaveBeenCalled();
  });

  it('never reads across clients: no client, no rows', async () => {
    const service = audit();
    const page = await readWorkflowAuditLog(contextWith(service, null), principal(['USER'], ['SYSADMIN'], null));
    expect(page.entries).toEqual([]);
    expect(service.queryAuditLogs).not.toHaveBeenCalled();
  });

  it('presents a refusal and a definition event', () => {
    expect(presentWorkflowAuditRow(rows[0])).toMatchObject({
      id: '7', event: 'workflow_access.denied', workflowNamespace: 'team', workflowName: 'Report', userId: ACTOR,
      action: 'DENY', resource: 'ACCESS', success: false,
      error: { message: 'The workflow is private to its owner', code: 'private' },
      details: { operation: 'start', version: '1.2.0', resourceId: 'team.Report' },
    });
    expect(presentWorkflowAuditRow(rows[1])).toMatchObject({
      event: 'workflow_definition.publish', workflowNamespace: `user-${ACTOR}`, workflowName: 'Greeter',
      userId: 'a62100000000000000000002', action: 'UPDATE', resource: 'WORKFLOW', success: true, error: null,
      details: { version: '1.0.1', subjectUserId: ACTOR },
    });
  });
});

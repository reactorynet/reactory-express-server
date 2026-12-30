/**
 * Deleting a run's history needs the same right as cancelling the run, within
 * the run's client (plan sections 3.8 and 3.2): one deletion, a batch, and
 * clearing a workflow's history.
 */
jest.mock('node-cron', () => require('../../../workflow/Scheduler/__tests__/support/fakes').fakeCron);
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { createAccessMatrixWorld, type IAccessMatrixWorld } from './support/accessMatrixWorld';
import { RUN_DELETE_AUDIT_ACTION } from '../runHistoryDeletion';

describe('deleting run history', () => {
  let world: IAccessMatrixWorld;
  const ids = () => world.runs.map((run) => run._id);

  beforeEach(async () => {
    world = await createAccessMatrixWorld();
  });

  afterEach(async () => {
    await world.stop();
  });

  describe('one run', () => {
    it('lets a workflow administrator of the run\'s client delete it, and audits it', async () => {
      await expect(world.serviceFor('admin').deleteWorkflowHistory('run-open')).resolves.toMatchObject({ success: true, data: { deletedCount: 1 } });
      expect(ids()).not.toContain('run-open');
      expect(world.auditEvents(RUN_DELETE_AUDIT_ACTION)).toEqual([expect.objectContaining({
        actorId: world.users.admin._id,
        organizationId: world.clientA._id,
        resourceType: 'workflow_run',
        resourceId: 'run-open',
        eventType: 'delete',
        metadata: { operation: 'delete', deletedCount: 1, instanceIds: ['run-open'] },
      })]);
    });

    it('answers a run of another client exactly as an unknown one, and deletes nothing', async () => {
      const service = world.serviceFor('adminB');
      const refused = await service.deleteWorkflowHistory('run-open');
      const unknown = await service.deleteWorkflowHistory('run-missing');
      expect(refused).toEqual({ ...unknown, message: unknown.message.replace('run-missing', 'run-open') });
      expect(refused.success).toBe(false);
      expect(ids()).toContain('run-open');
      expect(world.auditEvents(RUN_DELETE_AUDIT_ACTION)).toEqual([]);
    });

    it('follows the run rule: the starter, operators and administrators of the client', async () => {
      await expect(world.serviceFor('sharedUser').deleteWorkflowHistory('run-open')).resolves.toMatchObject({ success: false });
      await expect(world.serviceFor('owner').deleteWorkflowHistory('run-shared')).resolves.toMatchObject({ success: false });
      expect(ids()).toEqual(expect.arrayContaining(['run-open', 'run-shared']));
      await expect(world.serviceFor('operator').deleteWorkflowHistory('run-locked')).resolves.toMatchObject({ success: true });
    });

    it('keeps the run rule for a run recorded without a client: open to administrators of the caller\'s client', async () => {
      world.runs.push({ ...world.runs[0], _id: 'run-legacy', tenantId: 'default', data: { inputs: {} } } as any);
      await expect(world.serviceFor('adminB').deleteWorkflowHistory('run-legacy')).resolves.toMatchObject({ success: true });
    });
  });

  describe('a batch', () => {
    it('deletes only the runs the caller may control, and counts only those', async () => {
      const result = await world.serviceFor('admin').deleteWorkflowHistoryBatch(['run-open', 'run-locked', 'run-missing']);
      expect(result).toMatchObject({ success: true, data: { deletedCount: 2 } });
      expect(ids()).toEqual(['run-private', 'run-shared']);
      expect(world.auditEvents(RUN_DELETE_AUDIT_ACTION)[0].metadata).toEqual({
        operation: 'delete_batch', deletedCount: 2, instanceIds: ['run-open', 'run-locked'],
      });
    });

    it('answers ids of another client exactly as ids that do not exist', async () => {
      const service = world.serviceFor('adminB');
      const refused = await service.deleteWorkflowHistoryBatch(['run-open', 'run-private']);
      const unknown = await service.deleteWorkflowHistoryBatch(['run-missing-1', 'run-missing-2']);
      expect(refused).toEqual(unknown);
      expect(refused).toMatchObject({ data: { deletedCount: 0 } });
      expect(ids()).toHaveLength(4);
      expect(world.auditEvents(RUN_DELETE_AUDIT_ACTION)).toEqual([]);
    });

    it('never writes ids the caller may not control into the audit event', async () => {
      await world.serviceFor('user').deleteWorkflowHistoryBatch(['run-open', 'run-shared']);
      expect(ids()).toContain('run-shared');
      expect(world.auditEvents(RUN_DELETE_AUDIT_ACTION).map((event) => event.metadata.instanceIds)).toEqual([['run-open']]);
    });
  });

  describe('a run that cannot be read', () => {
    const lifecycle = () => world.runner.lifecycleManager as any;
    const provider = () => lifecycle().persistence;

    it.each([
      ['its read answers nothing', () => jest.spyOn(lifecycle(), 'getWorkflowHistoryById').mockResolvedValue(null)],
      ['its read throws', () => jest.spyOn(lifecycle(), 'getWorkflowHistoryById').mockRejectedValue(new Error('read failed'))],
    ])('is never deleted when %s, alone or in a batch, and is answered as an unknown run', async (_label, breakRead) => {
      const service = world.serviceFor('admin');
      const unknownSingle = await service.deleteWorkflowHistory('run-missing');
      const unknownBatch = await service.deleteWorkflowHistoryBatch(['run-missing']);
      breakRead();
      provider().deleteWorkflowInstance.mockClear();
      provider().deleteWorkflowInstances.mockClear();

      const single = await service.deleteWorkflowHistory('run-open');
      const batch = await service.deleteWorkflowHistoryBatch(['run-open']);

      expect(single).toEqual({ ...unknownSingle, message: unknownSingle.message.replace('run-missing', 'run-open') });
      expect(batch).toEqual(unknownBatch);
      expect(provider().deleteWorkflowInstance).not.toHaveBeenCalled();
      expect(provider().deleteWorkflowInstances).not.toHaveBeenCalled();
      expect(ids()).toContain('run-open');
      expect(world.auditEvents(RUN_DELETE_AUDIT_ACTION)).toEqual([]);
    });

    it('leaves such an id out of a batch and deletes the rest', async () => {
      const read = lifecycle().getWorkflowHistoryById.bind(lifecycle());
      jest.spyOn(lifecycle(), 'getWorkflowHistoryById').mockImplementation(async (id: string) => (id === 'run-open' ? null : read(id)));
      const result = await world.serviceFor('admin').deleteWorkflowHistoryBatch(['run-open', 'run-locked']);
      expect(result).toMatchObject({ data: { deletedCount: 1 } });
      expect(ids()).toContain('run-open');
      expect(ids()).not.toContain('run-locked');
      expect(world.auditEvents(RUN_DELETE_AUDIT_ACTION)[0].metadata.instanceIds).toEqual(['run-locked']);
    });

    it('uses a run this server holds in memory, under the same rule', async () => {
      const memory = { id: 'run-open', workflowId: 'core.Open@1.0.0', tenantId: 'client-a', data: { __identity: { userId: world.users.user._id, partnerKey: 'client-a' } } };
      jest.spyOn(lifecycle(), 'getWorkflowInstance').mockImplementation((id: string) => (id === 'run-open' ? memory : undefined));
      await expect(world.serviceFor('adminB').deleteWorkflowHistory('run-open')).resolves.toMatchObject({ success: false });
      expect(ids()).toContain('run-open');
      await expect(world.serviceFor('admin').deleteWorkflowHistory('run-open')).resolves.toMatchObject({ success: true });
      expect(ids()).not.toContain('run-open');
    });
  });

  describe('clearing a workflow\'s history', () => {
    it('deletes the runs of the caller\'s client, scoped in the query', async () => {
      const provider: any = (world.runner.lifecycleManager as any).persistence;
      provider.queryWorkflowInstances.mockClear();
      const result = await world.serviceFor('admin').clearWorkflowHistory('core.Open@1.0.0');
      expect(result).toMatchObject({ success: true, data: { deletedCount: 1 } });
      expect(ids()).not.toContain('run-open');
      expect(provider.queryWorkflowInstances).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'client-a', workflowDefinitionId: 'core.Open@1.0.0' }));
      expect(world.auditEvents(RUN_DELETE_AUDIT_ACTION)[0]).toMatchObject({
        resourceId: 'core.Open@1.0.0', metadata: { operation: 'clear', deletedCount: 1, workflowDefinitionId: 'core.Open@1.0.0' },
      });
    });

    it('deletes nothing of another client', async () => {
      await expect(world.serviceFor('adminB').clearWorkflowHistory('core.Open@1.0.0')).resolves.toMatchObject({ success: true, data: { deletedCount: 0 } });
      expect(ids()).toContain('run-open');
    });

    it('deletes only the caller\'s own runs when they do not see every run of the client', async () => {
      world.runs.push({ ...world.runs[0], _id: 'run-open-2', data: { inputs: {}, __identity: { userId: world.users.author._id, userEmail: world.users.author.email, partnerKey: 'client-a' } } } as any);
      await world.serviceFor('author').clearWorkflowHistory('core.Open@1.0.0');
      expect(ids()).toEqual(expect.arrayContaining(['run-open']));
      expect(ids()).not.toContain('run-open-2');
    });

    it('never deletes a run recorded without a client', async () => {
      world.runs.push({ ...world.runs[0], _id: 'run-legacy', tenantId: 'default', data: { inputs: {} } } as any);
      await world.serviceFor('admin').clearWorkflowHistory('core.Open@1.0.0');
      expect(ids()).toContain('run-legacy');
    });

    it('deletes nothing for a caller with no client', async () => {
      const context = world.contextFor('admin');
      context.partner = null;
      const service: any = world.serviceFor('admin');
      service.context = context;
      service.workflowRunAccess = null;
      service.workflowAccess = null;
      await expect(service.clearWorkflowHistory('core.Open@1.0.0')).resolves.toMatchObject({ data: { deletedCount: 0 } });
      expect(ids()).toContain('run-open');
    });
  });
});

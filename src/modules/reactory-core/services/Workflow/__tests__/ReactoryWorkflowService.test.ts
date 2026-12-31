// Create a mock instance that will be returned by getInstance
const mockRunnerInstance = {
  initialize: jest.fn().mockResolvedValue(undefined),
  isInitialized: jest.fn().mockReturnValue(true),
  getLifecycleManager: jest.fn(),
  getAllErrorStats: jest.fn().mockReturnValue(new Map()),
  getConfigurationStats: jest.fn().mockReturnValue({
    totalConfigurations: 5,
    activeConfigurations: 5,
    validationErrors: 0,
    lastValidated: new Date('2024-01-01')
  }),
  getSecurityStats: jest.fn().mockReturnValue({
    authorizedUsers: 10,
    unauthorizedAttempts: 2,
    activeTokens: 5,
    lastSecurityAudit: new Date('2024-01-01')
  }),
  getConfigurationManager: jest.fn(),
  getSecurityManager: jest.fn(),
  getScheduler: jest.fn(),
  // WorkflowRunner.getRegisteredWorkflows() is synchronous — it returns
  // IWorkflow[]. Mocking it with mockResolvedValue handed the service a
  // Promise, which it then tried to iterate: "workflows is not iterable",
  // failing 59 tests across this suite and WorkflowResolver's.
  getRegisteredWorkflows: jest.fn().mockReturnValue([]),
  getWorkflowByName: jest.fn(),
  getWorkflowWithId: jest.fn(),
  getWorkflowInstance: jest.fn(),
  startWorkflow: jest.fn(),
  pauseWorkflowInstance: jest.fn(),
  resumeWorkflowInstance: jest.fn(),
  cancelWorkflowInstance: jest.fn(),
  // Salvage surface (REACTORY-302016408): declared on the literal so the tests
  // type-check against the same shape the service actually calls.
  recordWorktreeSalvage: jest.fn(),
  acknowledgeWorktreeSalvage: jest.fn(),
  getWorkflowStats: jest.fn().mockReturnValue({ status: 'running' }),
  // Also reached by the service; without these the calls threw
  // "... is not a function".
  getConfiguration: jest.fn().mockReturnValue({ enabled: true }),
  getAllWorkflowInstances: jest.fn().mockReturnValue([]),
  publishEvent: jest.fn().mockResolvedValue(undefined)
};

// Mock WorkflowRunner BEFORE importing
jest.mock('../../../workflow/WorkflowRunner/WorkflowRunner', () => {
  return {
    WorkflowRunner: {
      getInstance: jest.fn().mockReturnValue(mockRunnerInstance)
    }
  };
});

// Mock logger
jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import fs from 'fs';
import path from 'path';
import os from 'os';
import yaml from 'js-yaml';
import ReactoryWorkflowService, { WORKFLOW_ARCHIVE_ROLES } from '../ReactoryWorkflowService';
import { ServiceInvokeStep } from '../../../workflow/YamlFlow/steps/core/ServiceInvokeStep';
import { YamlFlowParser } from '@reactory/server-modules/reactory-core/workflow/YamlFlow';
import { WorkflowArchiveService } from '../../../workflow/ArchiveManager/WorkflowArchiveService';
import { WorkflowRunner } from '../../../workflow/WorkflowRunner/WorkflowRunner';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../workflow/access/WorkflowAccessService';
import { InvokeWorkflowStep } from '../../../workflow/YamlFlow/steps/core/InvokeWorkflowStep';
import { loadYamlWorkflow } from '../../../workflow/YamlFlow/YamlToWorkflow';
import {
  DEV_WORKFLOW_ROLES,
  PRIVILEGED_PLATFORM_WORKFLOWS,
  PRIVILEGED_WORKFLOW_ROLES,
  clearWorkflowFileRolesCache,
  registeredWorkflowSecurity,
  selectWorkflowByName,
  workflowAccessResource,
} from '../workflowAccess';
import { DEV_WORKFLOWS_ENV, resolveDevWorkflowsSetting } from '../../../workflows/dev/devWorkflowsFlag';
import { 
  IScheduleConfigInput,
  IUpdateScheduleInput,
  IWorkflowFilterInput,
  IInstanceFilterInput
} from '../types';

describe('ReactoryWorkflowService', () => {
  let service: ReactoryWorkflowService;
  let mockContext: any;

  // Get reference to the mock instance
  const getMockRunner = () => mockRunnerInstance;

  beforeEach(() => {
    // Reset all mocks
    jest.clearAllMocks();

    // Create mock context: a workflow administrator of one client, who sees
    // every run of that client (run access itself is covered further down).
    mockContext = {
      log: jest.fn(),
      user: {
        id: 'test-user-123',
        _id: 'test-user-123',
        email: 'test-user@example.test',
        memberships: [{
          clientId: 'c0c0c0c0c0c0c0c0c0c0c0c0', organizationId: null, businessUnitId: null,
          roles: ['USER', 'WORKFLOW_ADMIN'], enabled: true,
        }],
      },
      partner: { _id: 'c0c0c0c0c0c0c0c0c0c0c0c0', key: 'test-client' },
      getService: (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
        ? new WorkflowAccessService({ findTeamIds: async () => [], findBusinessUnits: async () => [] }, mockContext)
        : undefined),
      // `archiveWorkflowInstances` carries `@roles(WORKFLOW_ARCHIVE_ROLES)` and
      // the decorator calls `context.hasRole`. Existing tests exercise that
      // method, so the fixture must answer the way a real context does.
      hasRole: (role: string) => role === 'WORKFLOW_ADMIN',
      colors: {
        green: (str: string) => str,
        red: (str: string) => str,
        yellow: (str: string) => str
      }
    };

    // Reset mock implementations
    mockRunnerInstance.initialize.mockResolvedValue(undefined);
    mockRunnerInstance.isInitialized.mockReturnValue(true);
    mockRunnerInstance.getLifecycleManager.mockReturnValue({
      getStats: jest.fn().mockReturnValue({
        pausedWorkflows: 1,
        runningWorkflows: 2,
        completedWorkflows: 10,
        failedWorkflows: 1,
        cancelledWorkflows: 0,
        totalWorkflows: 14,
        averageExecutionTime: 1500,
        lastCleanupTime: new Date('2024-01-01'),
        resourceUtilization: {
          memory: 50,
          cpu: 30,
          disk: 20
        }
      }),
      getInstances: jest.fn().mockResolvedValue([]),
      getAllWorkflowInstances: jest.fn().mockReturnValue([]),
      getInstancesByWorkflowId: jest.fn().mockReturnValue([]),
      deleteWorkflowHistory: jest.fn(),
      deleteWorkflowHistoryBatch: jest.fn(),
      clearWorkflowHistory: jest.fn(),
      getWorkflowHistory: jest.fn(),
      getWorkflowHistoryById: jest.fn(),
      getWorkflowHistoryByDefinitionId: jest.fn(),
      getWorkflowHistoryByStatus: jest.fn(),
      getWorkflowExecutionStats: jest.fn().mockResolvedValue({
        total: 0, pending: 0, runnable: 0, complete: 0, terminated: 0, suspended: 0,
        averageCompletionTime: 0,
        byWorkflowDefinition: [],
      }),
      searchWorkflowHistory: jest.fn(),
      getRecentWorkflowExecutions: jest.fn(),
      // The service also calls these; without them it failed with
      // "getInstancesWithFailedSteps is not a function" etc.
      getWorkflowInstance: jest.fn().mockReturnValue(undefined),
      getInstancesWithFailedSteps: jest.fn().mockResolvedValue({}),
      getWorkflowErrorDetails: jest.fn().mockResolvedValue([])
    });
    mockRunnerInstance.getAllErrorStats.mockReturnValue(new Map());
    mockRunnerInstance.getConfigurationStats.mockReturnValue({
      totalConfigurations: 5,
      activeConfigurations: 5,
      validationErrors: 0,
      lastValidated: new Date('2024-01-01')
    });
    mockRunnerInstance.getSecurityStats.mockReturnValue({
      authorizedUsers: 10,
      unauthorizedAttempts: 2,
      activeTokens: 5,
      lastSecurityAudit: new Date('2024-01-01')
    });
    mockRunnerInstance.getConfigurationManager.mockReturnValue({
      getStats: jest.fn().mockResolvedValue({
        totalConfigurations: 5,
        activeConfigurations: 5,
        validationErrors: 0,
        lastValidated: new Date('2024-01-01')
      }),
      getAllConfigurations: jest.fn().mockResolvedValue({}),
      validateConfiguration: jest.fn().mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      })
    });
    mockRunnerInstance.getSecurityManager.mockReturnValue({
      getStats: jest.fn().mockResolvedValue({
        authorizedUsers: 10,
        unauthorizedAttempts: 2,
        activeTokens: 5,
        lastSecurityAudit: new Date('2024-01-01')
      })
    });
    mockRunnerInstance.getScheduler.mockReturnValue({
      getSchedules: jest.fn().mockReturnValue([]),
      getSchedule: jest.fn(),
      // Scheduler's API is createSchedule/updateScheduleConfig — the mock named
      // them addSchedule/updateSchedule, so the service hit
      // "scheduler.updateScheduleConfig is not a function".
      createSchedule: jest.fn().mockResolvedValue({}),
      updateScheduleConfig: jest.fn().mockResolvedValue({}),
      removeSchedule: jest.fn(),
      startSchedule: jest.fn(),
      stopSchedule: jest.fn(),
      reloadSchedules: jest.fn(),
      getSchedulesForWorkflow: jest.fn().mockReturnValue([]),
      filterSchedulesByWorkflowProperties: jest.fn().mockReturnValue([]),
      getStats: jest.fn().mockResolvedValue({
        activeSchedules: 0,
        inactiveSchedules: 0,
        totalSchedules: 0,
        lastExecution: null
      })
    });
    mockRunnerInstance.getRegisteredWorkflows.mockReturnValue([]);
    mockRunnerInstance.getWorkflowByName.mockReturnValue([]);
    mockRunnerInstance.getWorkflowWithId.mockReturnValue(null);
    mockRunnerInstance.getWorkflowInstance.mockReturnValue(null);
    mockRunnerInstance.startWorkflow.mockResolvedValue({ instanceId: 'test-instance-123' });
    mockRunnerInstance.pauseWorkflowInstance.mockResolvedValue(undefined);
    mockRunnerInstance.resumeWorkflowInstance.mockResolvedValue(undefined);
    mockRunnerInstance.cancelWorkflowInstance.mockResolvedValue(undefined);
    mockRunnerInstance.getWorkflowStats.mockReturnValue({ status: 'running' });

    // Create service instance
    service = new ReactoryWorkflowService({}, mockContext);
  });

  describe('constructor', () => {
    it('should initialize with props and context', () => {
      expect(service).toBeDefined();
      expect(service.context).toBe(mockContext);
    });
  });

  describe('onStartup', () => {
    it('should reuse an already-initialized workflow runner', async () => {
      // isInitialized() is stubbed true, so onStartup must not re-initialize —
      // this previously asserted initialize() *was* called and failed.
      getMockRunner().isInitialized.mockReturnValue(true);

      await service.onStartup();

      expect(WorkflowRunner.getInstance).toHaveBeenCalled();
      expect(getMockRunner().initialize).not.toHaveBeenCalled();
      expect(mockContext.log).toHaveBeenCalledWith(
        expect.stringContaining('Workflow service startup')
      );
    });

    it('should initialize the workflow runner when it is not yet initialized', async () => {
      getMockRunner().isInitialized.mockReturnValue(false);

      await service.onStartup();

      expect(getMockRunner().initialize).toHaveBeenCalled();
    });
  });

  describe('getExecutionContext', () => {
    it('should return the current context', () => {
      const context = service.getExecutionContext();
      expect(context).toBe(mockContext);
    });
  });

  describe('setExecutionContext', () => {
    it('should update the execution context', () => {
      const newContext = { ...mockContext, user: { id: 'new-user' } };
      const result = service.setExecutionContext(newContext);

      expect(result).toBe(true);
      expect(service.context).toBe(newContext);
    });
  });

  describe('getSystemStatus', () => {
    beforeEach(async () => {
      await service.onStartup();
    });

    it('should return comprehensive system status', async () => {
      const status = await service.getSystemStatus();

      expect(status).toHaveProperty('system');
      expect(status).toHaveProperty('lifecycle');
      expect(status).toHaveProperty('errors');
      expect(status).toHaveProperty('configuration');
      expect(status).toHaveProperty('security');
      
      expect(status.system.initialized).toBe(true);
      expect(status.system.status).toBe('HEALTHY');
      expect(status.lifecycle.totalWorkflows).toBe(14);
      expect(status.configuration.totalConfigurations).toBe(5);
    });
  });

  describe('getWorkflowMetrics', () => {
    beforeEach(async () => {
      await service.onStartup();
    });

    it('should return workflow metrics', async () => {
      const metrics = await service.getWorkflowMetrics();

      expect(metrics).toHaveProperty('lifecycle');
      expect(metrics).toHaveProperty('scheduler');
      expect(metrics).toHaveProperty('errors');
      expect(metrics).toHaveProperty('configuration');
      expect(metrics).toHaveProperty('security');
      expect(getMockRunner().getLifecycleManager).toHaveBeenCalled();
    });
  });

  describe('getWorkflowConfigurations', () => {
    beforeEach(async () => {
      await service.onStartup();
    });

    it('should return workflow configurations', async () => {
      const configs = await service.getWorkflowConfigurations();

      expect(configs).toHaveProperty('configurations');
      expect(configs).toHaveProperty('validation');
      expect(getMockRunner().getConfigurationManager).toHaveBeenCalled();
    });
  });

  describe('getWorkflows', () => {
    beforeEach(async () => {
      await service.onStartup();
      const mockWorkflows = [
        { id: 'workflow1', name: 'Test Workflow 1' },
        { id: 'workflow2', name: 'Test Workflow 2' }
      ];
      getMockRunner().getRegisteredWorkflows.mockReturnValue(mockWorkflows);
    });

    it('should return paginated workflows', async () => {
      const result = await service.getWorkflows(undefined, { page: 1, limit: 10 });

      expect(result).toHaveProperty('workflows');
      expect(result).toHaveProperty('pagination');
      expect(result.pagination.page).toBe(1);
      expect(result.pagination.limit).toBe(10);
    });

    it('should apply filters', async () => {
      const filter: IWorkflowFilterInput = {
        nameSpace: 'core',
        status: 'active'
      };
      await service.getWorkflows(filter);

      // The service uses getRegisteredWorkflows
      expect(getMockRunner().getRegisteredWorkflows).toHaveBeenCalled();
    });
  });

  describe('sweepWorkflowInstances (retention)', () => {
    const sweepMock = jest.fn();
    const archiveMock = jest.fn();

    const archiveResult = (over: Record<string, any> = {}) => ({
      success: true,
      message: 'Archived 1 terminal workflow instance(s)',
      archived: 0,
      deleted: 0,
      logsMoved: 0,
      logsMissing: 0,
      skippedSalvage: 0,
      alreadyArchived: 0,
      rearchived: 0,
      batches: 1,
      hasMore: false,
      stopReason: 'exhausted',
      cutoff: '2024-01-01T00:00:00.000Z',
      archiveRoot: '/tmp/archive',
      bytesWritten: 0,
      durationMs: 1,
      dryRun: false,
      buckets: [] as string[],
      ...over,
    });

    beforeEach(async () => {
      await service.onStartup();
      getMockRunner().getLifecycleManager.mockReturnValue({
        sweepExpiredInstances: sweepMock,
        archiveExpiredInstances: archiveMock,
      });
    });

    // ── RC2: this mutation is now "archive, then delete" ────────────────────
    // In the DEFAULT configuration (no archive workflow scheduled, no
    // WORKFLOW_RETENTION_DAYS) a real sweep used to delete history that had never
    // been exported. It must now go through the archive and NEVER touch the
    // delete-only path.
    it('a real sweep archives first and never calls the delete-only path', async () => {
      archiveMock.mockResolvedValue(archiveResult({ archived: 10, deleted: 10 }));
      getMockRunner().getScheduler.mockReturnValue({ getSchedulesForWorkflow: jest.fn(() => []) });

      const result = await service.sweepWorkflowInstances({ olderThanDays: 90 });

      expect(archiveMock).toHaveBeenCalledWith(expect.objectContaining({ dryRun: false }));
      expect(sweepMock).not.toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.deleted).toBe(10);
      expect(result.matched).toBe(20);
      expect(result.message).toContain('Archived and deleted 10');
    });

    it('reports the archive count for a dry run and deletes nothing', async () => {
      archiveMock.mockResolvedValue(
        archiveResult({ dryRun: true, message: 'Dry run: 67246 terminal instance(s) would be archived' }),
      );

      const result = await service.sweepWorkflowInstances({ olderThanDays: 90, dryRun: true });

      expect(archiveMock).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
      expect(sweepMock).not.toHaveBeenCalled();
      // R2: a dry run must say "would be", never "were found".
      expect(result.message).toContain('Dry run');
      expect(result.message).toContain('would be archived');
      expect(result.message).not.toContain('were found');
      expect(result.deleted).toBe(0);
      expect(result.dryRun).toBe(true);
    });

    it('says so plainly when a real sweep matched nothing', async () => {
      archiveMock.mockResolvedValue(archiveResult({ archived: 0, deleted: 0 }));

      const result = await service.sweepWorkflowInstances({ olderThanDays: 90 });

      expect(result.message).toContain('were found');
      expect(result.deleted).toBe(0);
    });

    it('propagates a failed archive instead of reporting a successful sweep', async () => {
      archiveMock.mockResolvedValue(
        archiveResult({ success: false, message: 'another archive run holds the lock' }),
      );

      const result = await service.sweepWorkflowInstances({ olderThanDays: 90 });

      expect(result.success).toBe(false);
      expect(result.deleted).toBe(0);
    });

    // R7: unknown names used to be filtered out, leaving an empty list that then
    // fell back to the DEFAULT [COMPLETE, TERMINATED] - so a typo produced the
    // widest possible sweep instead of an error.
    it('rejects unknown status names instead of falling back to the default', async () => {
      const result = await service.sweepWorkflowInstances({
        olderThanDays: 90,
        statuses: ['COMPLETED'],
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain('Unknown workflow status name');
      expect(result.message).toContain('COMPLETED');
      expect(archiveMock).not.toHaveBeenCalled();
    });

    it('accepts valid status names and passes them to the archive', async () => {
      archiveMock.mockResolvedValue(archiveResult());

      const result = await service.sweepWorkflowInstances({
        olderThanDays: 90,
        statuses: ['COMPLETE', 'TERMINATED'],
      });

      expect(result.success).toBe(true);
      expect(archiveMock).toHaveBeenCalledWith(
        expect.objectContaining({ statuses: expect.arrayContaining([2, 3]) }),
      );
    });
  });

  // ── RC3: a failed archive must THROW so service_invoke fails the workflow ──
  // ── BL1: the sweep must report the archive's real numbers and its real reason.
  //
  // These wire the REAL WorkflowArchiveService into a stub lifecycle manager.
  // The mocked-archive tests above cannot catch the defect the reviewer found:
  // a dry run returns archived:0/deleted:0 by definition, so a `matched` derived
  // from those counts is always 0 no matter what the backlog is.
  describe('sweepWorkflowInstances against the real archive (BL1)', () => {
    const DEFINITION_ID = 'core.DemoWorkflow@1.0.0';
    let dataRoot: string;
    let archiveService: WorkflowArchiveService;
    let queryMock: jest.Mock;
    let deleteMock: jest.Mock;

    const makeInstance = (id: string) => ({
      id,
      _id: id,
      workflowDefinitionId: DEFINITION_ID,
      status: 2,
      createTime: new Date('2026-01-05T00:00:00.000Z'),
      completeTime: new Date('2026-01-05T00:05:00.000Z'),
      executionPointers: [] as any[],
    });

    beforeEach(async () => {
      delete process.env.REACTORY_WORKFLOW_ARCHIVE_DAYS;

      dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-sweep-real-'));
      queryMock = jest.fn();
      deleteMock = jest.fn(async (ids: string[]) => (ids || []).length);

      archiveService = new WorkflowArchiveService({
        persistence: {
          queryWorkflowInstances: queryMock,
          deleteWorkflowInstances: deleteMock,
        } as any,
        dataRoot,
      });

      await service.onStartup();
      getMockRunner().getLifecycleManager.mockReturnValue({
        // The real thing: exactly what the production wrapper delegates to.
        archiveExpiredInstances: (input: any) => archiveService.archiveWorkflowInstances(input),
      });
    });

    afterEach(() => {
      // @types/node 10 predates fs.rmSync; remove the tree by hand.
      const remove = (target: string): void => {
        if (!fs.existsSync(target)) return;
        for (const name of fs.readdirSync(target)) {
          const child = path.join(target, name);
          if (fs.lstatSync(child).isDirectory()) remove(child);
          else fs.unlinkSync(child);
        }
        fs.rmdirSync(target);
      };
      try {
        remove(dataRoot);
      } catch {
        /* no-op */
      }
    });

    it('reports the EXACT eligible count for a 67,246-row backlog, once', async () => {
      // A single page, but the provider total says the backlog is 67,246.
      queryMock.mockResolvedValue({ instances: [makeInstance('a')], total: 67246 });

      const result = await service.sweepWorkflowInstances({ olderThanDays: 90, dryRun: true });

      // The structured count is the backlog, not the one-row page...
      expect(result.matched).toBe(67246);
      // ...and it appears EXACTLY ONCE in the message. The old code prefixed its
      // own 'Dry run: 0 ...' in front of the archive's '67246 ...', which is how
      // this bug stayed invisible to a test that only checked a phrase.
      expect(result.message.split('67246').length - 1).toBe(1);
      expect(result.message).not.toContain('0 terminal instance');
      expect(result.message).toMatch(/nothing was written or deleted/i);

      // Still a no-op.
      expect(result.deleted).toBe(0);
      expect(deleteMock).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(dataRoot, 'workflows', 'archive'))).toBe(false);
    });

    it('reports a DONE archive run as matched = archived + deleted', async () => {
      queryMock
        .mockResolvedValueOnce({ instances: [makeInstance('a'), makeInstance('b')], total: 2 })
        .mockResolvedValueOnce({ instances: [], total: 0 });
      deleteMock.mockResolvedValue(2);

      const result = await service.sweepWorkflowInstances({ olderThanDays: 90 });

      expect(result.success).toBe(true);
      expect(result.deleted).toBe(2);
      expect(result.matched).toBe(result.deleted + 0);
      expect(result.message).toContain('Archived and deleted 2');
    });

    it('surfaces the archive MESSAGE when the run is locked, not "were found"', async () => {
      queryMock.mockResolvedValue({ instances: [makeInstance('a')], total: 1 });

      // Hold the run lock exactly as a concurrent run would.
      const lockDir = path.join(dataRoot, 'workflows', 'archive');
      fs.mkdirSync(lockDir, { recursive: true });
      const lockPath = path.join(lockDir, '.archive.lock');
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() }),
      );

      const result = await service.sweepWorkflowInstances({ olderThanDays: 90 });

      expect(result.success).toBe(false);
      // The reason must be the real one: a held lock, named.
      expect(result.message).toContain('.archive.lock');
      expect(result.message).toMatch(/another archive run holds/i);
      // The inversion this fixes: a locked run used to read as "nothing found".
      expect(result.message).not.toContain('were found');
      expect(result.deleted).toBe(0);
    });

    it('reports a verification failure as the failure reason, not as no data', async () => {
      queryMock.mockResolvedValue({ instances: [makeInstance('a')], total: 1 });
      jest
        .spyOn(archiveService as any, 'verifyPart')
        .mockResolvedValue({ ok: false, lines: 0, ids: [], reason: 'corrupted gzip' });

      const result = await service.sweepWorkflowInstances({ olderThanDays: 90 });

      expect(result.success).toBe(false);
      expect(result.message).toMatch(/verification failed|corrupted gzip/i);
      expect(result.message).not.toContain('were found');
      expect(deleteMock).not.toHaveBeenCalled();
    });
  });

  describe('archiveWorkflowInstances (failure contract)', () => {
    const archiveMock = jest.fn();

    beforeEach(async () => {
      await service.onStartup();
      getMockRunner().getLifecycleManager.mockReturnValue({
        archiveExpiredInstances: archiveMock,
      });
    });

    it('throws a typed error when the run reports failure, keeping the result', async () => {
      archiveMock.mockResolvedValue({
        success: false,
        message: 'Workflow archive verification failed',
        archived: 0,
        deleted: 0,
        archivedCount: 0,
        batches: 1,
        hasMore: false,
        stopReason: 'exhausted',
        cutoff: '2024-01-01T00:00:00.000Z',
        archiveRoot: '/tmp/archive',
        bytesWritten: 0,
        durationMs: 1,
        dryRun: false,
        buckets: [],
        logsMoved: 0,
        logsMissing: 0,
        skippedSalvage: 0,
        alreadyArchived: 0,
        rearchived: 0,
      });

      await expect(service.archiveWorkflowInstances({})).rejects.toMatchObject({
        name: 'WorkflowArchiveFailureError',
        result: expect.objectContaining({ success: false }),
      });
    });

    it('returns the result untouched when the run succeeds', async () => {
      const ok = { success: true, message: 'Archived 3', archived: 3, deleted: 3 };
      archiveMock.mockResolvedValue(ok);

      await expect(service.archiveWorkflowInstances({})).resolves.toBe(ok);
    });

    it('throws when there is no lifecycle manager at all', async () => {
      getMockRunner().getLifecycleManager.mockReturnValue(undefined);

      await expect(service.archiveWorkflowInstances({})).rejects.toMatchObject({
        name: 'WorkflowArchiveFailureError',
      });
    });
  });

  // ── #169 item 1: the retention method is role-guarded ────────────────────
  //
  // The GraphQL mutation was guarded; the service METHOD was not, and every
  // workflow reaches it through `service_invoke`. It deletes rows once they are
  // archived, so it must refuse a context that does not hold an archive role —
  // AND the scheduled `core.ArchiveWorkflowRuns@1.0.0` path must still be able
  // to run it. Silently stopping retention is the failure mode these two tests
  // exist to prevent.
  describe('archiveWorkflowInstances authorisation (#169 item 1)', () => {
    const archiveMock = jest.fn();

    beforeEach(async () => {
      await service.onStartup();
      getMockRunner().getLifecycleManager.mockReturnValue({
        archiveExpiredInstances: archiveMock,
      });
      archiveMock.mockReset();
      archiveMock.mockResolvedValue({ success: true, message: 'Archived 0', archived: 0, deleted: 0 });
    });

    it('refuses a context with no archive role, and archives nothing', async () => {
      const plainUserService = new ReactoryWorkflowService({}, {
        ...mockContext,
        user: { id: 'plain-user' },
        hasRole: (role: string) => role === 'USER',
      } as any);

      let thrown: any = null;
      try {
        await plainUserService.archiveWorkflowInstances({});
      } catch (error) {
        thrown = error;
      }
      // `ApiError` is built on an `ExtendableBuiltin(Error)` shim that does not
      // carry the subclass name, so assert the behaviour (an Error, whose message
      // names the method) rather than the constructor name.
      expect(thrown).toBeInstanceOf(Error);
      expect(String(thrown && thrown.message)).toMatch(
        /does not have permissions to execute archiveWorkflowInstances/,
      );
      expect(archiveMock).not.toHaveBeenCalled();
    });

    it('admits every role in WORKFLOW_ARCHIVE_ROLES', async () => {
      for (const role of WORKFLOW_ARCHIVE_ROLES) {
        archiveMock.mockClear();

        const svc = new ReactoryWorkflowService({}, {
          ...mockContext,
          user: { id: `user-${role}` },
          hasRole: (candidate: string) => candidate === role,
        } as any);

        await expect(svc.archiveWorkflowInstances({})).resolves.toBeTruthy();
        expect(archiveMock).toHaveBeenCalledTimes(1);
      }
    });

    it('still runs the scheduled core.ArchiveWorkflowRuns@1.0.0 retention under its scheduled context', async () => {
      // This drives the REAL `archive` step from the REAL YAML definition, so it
      // fails if the guard's role list ever stops admitting the scheduled path.
      //
      // WHAT THIS DOES NOT PROVE (review S2 on #170): a schedule with no `runAs`
      // does NOT simply inherit "the runner's context". The scheduler stamps
      // `userEmail = SYSTEM_USER_EMAIL` and `createWorkflowContext` builds a NEW
      // context (`forUser(email)`, `forPartner(key)`); `hasRole('SYSTEM')` is then
      // evaluated against THAT context's partner. `InitializeSystemUser` grants
      // SYSTEM on the REACTORY_CLIENT_KEY client only, so in production the guard
      // passes only if the scheduled run resolves to that partner. `hasRole` here
      // is a mock and cannot show it: confirm on a deployed host that the first
      // scheduled run reports `success: true` for the `archive` step rather than
      // a permissions refusal.
      const systemContext: any = {
        ...mockContext,
        user: { _id: 'system-user', email: 'system@reactory.net' },
        hasRole: (role: string) => role === 'SYSTEM',
      };
      const scheduledService = new ReactoryWorkflowService({}, systemContext);
      systemContext.getService = () => scheduledService;

      const yamlPath = path.join(
        process.cwd(),
        'src/modules/reactory-core/workflows/ArchiveWorkflowRuns.yaml',
      );
      const parsed = new YamlFlowParser().parseFromFile(yamlPath);
      expect(parsed.errors).toEqual([]);

      const archiveStepDef: any = parsed.workflow.steps.find((step: any) => step.id === 'archive');
      expect(archiveStepDef.type).toBe('service_invoke');
      expect(archiveStepDef.config.service).toBe('core.ReactoryWorkflowService@1.0.0');
      expect(archiveStepDef.config.method).toBe('archiveWorkflowInstances');

      // The definition's documented defaults (pinned by
      // ArchiveWorkflowRuns.definition.test.ts). Passed explicitly because this
      // unit test does not run the engine's input-defaulting step.
      const inputs = { batchSize: 100, maxBatches: 20, dryRun: false, delayBetweenBatchesMs: 2000 };

      const step = new ServiceInvokeStep('archive', archiveStepDef.config, archiveStepDef.inputs);
      const result = await step.execute({
        inputs,
        // `${input.x}` resolves from `workflowInputs` in BaseYamlStep.
        workflowInputs: inputs,
        variables: {},
        env: {},
        stepResults: {},
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        reactoryContext: systemContext,
        workflow: {
          id: 'instance-1',
          nameSpace: 'core',
          name: 'ArchiveWorkflowRuns',
          version: '1.0.0',
          instanceId: 'instance-1',
        },
      } as any);

      expect(result.success).toBe(true);
      // RETENTION RAN. `service_invoke` stringifies params, which is exactly what
      // the service's lenient coercion exists for.
      expect(archiveMock).toHaveBeenCalledTimes(1);
      const passed: any = archiveMock.mock.calls[0][0];
      expect(String(passed.dryRun)).toBe('false');
      expect(String(passed.batchSize)).toBe('100');
    });

    it('fails the same scheduled step, deleting nothing, when the context lacks an archive role', async () => {
      const userContext: any = {
        ...mockContext,
        user: { _id: 'u1' },
        hasRole: (role: string) => role === 'USER',
      };
      const userService = new ReactoryWorkflowService({}, userContext);
      userContext.getService = () => userService;

      const step = new ServiceInvokeStep('archive', {
        service: 'core.ReactoryWorkflowService@1.0.0',
        method: 'archiveWorkflowInstances',
        params: { dryRun: 'false' },
      });

      const result = await step.execute({
        inputs: {},
        variables: {},
        env: {},
        stepResults: {},
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        reactoryContext: userContext,
        workflow: { id: 'i', nameSpace: 'core', name: 'ArchiveWorkflowRuns', version: '1.0.0', instanceId: 'i' },
      } as any);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/does not have permissions/);
      expect(archiveMock).not.toHaveBeenCalled();
    });
  });

  describe('getWorkflowWithId', () => {
    beforeEach(async () => {
      await service.onStartup();
      // Setup the mock to return a workflow
      getMockRunner().getWorkflowWithId.mockReturnValue({
        id: 'core.TestWorkflow@1.0.0',
        name: 'TestWorkflow',
        nameSpace: 'core',
        version: '1.0.0',
        description: 'Test workflow'
      });
    });

    it('should return workflow by ID', async () => {
      const workflow = await service.getWorkflowWithId('core.TestWorkflow@1.0.0');

      expect(workflow).toHaveProperty('id', 'core.TestWorkflow@1.0.0');
      expect(workflow).toHaveProperty('name', 'TestWorkflow');
      expect(workflow).toHaveProperty('nameSpace', 'core');
      expect(workflow).toHaveProperty('instances');
      expect(workflow).toHaveProperty('statistics');
      expect(getMockRunner().getWorkflowWithId).toHaveBeenCalledWith('core.TestWorkflow@1.0.0');
    });

    it('should include instances and statistics', async () => {
      const mockInstances = [
        { id: 'inst1', status: 'COMPLETED', workflowId: 'core.TestWorkflow@1.0.0', workflowName: 'TestWorkflow', nameSpace: 'core' },
        { id: 'inst2', status: 'COMPLETED', workflowId: 'core.TestWorkflow@1.0.0', workflowName: 'TestWorkflow', nameSpace: 'core' },
        { id: 'inst3', status: 'FAILED', workflowId: 'core.TestWorkflow@1.0.0', workflowName: 'TestWorkflow', nameSpace: 'core' }
      ];
      
      // Set up the lifecycle manager to return instances for the specific workflow ID
      const lifecycleManager = getMockRunner().getLifecycleManager();
      lifecycleManager.getInstancesByWorkflowId.mockReturnValue(mockInstances);

      const workflow = await service.getWorkflowWithId('core.TestWorkflow@1.0.0');

      expect(workflow.statistics.totalExecutions).toBe(3);
      expect(workflow.statistics.successfulExecutions).toBe(2);
      expect(workflow.statistics.failedExecutions).toBe(1);
      expect(lifecycleManager.getInstancesByWorkflowId).toHaveBeenCalledWith('core.TestWorkflow@1.0.0');
    });

    it('should throw error for non-existent workflow', async () => {
      getMockRunner().getWorkflowWithId.mockReturnValue(null);

      await expect(service.getWorkflowWithId('non.ExistentWorkflow@1.0.0'))
        .rejects.toThrow('Workflow with ID non.ExistentWorkflow@1.0.0 not found');
    });
  });

  describe('getWorkflowInstances', () => {
    beforeEach(async () => {
      await service.onStartup();
      const mockInstances = [
        { id: 'instance1', workflowId: 'workflow1' },
        { id: 'instance2', workflowId: 'workflow2' }
      ];
      getMockRunner().getLifecycleManager().getAllWorkflowInstances.mockReturnValue(mockInstances);
    });

    it('should return paginated workflow instances', async () => {
      const result = await service.getWorkflowInstances(undefined, { page: 1, limit: 10 });

      expect(result).toHaveProperty('instances');
      expect(result).toHaveProperty('pagination');
      const lifecycleManager = getMockRunner().getLifecycleManager();
      expect(lifecycleManager.getAllWorkflowInstances).toHaveBeenCalled();
    });

    it('should apply filters to instances', async () => {
      const filter: IInstanceFilterInput = {
        name: 'TestWorkflow',
        status: 'running'
      };
      await service.getWorkflowInstances(filter);

      const lifecycleManager = getMockRunner().getLifecycleManager();
      expect(lifecycleManager.getAllWorkflowInstances).toHaveBeenCalled();
    });
  });

  describe('getWorkflowInstance', () => {
    beforeEach(async () => {
      await service.onStartup();
      // The service resolves instances through the lifecycle manager
      // (workflowRunner.getLifecycleManager().getWorkflowInstance), not off the
      // runner — stubbing the runner had no effect.
      getMockRunner().getLifecycleManager().getWorkflowInstance.mockReturnValue({
        id: 'instance-123',
        workflowId: 'workflow-1',
        status: 'running'
      });
    });

    it('should return a specific workflow instance', async () => {
      const instance = await service.getWorkflowInstance('instance-123');

      expect(instance).toHaveProperty('id', 'instance-123');
      expect(getMockRunner().getLifecycleManager().getWorkflowInstance)
        .toHaveBeenCalledWith('instance-123');
    });

    it('should throw error for non-existent instance', async () => {
      getMockRunner().getLifecycleManager().getWorkflowInstance.mockReturnValue(null);

      await expect(service.getWorkflowInstance('non-existent'))
        .rejects.toThrow('Workflow instance non-existent not found');
    });
  });

  describe('startWorkflow', () => {
    beforeEach(async () => {
      await service.onStartup();
      // The service checks access on the registry entry the runner will start,
      // so the target must be registered (an unregistered target is open to
      // workflow administrators only).
      getMockRunner().getRegisteredWorkflows.mockReturnValue([
        { nameSpace: 'core', name: 'TestWorkflow', version: '1.0.0', category: 'workflow' },
      ]);
    });

    it('should start a workflow successfully', async () => {
      const result = await service.startWorkflow('core.TestWorkflow@1.0.0', {
        input: { testData: 'value' }
      });

      // startWorkflow resolves an IWorkflowInstance, whose identifier is `id`.
      expect(result).toHaveProperty('id');
      // The version is taken with lastIndexOf('@'), so "core.TestWorkflow@1.0.0"
      // yields version "1.0.0" and the full id is passed through to the runner.
      expect(getMockRunner().startWorkflow).toHaveBeenCalledWith(
        'core.TestWorkflow@1.0.0',
        '1.0.0',
        expect.anything(),
        expect.anything(),
        undefined,
        { kind: 'manual' }
      );
    });
  });

  describe('pauseWorkflowInstance', () => {
    beforeEach(async () => {
      await service.onStartup();
      mockRunnerInstance.pauseWorkflowInstance.mockResolvedValue(undefined);
    });

    it('should pause a workflow instance successfully', async () => {
      const result = await service.pauseWorkflowInstance('instance-123');

      expect(result.success).toBe(true);
      expect(result.message).toContain('paused successfully');
      expect(mockRunnerInstance.pauseWorkflowInstance).toHaveBeenCalledWith('instance-123');
    });

    it('should handle pause errors', async () => {
      mockRunnerInstance.pauseWorkflowInstance.mockRejectedValue(new Error('Pause failed'));

      const result = await service.pauseWorkflowInstance('instance-123');

      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to pause');
    });
  });

  describe('resumeWorkflowInstance', () => {
    beforeEach(async () => {
      await service.onStartup();
      mockRunnerInstance.resumeWorkflowInstance.mockResolvedValue(undefined);
    });

    it('should resume a workflow instance successfully', async () => {
      const result = await service.resumeWorkflowInstance('instance-123');

      expect(result.success).toBe(true);
      expect(result.message).toContain('resumed successfully');
      expect(mockRunnerInstance.resumeWorkflowInstance).toHaveBeenCalledWith('instance-123');
    });

    it('should handle resume errors', async () => {
      mockRunnerInstance.resumeWorkflowInstance.mockRejectedValue(new Error('Resume failed'));

      const result = await service.resumeWorkflowInstance('instance-123');

      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to resume');
    });
  });

  describe('cancelWorkflowInstance', () => {
    beforeEach(async () => {
      await service.onStartup();
      mockRunnerInstance.cancelWorkflowInstance.mockResolvedValue(undefined);
    });

    it('should cancel a workflow instance successfully', async () => {
      const result = await service.cancelWorkflowInstance('instance-123');

      expect(result.success).toBe(true);
      expect(result.message).toContain('cancelled successfully');
      expect(mockRunnerInstance.cancelWorkflowInstance).toHaveBeenCalledWith('instance-123');
    });

    it('should handle cancel errors', async () => {
      mockRunnerInstance.cancelWorkflowInstance.mockRejectedValue(new Error('Cancel failed'));

      const result = await service.cancelWorkflowInstance('instance-123');

      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to cancel');
    });
  });

  describe('Workflow Schedules', () => {
    let mockScheduler: any;

    beforeEach(async () => {
      await service.onStartup();
      mockScheduler = getMockRunner().getScheduler();
      // The schedule the change operations act on: a platform (file) schedule,
      // which the caller (a workflow admin) may change.
      mockScheduler.getSchedule.mockReturnValue({
        config: { id: 'schedule-123', name: 'Nightly', workflow: { id: 'core.Nightly@1.0.0' }, schedule: { cron: '0 0 * * *', enabled: true } },
        task: null, runCount: 0, errorCount: 0, isRunning: false, source: 'file',
      });
    });

    describe('getWorkflowSchedules', () => {
      it('should return paginated schedules', async () => {
        // The real contract is getSchedules(): Map<string, IScheduledWorkflow>
        // (Scheduler.ts:763) and the service maps [key, value] entries. Feeding it
        // a plain array of objects made every entry resolve to undefined, so the
        // page came back empty - which is why this asserted 2 and received 0.
        const mockSchedules = new Map<string, any>([
          ['schedule1', { config: { id: 'schedule1', name: 'Schedule 1' } }],
          ['schedule2', { config: { id: 'schedule2', name: 'Schedule 2' } }],
        ]);
        mockScheduler.getSchedules.mockReturnValue(mockSchedules);

        const result = await service.getWorkflowSchedules({ page: 1, limit: 10 });

        expect(result).toHaveProperty('schedules');
        expect(result).toHaveProperty('pagination');
        expect(result.pagination.total).toBe(2);
        // The entries survived the tuple mapping instead of being dropped.
        expect(result.schedules).toHaveLength(2);
        expect(result.schedules.map((s: any) => s.id)).toEqual(['schedule1', 'schedule2']);
      });
    });

    describe('getWorkflowSchedule', () => {
      it('should return a specific schedule', async () => {
        const mockSchedule = { id: 'schedule-123', name: 'Test Schedule' };
        mockScheduler.getSchedule.mockResolvedValue(mockSchedule);

        const result = await service.getWorkflowSchedule('schedule-123');

        expect(result).toEqual(mockSchedule);
        expect(mockScheduler.getSchedule).toHaveBeenCalledWith('schedule-123');
      });

      it('should throw error for non-existent schedule', async () => {
        mockScheduler.getSchedule.mockResolvedValue(null);

        await expect(service.getWorkflowSchedule('non-existent'))
          .rejects.toThrow('Workflow schedule non-existent not found');
      });
    });

    describe('createWorkflowSchedule', () => {
      it('should create a new schedule', async () => {
        // IScheduleConfigInput nests the workflow and schedule descriptors; the
        // flat workflowName/cronExpression shape this used predates that, and the
        // service threw reading `config.workflow.nameSpace`.
        const config: IScheduleConfigInput = {
          name: 'TestWorkflow hourly',
          workflow: { id: 'TestWorkflow', version: '1.0.0', nameSpace: 'core' },
          schedule: { cron: '0 * * * *', timezone: 'UTC', enabled: true },
        } as unknown as IScheduleConfigInput;

        // createSchedule resolves IScheduledWorkflow — the config nested under
        // `config`, with runtime counters alongside.
        const mockSchedule = {
          config: { id: 'new-schedule', ...config },
          task: null, runCount: 0, errorCount: 0, isRunning: false,
        };
        mockScheduler.createSchedule.mockResolvedValue(mockSchedule);

        // createWorkflowSchedule awaits getWorkflowRunner(); this used to be
        // written as a try/catch asserting it threw, with a note calling the
        // missing await a bug. The await is there, so assert it succeeds.
        const result = await service.createWorkflowSchedule(config);

        expect(mockScheduler.createSchedule).toHaveBeenCalled();
        expect(result).toMatchObject({ id: 'new-schedule', runCount: 0, errorCount: 0 });
      });
    });

    describe('updateWorkflowSchedule', () => {
      it('should update an existing schedule', async () => {
        const updates: IUpdateScheduleInput = {
          schedule: { cron: '0 0 * * *', enabled: false },
        } as unknown as IUpdateScheduleInput;

        const mockSchedule = {
          config: { id: 'schedule-123', ...updates },
          task: null, runCount: 0, errorCount: 0, isRunning: false,
        };
        mockScheduler.updateScheduleConfig.mockResolvedValue(mockSchedule);

        // The service flattens IScheduledWorkflow into the config plus its
        // runtime counters, so compare against that projection.
        const result = await service.updateWorkflowSchedule('schedule-123', updates);

        expect(result).toMatchObject({ id: 'schedule-123', runCount: 0, errorCount: 0 });
        expect(mockScheduler.updateScheduleConfig).toHaveBeenCalledWith(
          'schedule-123',
          expect.objectContaining(updates)
        );
      });
    });

    describe('deleteWorkflowSchedule', () => {
      it('should delete a schedule successfully', async () => {
        mockScheduler.removeSchedule.mockResolvedValue(undefined);

        const result = await service.deleteWorkflowSchedule('schedule-123');

        expect(result.success).toBe(true);
        expect(result.message).toContain('deleted successfully');
        expect(mockScheduler.removeSchedule).toHaveBeenCalledWith('schedule-123');
      });

      it('should handle delete errors', async () => {
        mockScheduler.removeSchedule.mockRejectedValue(new Error('Delete failed'));

        const result = await service.deleteWorkflowSchedule('schedule-123');

        expect(result.success).toBe(false);
        expect(result.message).toContain('Failed to delete');
      });
    });

    describe('startSchedule', () => {
      it('should start a schedule successfully', async () => {
        mockScheduler.startSchedule.mockResolvedValue(undefined);

        const result = await service.startSchedule('schedule-123');

        expect(result.success).toBe(true);
        expect(result.message).toContain('started successfully');
        expect(mockScheduler.startSchedule).toHaveBeenCalledWith('schedule-123');
      });
    });

    describe('stopSchedule', () => {
      it('should stop a schedule successfully', async () => {
        mockScheduler.stopSchedule.mockResolvedValue(undefined);

        const result = await service.stopSchedule('schedule-123');

        expect(result.success).toBe(true);
        expect(result.message).toContain('stopped successfully');
        expect(mockScheduler.stopSchedule).toHaveBeenCalledWith('schedule-123');
      });
    });

    describe('reloadSchedules', () => {
      it('should reload schedules successfully', async () => {
        mockScheduler.reloadSchedules.mockResolvedValue(undefined);

        const result = await service.reloadSchedules();

        expect(result.success).toBe(true);
        expect(result.message).toContain('reloaded successfully');
        expect(mockScheduler.reloadSchedules).toHaveBeenCalled();
      });
    });

    describe('getWorkflowSchedulesForWorkflowId', () => {
      it('should return schedules for a specific workflow ID', async () => {
        // getSchedulesForWorkflow resolves IScheduledWorkflow[]: the schedule
        // config nested under `config`, with runtime counters alongside. The
        // fixtures used to be flat, so the service threw reading
        // `schedule.config.schedule`.
        const scheduledWorkflow = (id: string) => ({
          config: {
            id,
            name: id,
            workflow: { id: 'TestWorkflow', version: '1.0.0', nameSpace: 'core' },
            schedule: { cron: '0 * * * *', timezone: 'UTC', enabled: true },
          },
          task: null,
          runCount: 0,
          errorCount: 0,
          isRunning: false,
        });
        const mockSchedules = [scheduledWorkflow('schedule1'), scheduledWorkflow('schedule2')];
        mockScheduler.getSchedulesForWorkflow.mockReturnValue(mockSchedules);

        const result = await service.getWorkflowSchedulesForWorkflowId('core.TestWorkflow@1.0.0');

        expect(result).toHaveLength(2);
        expect(mockScheduler.getSchedulesForWorkflow).toHaveBeenCalledWith('core.TestWorkflow@1.0.0');
      });

      it('should return empty array when no schedules match', async () => {
        mockScheduler.getSchedulesForWorkflow.mockReturnValue([]);

        const result = await service.getWorkflowSchedulesForWorkflowId('core.NonExistent@1.0.0');

        expect(result).toHaveLength(0);
      });
    });

    describe('filterSchedulesByWorkflowProperties', () => {
      it('should filter schedules by namespace', async () => {
        const mockSchedules = [
          { id: 'schedule1', workflowId: 'core.Workflow1@1.0.0' },
          { id: 'schedule2', workflowId: 'core.Workflow2@1.0.0' }
        ];
        mockScheduler.filterSchedulesByWorkflowProperties.mockReturnValue(mockSchedules);

        const result = await service.filterSchedulesByWorkflowProperties('core');

        expect(result.schedules).toHaveLength(2);
        expect(result.filter.nameSpace).toBe('core');
        expect(mockScheduler.filterSchedulesByWorkflowProperties).toHaveBeenCalledWith(
          'core',
          undefined,
          undefined
        );
      });

      it('should filter schedules by name', async () => {
        const mockSchedules = [
          { id: 'schedule1', workflowId: 'core.TestWorkflow@1.0.0' },
          { id: 'schedule2', workflowId: 'admin.TestWorkflow@1.0.0' }
        ];
        mockScheduler.filterSchedulesByWorkflowProperties.mockReturnValue(mockSchedules);

        const result = await service.filterSchedulesByWorkflowProperties(undefined, 'TestWorkflow');

        expect(result.schedules).toHaveLength(2);
        expect(result.filter.name).toBe('TestWorkflow');
      });

      it('should filter schedules by version', async () => {
        const mockSchedules = [
          { id: 'schedule1', workflowId: 'core.Workflow1@1.0.0' },
          { id: 'schedule2', workflowId: 'core.Workflow2@1.0.0' }
        ];
        mockScheduler.filterSchedulesByWorkflowProperties.mockReturnValue(mockSchedules);

        const result = await service.filterSchedulesByWorkflowProperties(undefined, undefined, '1.0.0');

        expect(result.schedules).toHaveLength(2);
        expect(result.filter.version).toBe('1.0.0');
      });

      it('should filter by all properties with pagination', async () => {
        const mockSchedules = Array.from({ length: 25 }, (_, i) => ({
          id: `schedule${i}`,
          workflowId: 'core.TestWorkflow@1.0.0'
        }));
        mockScheduler.filterSchedulesByWorkflowProperties.mockReturnValue(mockSchedules);

        const result = await service.filterSchedulesByWorkflowProperties(
          'core',
          'TestWorkflow',
          '1.0.0',
          { page: 2, limit: 10 }
        );

        expect(result.schedules).toHaveLength(10);
        expect(result.pagination.page).toBe(2);
        expect(result.pagination.total).toBe(25);
        expect(result.pagination.pages).toBe(3);
        expect(mockScheduler.filterSchedulesByWorkflowProperties).toHaveBeenCalledWith(
          'core',
          'TestWorkflow',
          '1.0.0'
        );
      });

      it('should return empty results when no matches', async () => {
        mockScheduler.filterSchedulesByWorkflowProperties.mockReturnValue([]);

        const result = await service.filterSchedulesByWorkflowProperties('nonexistent');

        expect(result.schedules).toHaveLength(0);
        expect(result.pagination.total).toBe(0);
      });
    });
  });

  describe('getWorkflowAuditLog', () => {
    beforeEach(async () => {
      await service.onStartup();
    });

    it('should return empty audit log structure', async () => {
      const result = await service.getWorkflowAuditLog();

      expect(result).toHaveProperty('entries');
      expect(result).toHaveProperty('pagination');
      expect(result.entries).toEqual([]);
    });

    it('should apply pagination to audit log', async () => {
      const result = await service.getWorkflowAuditLog(undefined, { page: 2, limit: 20 });

      expect(result.pagination.page).toBe(2);
      expect(result.pagination.limit).toBe(20);
    });
  });

  describe('Legacy Support', () => {
    beforeEach(async () => {
      await service.onStartup();
    });

    describe('getWorkflowStatus', () => {
      // Resolves IWorkflowStatusResponse. This used to expect `{ name, result }`
      // from a getWorkflowStats() call — an older shape the method no longer
      // returns and a call it no longer makes.
      it('should return the status response for a registered workflow', async () => {
        mockRunnerInstance.getWorkflowWithId.mockReturnValue({
          nameSpace: 'core', name: 'TestWorkflow', version: '1.0.0',
          errors: [], dependencies: ['core.Other@1.0.0'],
        });

        const result = await service.getWorkflowStatus('TestWorkflow');

        expect(result).toHaveProperty('status');
        expect(result).toHaveProperty('statistics');
        expect(result.dependencies).toEqual(['core.Other@1.0.0']);
        expect(mockRunnerInstance.getWorkflowWithId).toHaveBeenCalledWith('TestWorkflow');
      });

      it('should report an unregistered workflow as INACTIVE rather than throwing', async () => {
        // getWorkflowWithId returns null for an unknown id; the method used to
        // dereference it and throw "Cannot read properties of null".
        mockRunnerInstance.getWorkflowWithId.mockReturnValue(null);

        const result = await service.getWorkflowStatus('core.NotRegistered@1.0.0');

        expect(result.status).toBe('INACTIVE');
        expect(result.dependencies).toEqual([]);
        expect(result.errors).toEqual([]);
      });
    });

    describe('startWorkflowLegacy', () => {
      beforeEach(() => {
        // Access is checked on the registry entry the runner matches by name.
        mockRunnerInstance.getRegisteredWorkflows.mockReturnValue([
          { nameSpace: 'core', name: 'TestWorkflow', version: '1.0.0', category: 'workflow' },
        ]);
      });

      it('should start workflow using legacy method', async () => {
        mockRunnerInstance.startWorkflow.mockResolvedValue({ instanceId: 'test-instance-123' });
        
        const result = await service.startWorkflowLegacy('TestWorkflow', {
          input: { testData: 'value' }
        });

        expect(result).toBe(true);
        expect(mockRunnerInstance.startWorkflow).toHaveBeenCalled();
      });

      it('should return false on error', async () => {
        mockRunnerInstance.startWorkflow.mockRejectedValue(new Error('Start failed'));

        const result = await service.startWorkflowLegacy('TestWorkflow', { input: {} });

        expect(result).toBe(false);
      });
    });
  });

  describe('Error Handling', () => {
    beforeEach(async () => {
      await service.onStartup();
    });

    it('should handle errors in getSystemStatus', async () => {
      getMockRunner().getLifecycleManager.mockReturnValue(null);

      const status = await service.getSystemStatus();

      expect(status.lifecycle.totalWorkflows).toBe(0);
    });

    it('should handle errors in getWorkflowSchedules', async () => {
      const mockScheduler = getMockRunner().getScheduler();
      mockScheduler.getSchedules.mockImplementation(() => {
        throw new Error('Scheduler error');
      });

      await expect(service.getWorkflowSchedules()).rejects.toThrow('Scheduler error');
      expect(mockContext.log).toHaveBeenCalledWith(
        'Error getting workflow schedules',
        expect.any(Object),
        'error'
      );
    });

    it('should handle errors in getWorkflowSchedulesForWorkflowId', async () => {
      const mockScheduler = getMockRunner().getScheduler();
      mockScheduler.getSchedulesForWorkflow.mockImplementation(() => {
        throw new Error('Filter error');
      });

      await expect(service.getWorkflowSchedulesForWorkflowId('core.Test@1.0.0'))
        .rejects.toThrow('Filter error');
      expect(mockContext.log).toHaveBeenCalledWith(
        'Error getting schedules for workflow',
        expect.any(Object),
        'error'
      );
    });

    it('should handle errors in filterSchedulesByWorkflowProperties', async () => {
      const mockScheduler = getMockRunner().getScheduler();
      mockScheduler.filterSchedulesByWorkflowProperties.mockImplementation(() => {
        throw new Error('Filter error');
      });

      await expect(service.filterSchedulesByWorkflowProperties('core'))
        .rejects.toThrow('Filter error');
      expect(mockContext.log).toHaveBeenCalledWith(
        'Error filtering schedules by workflow properties',
        expect.any(Object),
        'error'
      );
    });
  });

  describe('Workflow History Management', () => {
    let mockLifecycleManager: any;

    beforeEach(async () => {
      await service.onStartup();
      mockLifecycleManager = getMockRunner().getLifecycleManager();
      
      // Add mock methods for history management
      mockLifecycleManager.deleteWorkflowHistory = jest.fn();
      mockLifecycleManager.deleteWorkflowHistoryBatch = jest.fn();
      mockLifecycleManager.clearWorkflowHistory = jest.fn();
      mockLifecycleManager.getWorkflowHistory = jest.fn();
      mockLifecycleManager.getWorkflowHistoryById = jest.fn();
      mockLifecycleManager.getWorkflowHistoryByDefinitionId = jest.fn();
      mockLifecycleManager.getWorkflowHistoryByStatus = jest.fn();
      mockLifecycleManager.getWorkflowExecutionStats = jest.fn();
      mockLifecycleManager.searchWorkflowHistory = jest.fn();
      mockLifecycleManager.getRecentWorkflowExecutions = jest.fn();
    });

    describe('deleteWorkflowHistory', () => {
      // History is deleted only for a run that can be read and that the caller
      // may control: each id reads as a run of the caller's client.
      beforeEach(() => {
        mockLifecycleManager.getWorkflowHistoryById.mockImplementation(async (id: string) => ({
          id, workflowDefinitionId: 'core.Sample@1.0.0', tenantId: 'test-client',
          data: { __identity: { userId: 'another-user', partnerKey: 'test-client' } },
        }));
      });

      it('should delete a single workflow history item successfully', async () => {
        mockLifecycleManager.deleteWorkflowHistory.mockResolvedValue({
          success: true,
          deletedCount: 1,
          message: 'Successfully deleted'
        });

        const result = await service.deleteWorkflowHistory('test-instance-123');

        expect(result.success).toBe(true);
        expect(result.message).toContain('Successfully deleted');
        expect(result.data?.deletedCount).toBe(1);
        expect(mockLifecycleManager.deleteWorkflowHistory).toHaveBeenCalledWith('test-instance-123');
      });

      it('should return failure result when instance not found', async () => {
        mockLifecycleManager.deleteWorkflowHistory.mockResolvedValue({
          success: false,
          deletedCount: 0,
          message: 'Instance not found'
        });

        const result = await service.deleteWorkflowHistory('non-existent');

        expect(result.success).toBe(false);
        expect(result.message).toContain('Instance not found');
      });

      it('should handle errors gracefully', async () => {
        mockLifecycleManager.deleteWorkflowHistory.mockRejectedValue(new Error('Database error'));

        const result = await service.deleteWorkflowHistory('test-instance');

        expect(result.success).toBe(false);
        expect(result.message).toContain('Failed to delete');
        expect(mockContext.log).toHaveBeenCalledWith(
          'Error deleting workflow history',
          expect.any(Object),
          'error'
        );
      });
    });

    describe('deleteWorkflowHistoryBatch', () => {
      // History is deleted only for a run that can be read and that the caller
      // may control: each id reads as a run of the caller's client.
      beforeEach(() => {
        mockLifecycleManager.getWorkflowHistoryById.mockImplementation(async (id: string) => ({
          id, workflowDefinitionId: 'core.Sample@1.0.0', tenantId: 'test-client',
          data: { __identity: { userId: 'another-user', partnerKey: 'test-client' } },
        }));
      });

      it('should delete multiple workflow history items successfully', async () => {
        mockLifecycleManager.deleteWorkflowHistoryBatch.mockResolvedValue({
          success: true,
          deletedCount: 5,
          message: 'Successfully deleted 5 instances'
        });

        const instanceIds = ['id-1', 'id-2', 'id-3', 'id-4', 'id-5'];
        const result = await service.deleteWorkflowHistoryBatch(instanceIds);

        expect(result.success).toBe(true);
        expect(result.data?.deletedCount).toBe(5);
        expect(mockLifecycleManager.deleteWorkflowHistoryBatch).toHaveBeenCalledWith(instanceIds);
      });

      it('should return failure when no IDs provided', async () => {
        mockLifecycleManager.deleteWorkflowHistoryBatch.mockResolvedValue({
          success: false,
          deletedCount: 0,
          message: 'No instance IDs provided'
        });

        const result = await service.deleteWorkflowHistoryBatch([]);

        expect(result.success).toBe(false);
        expect(result.message).toContain('No instance IDs provided');
      });

      it('should handle errors gracefully', async () => {
        mockLifecycleManager.deleteWorkflowHistoryBatch.mockRejectedValue(new Error('Connection error'));

        const result = await service.deleteWorkflowHistoryBatch(['id-1', 'id-2']);

        expect(result.success).toBe(false);
        expect(result.message).toContain('Failed to delete');
        expect(mockContext.log).toHaveBeenCalledWith(
          'Error deleting workflow history batch',
          expect.any(Object),
          'error'
        );
      });
    });

    describe('clearWorkflowHistory', () => {
      it('should clear all history for a workflow definition', async () => {
        mockLifecycleManager.clearWorkflowHistory.mockResolvedValue({
          success: true,
          deletedCount: 100,
          message: 'Successfully cleared 100 instances'
        });

        const result = await service.clearWorkflowHistory('core.CleanCacheWorkflow@1.0.0');

        expect(result.success).toBe(true);
        expect(result.data?.deletedCount).toBe(100);
        // Only the runs in the caller's list scope are cleared.
        expect(mockLifecycleManager.clearWorkflowHistory).toHaveBeenCalledWith('core.CleanCacheWorkflow@1.0.0', { scope: { tenantId: 'test-client' } });
      });

      it('should handle empty results when no history exists', async () => {
        mockLifecycleManager.clearWorkflowHistory.mockResolvedValue({
          success: true,
          deletedCount: 0,
          message: 'No history to clear'
        });

        const result = await service.clearWorkflowHistory('core.NonExistent@1.0.0');

        expect(result.success).toBe(true);
        expect(result.data?.deletedCount).toBe(0);
      });

      it('should handle errors gracefully', async () => {
        mockLifecycleManager.clearWorkflowHistory.mockRejectedValue(new Error('Permission denied'));

        const result = await service.clearWorkflowHistory('core.TestWorkflow@1.0.0');

        expect(result.success).toBe(false);
        expect(result.message).toContain('Failed to clear');
        expect(mockContext.log).toHaveBeenCalledWith(
          'Error clearing workflow history',
          expect.any(Object),
          'error'
        );
      });
    });

    describe('getWorkflowHistory', () => {
      it('should return paginated workflow history', async () => {
        const mockHistory = {
          instances: [
            { id: 'inst-1', workflowDefinitionId: 'core.Test@1.0.0', status: 2 },
            { id: 'inst-2', workflowDefinitionId: 'core.Test@1.0.0', status: 2 }
          ],
          pagination: { page: 1, pages: 1, limit: 10, total: 2 }
        };
        mockLifecycleManager.getWorkflowHistory.mockResolvedValue(mockHistory);

        const result = await service.getWorkflowHistory(
          { workflowDefinitionId: 'core.Test@1.0.0' },
          { page: 1, limit: 10 }
        );

        expect(result).toEqual(mockHistory);
        expect(mockLifecycleManager.getWorkflowHistory).toHaveBeenCalledWith(
          { workflowDefinitionId: 'core.Test@1.0.0' },
          { page: 1, limit: 10 },
          // A workflow administrator: the caller's client, every initiator.
          { tenantId: 'test-client' }
        );
      });
    });

    describe('getWorkflowExecutionStats', () => {
      it('should return execution statistics', async () => {
        const mockStats = {
          total: 100,
          pending: 5,
          runnable: 10,
          complete: 75,
          terminated: 10,
          suspended: 0,
          byWorkflowDefinition: [
            { workflowDefinitionId: 'core.Test@1.0.0', total: 50, complete: 45, terminated: 5 }
          ]
        };
        mockLifecycleManager.getWorkflowExecutionStats.mockResolvedValue(mockStats);

        const result = await service.getWorkflowExecutionStats();

        expect(result).toEqual(mockStats);
        expect(mockLifecycleManager.getWorkflowExecutionStats).toHaveBeenCalled();
      });
    });

    describe('getRecentWorkflowExecutions', () => {
      it('should return recent workflow executions', async () => {
        const mockRecent = [
          { id: 'inst-1', workflowDefinitionId: 'core.Test@1.0.0', createTime: new Date() },
          { id: 'inst-2', workflowDefinitionId: 'core.Test@1.0.0', createTime: new Date() }
        ];
        mockLifecycleManager.getRecentWorkflowExecutions.mockResolvedValue(mockRecent);

        const result = await service.getRecentWorkflowExecutions(10);

        expect(result).toEqual(mockRecent);
        expect(mockLifecycleManager.getRecentWorkflowExecutions).toHaveBeenCalledWith(10, { tenantId: 'test-client' });
      });

      it('should use default limit when not provided', async () => {
        mockLifecycleManager.getRecentWorkflowExecutions.mockResolvedValue([]);

        await service.getRecentWorkflowExecutions();

        expect(mockLifecycleManager.getRecentWorkflowExecutions).toHaveBeenCalledWith(10, { tenantId: 'test-client' });
      });
    });
  });

  // ─── saveWorkflowDefinition: JSON string vs native object serialization ───

  describe('saveWorkflowDefinition', () => {
    let tmpDir: string;
    const originalEnv = process.env;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reactory-wf-test-'));
      process.env = { ...originalEnv, REACTORY_DATA: tmpDir };

      jest.spyOn(service, 'validateWorkflowDefinition').mockResolvedValue({ isValid: true });
      jest.spyOn(service, 'getWorkflowYamlDefinition').mockResolvedValue({
        nameSpace: 'test', name: 'TestWF', version: '1.0.0',
        steps: [], loadStatus: 'SUCCESS' as any,
      });

      mockRunnerInstance.getWorkflowByName.mockReturnValue(null);
      mockRunnerInstance.registerWorkflow = jest.fn();
    });

    afterEach(() => {
      process.env = originalEnv;
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* no-op */ }
    });

    const yamlFilePath = (base: string) =>
      path.join(base, 'workflows', 'catalog', 'test', 'TestWF', '1.0.0', 'TestWF.yaml');

    it('writes config, inputs, and variables as YAML objects when client sends JSON-stringified values', async () => {
      const configObj  = { url: 'https://example.com', method: 'GET', headers: { Accept: 'application/json' } };
      const inputsObj  = { prompt: 'hello', maxTokens: 100 };
      const variablesObj = { patterns: ['AGENTS.md', 'CLAUDE.md'] };

      await service.saveWorkflowDefinition({
        nameSpace: 'test',
        name: 'TestWF',
        version: '1.0.0',
        description: 'test',
        variables: JSON.stringify(variablesObj) as any,
        steps: [{
          id: 'step1',
          type: 'api_call',
          config: JSON.stringify(configObj) as any,
          inputs: JSON.stringify(inputsObj) as any,
        }],
      });

      const written = yaml.load(fs.readFileSync(yamlFilePath(tmpDir), 'utf8')) as any;

      expect(typeof written.variables).toBe('object');
      expect(written.variables.patterns).toEqual(['AGENTS.md', 'CLAUDE.md']);

      const step = written.steps[0];
      expect(typeof step.config).toBe('object');
      expect(step.config.url).toBe('https://example.com');
      expect(step.config.method).toBe('GET');

      expect(typeof step.inputs).toBe('object');
      expect(step.inputs.prompt).toBe('hello');
      expect(step.inputs.maxTokens).toBe(100);
    });

    it('writes config, inputs, and variables as YAML objects when given native objects', async () => {
      const configObj    = { url: 'https://example.com', method: 'POST' };
      const variablesObj = { retryCount: 3 };

      await service.saveWorkflowDefinition({
        nameSpace: 'test',
        name: 'TestWF',
        version: '1.0.0',
        variables: variablesObj,
        steps: [{ id: 'step1', type: 'api_call', config: configObj }],
      });

      const written = yaml.load(fs.readFileSync(yamlFilePath(tmpDir), 'utf8')) as any;

      expect(typeof written.variables).toBe('object');
      expect(written.variables.retryCount).toBe(3);

      expect(typeof written.steps[0].config).toBe('object');
      expect(written.steps[0].config.method).toBe('POST');
    });

    it('does not produce a JSON-string literal in the written YAML', async () => {
      const configObj = { url: 'https://example.com' };

      await service.saveWorkflowDefinition({
        nameSpace: 'test',
        name: 'TestWF',
        version: '1.0.0',
        steps: [{ id: 'step1', type: 'api_call', config: JSON.stringify(configObj) as any }],
      });

      const rawYaml = fs.readFileSync(yamlFilePath(tmpDir), 'utf8');

      // The raw YAML text must NOT contain a JSON object literal as a string value
      expect(rawYaml).not.toMatch(/config:\s+['"]?\{.*"url"/);
      // It should instead contain a proper YAML mapping key
      expect(rawYaml).toMatch(/url:/);
    });

    it('keeps a step retryPolicy (native object or JSON string) when saving', async () => {
      // retryPolicy used to be missing from the step whitelist, so every save dropped it
      // and the step fell back to the engine default of 4 attempts 60 s apart.
      await service.saveWorkflowDefinition({
        nameSpace: 'test',
        name: 'TestWF',
        version: '1.0.0',
        steps: [
          { id: 'native', type: 'cli_command', retryPolicy: { maxAttempts: 1, initialDelay: 100 }, config: { command: 'true' } } as any,
          { id: 'stringified', type: 'cli_command', retryPolicy: JSON.stringify({ maxAttempts: 2, backoffStrategy: 'linear' }) as any, config: { command: 'true' } } as any,
          { id: 'none', type: 'cli_command', config: { command: 'true' } },
        ],
      });

      const written = yaml.load(fs.readFileSync(yamlFilePath(tmpDir), 'utf8')) as any;
      const byId = Object.fromEntries(written.steps.map((s: any) => [s.id, s]));
      expect(byId.native.retryPolicy).toEqual({ maxAttempts: 1, initialDelay: 100 });
      expect(byId.stringified.retryPolicy).toEqual({ maxAttempts: 2, backoffStrategy: 'linear' });
      expect(byId.none.retryPolicy).toBeUndefined();
    });

    it('keeps a step retryPolicy when re-saving over an existing file', async () => {
      const def = {
        nameSpace: 'test', name: 'TestWF', version: '1.0.0',
        steps: [{ id: 'gate', type: 'cli_command', retryPolicy: { maxAttempts: 1 }, config: { command: 'true' } } as any],
      };
      await service.saveWorkflowDefinition(def);
      await service.saveWorkflowDefinition(def); // merge path: existing file, existing step node

      const written = yaml.load(fs.readFileSync(yamlFilePath(tmpDir), 'utf8')) as any;
      expect(written.steps[0].retryPolicy).toEqual({ maxAttempts: 1 });
    });
  });

  // ─── REACTORY-302016408: wait_event must not declare `timeout` ─────────────
  //
  // The engine matches an event subscription only for events published at or after
  // it was created (subscribeAsOf <= event.eventTime is a LOWER BOUND on the event,
  // not a deadline) and marks a delivered event processed regardless. A `timeout`
  // therefore made the wait deaf for its duration and destroyed the signal. This
  // is the VALIDATION/WRITE path named by the ticket: the definition must be
  // rejected here, before it is written, so a designer cannot save something that
  // silently stops being runnable.
  describe('wait_event timeout rejection (REACTORY-302016408)', () => {
    let tmpDir: string;
    let registerWorkflow: jest.Mock;
    const originalEnv = process.env;

    const waiterDefinition = (config: Record<string, any>) => ({
      nameSpace: 'test',
      name: 'WaitEventWF',
      version: '1.0.0',
      description: 'wait for approval',
      steps: [
        {
          id: 'awaitApproval',
          type: 'wait_event',
          config: { eventName: 'approval', eventKey: 'input.requestId', ...config },
        },
      ],
    });

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reactory-wf-timeout-'));
      process.env = { ...originalEnv, REACTORY_DATA: tmpDir };
      mockRunnerInstance.getWorkflowByName.mockReturnValue(null);
      registerWorkflow = jest.fn();
      // `registerWorkflow` is not part of the shared mock literal above; assign it
      // through `any` so this suite adds no new type error to the ratchet.
      (mockRunnerInstance as any).registerWorkflow = registerWorkflow;
    });

    afterEach(() => {
      process.env = originalEnv;
      try { (fs as any).rmSync(tmpDir, { recursive: true, force: true }); } catch { /* no-op */ }
    });

    it('validateWorkflowDefinition rejects a wait_event declaring timeout', async () => {
      const result = await service.validateWorkflowDefinition(waiterDefinition({ timeout: 5000 }) as any);

      expect(result.isValid).toBe(false);
      const error = (result.errors || []).find((e) => e.code === 'WAIT_EVENT_TIMEOUT_UNSUPPORTED');
      expect(error).toBeDefined();
      expect(error!.field).toBe('steps[awaitApproval].config.timeout');
      // Same canonical, actionable message as the builder / executor / validator.
      expect(error!.message).toContain("Step 'awaitApproval' (wait_event)");
      expect(error!.message).toContain('publish a sentinel event at the deadline');
      expect(error!.message).toContain("eventName ('approval')");
    });

    it('validateWorkflowDefinition accepts the same wait_event without a timeout', async () => {
      const result = await service.validateWorkflowDefinition(waiterDefinition({}) as any);

      expect(result.isValid).toBe(true);
      expect(result.errors).toBeUndefined();
    });

    it('saveWorkflowDefinition refuses to write the file', async () => {
      const result = await service.saveWorkflowDefinition(waiterDefinition({ timeout: 5000 }) as any);

      expect(result.loadStatus).toBe('PARSE_ERROR');
      expect((result.errors || []).some((e: any) => e.code === 'WAIT_EVENT_TIMEOUT_UNSUPPORTED')).toBe(true);

      // Critically: nothing was written and no registration was attempted, so the
      // catalog can never hold a definition that is silently un-runnable.
      const targetFile = path.join(tmpDir, 'workflows', 'catalog', 'test', 'WaitEventWF', '1.0.0', 'WaitEventWF.yaml');
      expect(fs.existsSync(targetFile)).toBe(false);
      expect(registerWorkflow).not.toHaveBeenCalled();
    });

    it('saveWorkflowYaml refuses raw YAML containing a wait_event timeout', async () => {
      const yamlContent = [
        'nameSpace: test',
        'name: RawWaitEventWF',
        'version: 1.0.0',
        'steps:',
        '  - id: awaitApproval',
        '    type: wait_event',
        '    config:',
        '      eventName: approval',
        '      timeout: 5000',
      ].join('\n');

      const result = await service.saveWorkflowYaml('test', 'RawWaitEventWF', '1.0.0', yamlContent);

      expect(result.loadStatus).toBe('PARSE_ERROR');
      expect((result.errors || []).some((e: any) => e.code === 'WAIT_EVENT_TIMEOUT_UNSUPPORTED')).toBe(true);

      const targetFile = path.join(tmpDir, 'workflows', 'catalog', 'test', 'RawWaitEventWF', '1.0.0', 'RawWaitEventWF.yaml');
      expect(fs.existsSync(targetFile)).toBe(false);
    });

    // WP-35: the mark that lets shared runs start a platform workflow is set
    // only by an operator, in a file on the server or a module's registration.
    it('refuses to save, through the API, a definition that names the shared-run start mark', async () => {
      const definition = { ...waiterDefinition({}), metadata: JSON.stringify({ security: { startFromSharedRuns: true } }) };
      const validation = await service.validateWorkflowDefinition(definition as any);
      expect(validation.isValid).toBe(false);
      expect(validation.errors).toContainEqual(expect.objectContaining({
        code: 'SHARED_RUN_START_MARK_NOT_SETTABLE', field: 'metadata.security.startFromSharedRuns',
      }));
      const saved = await service.saveWorkflowDefinition(definition as any);
      expect(saved.loadStatus).toBe('PARSE_ERROR');
      expect(fs.existsSync(path.join(tmpDir, 'workflows', 'catalog', 'test', 'WaitEventWF', '1.0.0', 'WaitEventWF.yaml'))).toBe(false);

      const yamlContent = ['nameSpace: test', 'name: RawMarked', 'version: 1.0.0', 'metadata:', '  security:', '    startFromSharedRuns: true',
        'steps:', '  - id: a', '    type: log', '    config:', '      message: hi'].join('\n');
      const raw = await service.saveWorkflowYaml('test', 'RawMarked', '1.0.0', yamlContent);
      expect(raw.loadStatus).toBe('PARSE_ERROR');
      expect(raw.errors).toEqual([expect.objectContaining({ code: 'SHARED_RUN_START_MARK_NOT_SETTABLE', message: expect.stringMatching(/not through the API/) })]);
      expect(fs.existsSync(path.join(tmpDir, 'workflows', 'catalog', 'test', 'RawMarked', '1.0.0', 'RawMarked.yaml'))).toBe(false);
      expect(registerWorkflow).not.toHaveBeenCalled();
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // REACTORY-302016408 — salvage / hydration / cancel-with-reason
  //
  // These are the claim-bearing paths the review found untouched by tests:
  // (a) an engine instance with no in-memory lifecycle entry must still be
  //     readable, with terminationReason/lastActivity/salvage present — that is
  //     the R5/N1 claim, and nothing else proves it;
  // (b) the two salvage service methods;
  // (c) cancel forwarding the operator's reason while the one-argument contract
  //     stays intact for existing callers.
  // ════════════════════════════════════════════════════════════════════════════
  describe('termination reason / salvage service surface (REACTORY-302016408)', () => {
    let lifecycleManager: any;

    beforeEach(async () => {
      await service.onStartup();

      lifecycleManager = {
        // No in-memory entry: engine instances are never registered here.
        getWorkflowInstance: jest.fn().mockReturnValue(undefined),
        getWorkflowHistoryById: jest.fn(),
      };
      mockRunnerInstance.getLifecycleManager.mockReturnValue(lifecycleManager);
      mockRunnerInstance.recordWorktreeSalvage = jest.fn();
      mockRunnerInstance.acknowledgeWorktreeSalvage = jest.fn();
    });

    describe('getWorkflowInstance hydration', () => {
      it('hydrates an engine instance from persistence with the new fields present', async () => {
        const terminationReason = {
          code: 'provider-error',
          message: 'Dead-lettered (retries-exhausted): 503 Service Unavailable',
          time: new Date('2026-11-03T08:22:35.000Z'),
          source: 'dead-letter',
          recorded: true,
        };
        const lastActivity = new Date('2026-11-03T10:53:00.000Z');
        const salvage = {
          required: true,
          worktreePath: '/tmp/wt',
          branch: 'bug/REACTORY-302016408',
          headSha: '4856720',
          dirty: true,
          changedFileCount: 15,
          recordedAt: new Date('2026-11-03T11:00:00.000Z'),
        };

        lifecycleManager.getWorkflowHistoryById.mockResolvedValue({
          id: 'inst-engine',
          workflowDefinitionId: 'ai.ProcessAITicket@1.4.8',
          version: '1.4.8',
          status: 3,
          statusLabel: 'Terminated',
          createTime: new Date('2026-11-03T08:22:26.000Z'),
          completeTime: new Date('2026-11-03T08:22:34.000Z'),
          duration: 8000,
          data: { inputs: { ticketRef: 'T-1' }, outputs: { ok: true } },
          executionPointers: [{ id: 'p-43', stepId: 43 }],
          stepCount: 1,
          completedStepCount: 0,
          failedStepCount: 0,
          terminationReason,
          lastActivity,
          salvage,
        });

        const instance: any = await service.getWorkflowInstance('inst-engine');

        // This is the assertion that makes the WorkflowInstance claim true.
        expect(instance.terminationReason).toEqual(terminationReason);
        expect(instance.lastActivity).toEqual(lastActivity);
        expect(instance.salvage).toEqual(salvage);

        // ... and the rest of the row is described, not dropped.
        expect(instance.id).toBe('inst-engine');
        expect(instance.status).toBe(3);
        expect(instance.completeTime).toEqual(new Date('2026-11-03T08:22:34.000Z'));
        expect(instance.duration).toBe(8000);
        expect(instance.input).toEqual({ ticketRef: 'T-1' });
        expect(instance.output).toEqual({ ok: true });
        expect(instance.steps).toHaveLength(1);
      });

      it('keeps a COMPLETE row null rather than inventing a reason', async () => {
        lifecycleManager.getWorkflowHistoryById.mockResolvedValue({
          id: 'inst-complete',
          workflowDefinitionId: 'ai.ProcessAITicket@1.4.8',
          version: '1.4.8',
          status: 2,
          createTime: new Date('2026-11-03T08:22:26.000Z'),
          completeTime: new Date('2026-11-03T08:24:00.000Z'),
          duration: 94000,
          data: {},
          executionPointers: [],
          terminationReason: null,
          lastActivity: new Date('2026-11-03T08:24:00.000Z'),
          salvage: null,
        });

        const instance: any = await service.getWorkflowInstance('inst-complete');

        expect(instance.terminationReason).toBeNull();
        expect(instance.salvage).toBeNull();
        expect(instance.lastActivity).toBeInstanceOf(Date);
      });

      it('prefers an in-memory instance when one exists', async () => {
        const inMemory = { id: 'inst-legacy', status: 'running' };
        lifecycleManager.getWorkflowInstance.mockReturnValue(inMemory);

        await expect(service.getWorkflowInstance('inst-legacy')).resolves.toBe(inMemory);
        expect(lifecycleManager.getWorkflowHistoryById).not.toHaveBeenCalled();
      });

      it('throws when the instance exists nowhere', async () => {
        lifecycleManager.getWorkflowHistoryById.mockResolvedValue(null);

        await expect(service.getWorkflowInstance('inst-missing')).rejects.toThrow(/not found/i);
      });
    });

    describe('recordWorkflowSalvage', () => {
      it('forwards the worktree facts and returns the record', async () => {
        const record = { worktreePath: '/tmp/wt', branch: 'bug/x', required: true };
        mockRunnerInstance.recordWorktreeSalvage.mockResolvedValue(record);

        const result = await service.recordWorkflowSalvage('inst-123', {
          worktreePath: '/tmp/wt',
          branch: 'bug/x',
          headSha: '4856720',
          dirty: true,
          changedFileCount: 15,
        });

        expect(result.success).toBe(true);
        expect(result.data).toEqual(record);
        expect(mockRunnerInstance.recordWorktreeSalvage).toHaveBeenCalledWith('inst-123', {
          worktreePath: '/tmp/wt',
          branch: 'bug/x',
          headSha: '4856720',
          dirty: true,
          changedFileCount: 15,
        });
      });

      it('rejects a missing worktreePath without touching the runner', async () => {
        const result = await service.recordWorkflowSalvage('inst-123', {});

        expect(result.success).toBe(false);
        expect(result.message).toMatch(/worktreePath is required/i);
        expect(mockRunnerInstance.recordWorktreeSalvage).not.toHaveBeenCalled();
      });

      it('rejects a missing instanceId', async () => {
        const result = await service.recordWorkflowSalvage('', { worktreePath: '/tmp/wt' });

        expect(result.success).toBe(false);
        expect(result.message).toMatch(/instanceId is required/i);
      });

      it('reports failure when the runner cannot record it', async () => {
        mockRunnerInstance.recordWorktreeSalvage.mockResolvedValue(null);

        const result = await service.recordWorkflowSalvage('inst-123', { worktreePath: '/tmp/wt' });

        expect(result.success).toBe(false);
        expect(result.message).toMatch(/Could not record salvage/i);
      });

      it('returns a failure result instead of throwing when the runner rejects', async () => {
        mockRunnerInstance.recordWorktreeSalvage.mockRejectedValue(new Error('provider down'));

        const result = await service.recordWorkflowSalvage('inst-123', { worktreePath: '/tmp/wt' });

        expect(result.success).toBe(false);
        expect(result.message).toContain('provider down');
      });
    });

    describe('acknowledgeWorkflowSalvage', () => {
      it('forwards the resolution and returns the updated record', async () => {
        const record = { worktreePath: '/tmp/wt', salvageSha: '4856720' };
        mockRunnerInstance.acknowledgeWorktreeSalvage.mockResolvedValue(record);

        const result = await service.acknowledgeWorkflowSalvage('inst-123', {
          acknowledgedBy: 'operator@reactory.net',
          salvageSha: '4856720',
        });

        expect(result.success).toBe(true);
        expect(result.data).toEqual(record);
        expect(mockRunnerInstance.acknowledgeWorktreeSalvage).toHaveBeenCalledWith('inst-123', {
          acknowledgedBy: 'operator@reactory.net',
          salvageSha: '4856720',
        });
      });

      it('reports failure when no record exists for the instance', async () => {
        mockRunnerInstance.acknowledgeWorktreeSalvage.mockResolvedValue(null);

        const result = await service.acknowledgeWorkflowSalvage('inst-123');

        expect(result.success).toBe(false);
        expect(result.message).toMatch(/No salvage record/i);
      });

      it('returns a failure result instead of throwing when the runner rejects', async () => {
        mockRunnerInstance.acknowledgeWorktreeSalvage.mockRejectedValue(new Error('write failed'));

        const result = await service.acknowledgeWorkflowSalvage('inst-123');

        expect(result.success).toBe(false);
        expect(result.message).toContain('write failed');
      });
    });

    describe('cancelWorkflowInstance with a reason', () => {
      it('forwards the operator reason to the runner', async () => {
        mockRunnerInstance.cancelWorkflowInstance.mockResolvedValue(undefined);

        const result = await service.cancelWorkflowInstance('inst-123', 'runaway agent step');

        expect(result.success).toBe(true);
        expect(mockRunnerInstance.cancelWorkflowInstance)
          .toHaveBeenCalledWith('inst-123', 'runaway agent step');
      });
    });

    describe('clearWorkflowHistory reporting', () => {
      it('surfaces the salvage-blocked rows to the operator', async () => {
        lifecycleManager.clearWorkflowHistory = jest.fn().mockResolvedValue({
          success: true,
          deletedCount: 3,
          skippedSalvage: 1,
          blockedInstanceIds: ['inst-blocked'],
          hasMore: false,
          message: 'Cleared 3; 1 blocked pending salvage acknowledgement: inst-blocked',
        });

        const result = await service.clearWorkflowHistory('ai.ProcessAITicket@1.4.8');

        expect(result.success).toBe(true);
        expect(result.data).toEqual({
          deletedCount: 3,
          skippedSalvage: 1,
          blockedInstanceIds: ['inst-blocked'],
          hasMore: false,
        });
        expect(result.message).toMatch(/blocked pending salvage acknowledgement/i);
      });
    });
  });
});


// ─────────────────────────────────────────────────────────────────────────────
// Access to workflow definitions (WP-02)
//
// Every door to a workflow reaches it through this service, so the checks are
// exercised here against a real `core.WorkflowAccessService`. The runner is the
// module mock above; its lookups below mirror the real runner's.
// ─────────────────────────────────────────────────────────────────────────────

describe('ReactoryWorkflowService access to workflow definitions', () => {
  const CLIENT = { _id: 'c1c1c1c1c1c1c1c1c1c1c1c1', key: 'client-a' };
  const OTHER_CLIENT = { _id: 'c2c2c2c2c2c2c2c2c2c2c2c2', key: 'client-b' };
  const clientMembership = (roles: string[], clientId: string = CLIENT._id) => ({
    clientId, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
  });

  const USER = { _id: 'a00000000000000000000001', memberships: [clientMembership(['USER'])] };
  const WORKFLOW_ADMIN = { _id: 'a00000000000000000000002', memberships: [clientMembership(['USER', 'WORKFLOW_ADMIN'])] };
  const DEVELOPER = { _id: 'a00000000000000000000003', memberships: [clientMembership(['USER', 'DEVELOPER'])] };
  // As InitializeSystemUser writes the system user: SYSTEM as a client-level
  // membership role of the client it runs in.
  const SYSTEM_USER = { _id: 'a00000000000000000000004', memberships: [clientMembership(['SYSTEM'])] };
  // A platform role carried on the user record.
  const SYSADMIN = { _id: 'a00000000000000000000005', roles: ['SYSADMIN'], memberships: [] as any[] };

  const COMMON_ROLES = ['USER', 'ANON'];

  const definition = (nameSpace: string, name: string, version: string, roles?: string[]) => ({
    nameSpace,
    name,
    version,
    steps: [{ id: 'hello', type: 'log', config: { message: 'hello' } }],
    ...(roles ? { metadata: { security: { roles } } } : {}),
  });

  const yamlText = (nameSpace: string, name: string, version: string, roles?: string[]) => [
    `nameSpace: ${nameSpace}`,
    `name: ${name}`,
    `version: ${version}`,
    ...(roles ? ['metadata:', '  security:', `    roles: [${roles.join(', ')}]`] : []),
    'steps:',
    '  - id: hello',
    '    type: log',
    '    config:',
    '      message: hello',
    '',
  ].join('\n');

  let tmpDir: string;
  let registry: any[];
  let OPEN: any;
  let LOCKED: any;
  let CODE_OPEN: any;
  let CODE_LOCKED: any;

  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [DEV_WORKFLOWS_ENV, 'REACTORY_DATA', 'NODE_ENV'];

  const writeYaml = (relative: string, text: string): string => {
    const file = path.join(tmpDir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };

  const contextFor = (user: any, partner: any = CLIENT): any => {
    const context: any = {
      user,
      partner,
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      hasRole: () => true,
      colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
    };
    context.getService = (id: string) => {
      if (id === WORKFLOW_ACCESS_SERVICE_ID) {
        return new WorkflowAccessService({
          platformDefault: 'legacy-open',
          findTeamIds: async () => [],
          findBusinessUnits: async () => [],
        }, context);
      }
      if (id === 'core.ReactoryWorkflowService@1.0.0') return new ReactoryWorkflowService({}, context);
      return undefined;
    };
    return context;
  };

  const serviceFor = (user: any, partner?: any): ReactoryWorkflowService =>
    contextFor(user, partner).getService('core.ReactoryWorkflowService@1.0.0');

  const listedIds = async (svc: ReactoryWorkflowService): Promise<string[]> => {
    const result = await svc.getWorkflows(undefined, { page: 1, limit: 100 });
    return result.workflows.map((w: any) => `${w.nameSpace}.${w.name}@${w.version}`).sort();
  };

  /** The same result with workflow names swapped, so a refusal can be compared with an unknown name. */
  const normalised = (value: unknown, name: string): unknown =>
    JSON.parse(JSON.stringify(value).split(name).join('<name>'));

  beforeEach(() => {
    jest.clearAllMocks();
    clearWorkflowFileRolesCache();
    ENV_KEYS.forEach((key) => { savedEnv[key] = process.env[key]; });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-access-'));
    process.env.REACTORY_DATA = tmpDir;
    process.env[DEV_WORKFLOWS_ENV] = 'enabled';

    OPEN = {
      nameSpace: 'core', name: 'OpenWorkflow', version: '1.0.0', category: 'workflow', workflowType: 'YAML',
      location: writeYaml('src/OpenWorkflow.yaml', yamlText('core', 'OpenWorkflow', '1.0.0')),
      props: definition('core', 'OpenWorkflow', '1.0.0'),
    };
    LOCKED = {
      nameSpace: 'core', name: 'LockedWorkflow', version: '1.0.0', category: 'workflow', workflowType: 'YAML',
      location: writeYaml('src/LockedWorkflow.yaml', yamlText('core', 'LockedWorkflow', '1.0.0', ['ADMIN', 'SYSTEM'])),
      props: definition('core', 'LockedWorkflow', '1.0.0', ['ADMIN', 'SYSTEM']),
      roles: ['ADMIN', 'SYSTEM'],
    };
    CODE_OPEN = { nameSpace: 'core', name: 'CodeOpen', version: '1.0.0', category: 'workflow', component: { id: 'core.CodeOpen@1.0.0' } };
    CODE_LOCKED = { nameSpace: 'core', name: 'CodeLocked', version: '1.0.0', category: 'workflow', roles: ['ADMIN'], component: { id: 'core.CodeLocked@1.0.0' } };
    registry = [OPEN, LOCKED, CODE_OPEN, CODE_LOCKED];

    mockRunnerInstance.isInitialized.mockReturnValue(true);
    mockRunnerInstance.getRegisteredWorkflows.mockImplementation(() => [...registry]);
    mockRunnerInstance.getWorkflowByName.mockImplementation(
      (nameSpace: string, name: string, version?: string) => selectWorkflowByName(registry, nameSpace, name, version),
    );
    mockRunnerInstance.getWorkflowWithId.mockImplementation((id: string) => {
      const found = registry.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id);
      return found ? { ...found, status: 'ACTIVE', errors: [] } : undefined;
    });
    mockRunnerInstance.getLifecycleManager.mockReturnValue({
      getInstancesByWorkflowId: jest.fn().mockReturnValue([]),
      getAllWorkflowInstances: jest.fn().mockReturnValue([]),
    });
    mockRunnerInstance.getScheduler.mockReturnValue({ getSchedulesForWorkflow: jest.fn().mockReturnValue([]) });
    mockRunnerInstance.startWorkflow.mockResolvedValue('instance-1');
    mockRunnerInstance.getWorkflowInstance.mockReturnValue(undefined);
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
    (fs as any).rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('a USER and a role-locked workflow', () => {
    it('does not list it, and lists the unrestricted ones', async () => {
      expect(await listedIds(serviceFor(USER))).toEqual(['core.CodeOpen@1.0.0', 'core.OpenWorkflow@1.0.0']);
    });

    it('cannot read it by id, and is told exactly what an unknown id gets', async () => {
      const svc = serviceFor(USER);
      await expect(svc.getWorkflowWithId('core.LockedWorkflow@1.0.0'))
        .rejects.toThrow('Workflow with ID core.LockedWorkflow@1.0.0 not found');
      await expect(svc.getWorkflowWithId('core.CodeLocked@1.0.0'))
        .rejects.toThrow('Workflow with ID core.CodeLocked@1.0.0 not found');
      await expect(svc.getWorkflowWithId('core.NoSuchWorkflow@1.0.0'))
        .rejects.toThrow('Workflow with ID core.NoSuchWorkflow@1.0.0 not found');
    });

    it('cannot read it by name', async () => {
      await expect(serviceFor(USER).getWorkflow('core', 'LockedWorkflow'))
        .rejects.toThrow('Workflow core.LockedWorkflow not found');
    });

    it('cannot read its YAML: the answer is the one an unknown workflow gets', async () => {
      const svc = serviceFor(USER);
      const locked = await svc.getWorkflowYamlDefinition('core', 'LockedWorkflow', '1.0.0');
      const unknown = await svc.getWorkflowYamlDefinition('core', 'NoSuchWorkflow', '1.0.0');

      expect(locked.loadStatus).toBe('NOT_FOUND');
      expect(locked.yamlSource).toBeUndefined();
      expect(locked.steps).toEqual([]);
      expect(normalised(locked, 'LockedWorkflow')).toEqual(normalised(unknown, 'NoSuchWorkflow'));

      const lockedNoVersion = await svc.getWorkflowYamlDefinition('core', 'LockedWorkflow');
      const unknownNoVersion = await svc.getWorkflowYamlDefinition('core', 'NoSuchWorkflow');
      expect(normalised(lockedNoVersion, 'LockedWorkflow')).toEqual(normalised(unknownNoVersion, 'NoSuchWorkflow'));
    });

    it('cannot start it: the error is the one an unknown workflow ends with, and nothing starts', async () => {
      const svc = serviceFor(USER);
      await expect(svc.startWorkflow('core.LockedWorkflow@1.0.0', { input: {} } as any))
        .rejects.toThrow('Workflow not registered: id="core.LockedWorkflow@1.0.0" version="1.0.0"');
      await expect(svc.startWorkflow('core.CodeLocked@1.0.0', { input: {} } as any))
        .rejects.toThrow('Workflow not registered: id="core.CodeLocked@1.0.0" version="1.0.0"');
      await expect(svc.startWorkflow('core.NoSuchWorkflow@1.0.0', { input: {} } as any))
        .rejects.toThrow('Workflow not registered: id="core.NoSuchWorkflow@1.0.0" version="1.0.0"');
      expect(mockRunnerInstance.startWorkflow).not.toHaveBeenCalled();
    });

    it('cannot start it by bare name or through the legacy entry point', async () => {
      const svc = serviceFor(USER);
      await expect(svc.startWorkflow('LockedWorkflow', { input: {} } as any)).rejects.toThrow(/Workflow not registered/);
      await expect(svc.startWorkflowLegacy('LockedWorkflow', { input: {} })).resolves.toBe(false);
      expect(mockRunnerInstance.startWorkflow).not.toHaveBeenCalled();
    });

    it('cannot start it through an invoke_workflow step running as that user', async () => {
      const step = new InvokeWorkflowStep('child', { workflowId: 'core.LockedWorkflow@1.0.0', input: {} });
      const result = await step.execute({
        inputs: {},
        variables: {},
        env: {},
        stepResults: {},
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        reactoryContext: contextFor(USER),
        workflow: { id: 'i-1', nameSpace: 'core', name: 'Parent', version: '1.0.0', instanceId: 'i-1' },
      } as any);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Workflow not registered: id="core.LockedWorkflow@1.0.0"/);
      expect(mockRunnerInstance.startWorkflow).not.toHaveBeenCalled();
    });

    it('sees the newest version it may view when a newer one is locked', async () => {
      registry.push(
        { ...OPEN, name: 'Mixed', version: '1.0.0', props: definition('core', 'Mixed', '1.0.0') },
        { ...OPEN, name: 'Mixed', version: '2.0.0', props: definition('core', 'Mixed', '2.0.0', ['ADMIN']) },
      );
      expect((await serviceFor(USER).getWorkflow('core', 'Mixed')).version).toBe('1.0.0');
      expect((await serviceFor(WORKFLOW_ADMIN).getWorkflow('core', 'Mixed')).version).toBe('2.0.0');
    });
  });

  describe('a USER and an unrestricted platform workflow', () => {
    it('lists it exactly as it was listed before access checks', async () => {
      const userView = await serviceFor(USER).getWorkflows(undefined, { page: 1, limit: 100 });

      // Before: the same registry without the locked entries, seen by anyone.
      registry = [OPEN, CODE_OPEN];
      const before = await serviceFor(WORKFLOW_ADMIN).getWorkflows(undefined, { page: 1, limit: 100 });

      expect(userView).toEqual(before);
    });

    it('reads it by id and by name, and reads its YAML', async () => {
      const svc = serviceFor(USER);
      await expect(svc.getWorkflowWithId('core.OpenWorkflow@1.0.0')).resolves.toMatchObject({ name: 'OpenWorkflow' });
      await expect(svc.getWorkflow('core', 'OpenWorkflow')).resolves.toMatchObject({ version: '1.0.0' });

      const yamlDefinition = await svc.getWorkflowYamlDefinition('core', 'OpenWorkflow', '1.0.0');
      expect(yamlDefinition.loadStatus).toBe('SUCCESS');
      expect(yamlDefinition.yamlSource).toContain('name: OpenWorkflow');
    });

    it('starts it with the same runner call as before', async () => {
      const svc = serviceFor(USER);
      const instance = await svc.startWorkflow('core.OpenWorkflow@1.0.0', { input: { a: 1 } } as any);

      expect(instance.id).toBe('instance-1');
      expect(mockRunnerInstance.startWorkflow).toHaveBeenCalledWith(
        'core.OpenWorkflow@1.0.0', '1.0.0', { input: { a: 1 } }, expect.objectContaining({ user: USER }), undefined, { kind: 'manual' },
      );
      await expect(svc.startWorkflow('core.CodeOpen@1.0.0', { input: {} } as any)).resolves.toMatchObject({ id: 'instance-1' });
      await expect(svc.startWorkflowLegacy('OpenWorkflow', { input: {} })).resolves.toBe(true);
    });

    it('starts it through an invoke_workflow step', async () => {
      const step = new InvokeWorkflowStep('child', { workflowId: 'core.OpenWorkflow@1.0.0', input: {} });
      const result = await step.execute({
        inputs: {},
        variables: {},
        env: {},
        stepResults: {},
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        reactoryContext: contextFor(USER),
        workflow: { id: 'i-1', nameSpace: 'core', name: 'Parent', version: '1.0.0', instanceId: 'i-1' },
      } as any);

      expect(result.success).toBe(true);
      expect(result.outputs.instanceId).toBe('instance-1');
    });

    it('is not open to a caller who is not signed in', async () => {
      await expect(serviceFor(null).startWorkflow('core.OpenWorkflow@1.0.0', { input: {} } as any))
        .rejects.toThrow(/Workflow not registered/);
    });
  });

  describe('statistics and totals', () => {
    it('counts only what the caller may view in pagination totals', async () => {
      const page = await serviceFor(USER).getWorkflows(undefined, { page: 1, limit: 1 });
      expect(page.workflows).toHaveLength(1);
      expect(page.pagination).toEqual({ page: 1, pages: 2, limit: 1, total: 2 });
    });

    it('computes registry stats over what the caller may view', async () => {
      registry.push({ ...CODE_LOCKED, nameSpace: 'secret-ns', name: 'Hidden', component: {} });
      const { workflows, stats } = await serviceFor(USER).getWorkflowRegistry();

      expect(workflows.map((w: any) => w.name).sort()).toEqual(['CodeOpen', 'OpenWorkflow']);
      expect(stats.totalWorkflows).toBe(2);
      expect(stats.nameSpaces).toEqual(['core']);
      expect(Object.keys(stats.versions).sort()).toEqual(['core.CodeOpen', 'core.OpenWorkflow']);
    });
  });

  describe('a workflow admin', () => {
    it('sees and reads everything in their client', async () => {
      const svc = serviceFor(WORKFLOW_ADMIN);
      expect(await listedIds(svc)).toEqual([
        'core.CodeLocked@1.0.0', 'core.CodeOpen@1.0.0', 'core.LockedWorkflow@1.0.0', 'core.OpenWorkflow@1.0.0',
      ]);
      expect((await svc.getWorkflowRegistry()).stats.totalWorkflows).toBe(4);
      await expect(svc.getWorkflowWithId('core.LockedWorkflow@1.0.0')).resolves.toMatchObject({ name: 'LockedWorkflow' });
      expect((await svc.getWorkflowYamlDefinition('core', 'LockedWorkflow', '1.0.0')).loadStatus).toBe('SUCCESS');
    });

    it('starts locked workflows', async () => {
      const svc = serviceFor(WORKFLOW_ADMIN);
      await expect(svc.startWorkflow('core.LockedWorkflow@1.0.0', { input: {} } as any)).resolves.toMatchObject({ id: 'instance-1' });
      await expect(svc.startWorkflow('core.CodeLocked@1.0.0', { input: {} } as any)).resolves.toMatchObject({ id: 'instance-1' });
      expect(mockRunnerInstance.startWorkflow).toHaveBeenCalledTimes(2);
    });

    it('is a plain user when acting in another client', async () => {
      const svc = serviceFor(WORKFLOW_ADMIN, OTHER_CLIENT);
      expect(await listedIds(svc)).toEqual(['core.CodeOpen@1.0.0', 'core.OpenWorkflow@1.0.0']);
      await expect(svc.startWorkflow('core.LockedWorkflow@1.0.0', { input: {} } as any)).rejects.toThrow(/Workflow not registered/);
    });
  });

  describe('the system identity', () => {
    it('starts a workflow whose lock names SYSTEM, holding SYSTEM as a membership role', async () => {
      await expect(serviceFor(SYSTEM_USER).startWorkflow('core.LockedWorkflow@1.0.0', { input: {} } as any))
        .resolves.toMatchObject({ id: 'instance-1' });
    });

    it('starts any locked workflow with a platform role on the user record', async () => {
      const svc = serviceFor(SYSADMIN);
      await expect(svc.startWorkflow('core.CodeLocked@1.0.0', { input: {} } as any)).resolves.toMatchObject({ id: 'instance-1' });
      expect(await listedIds(svc)).toHaveLength(4);
    });

    it('starts locked workflows from an invoke_workflow step of a run with no initiator', async () => {
      const step = new InvokeWorkflowStep('child', { workflowId: 'core.LockedWorkflow@1.0.0', input: {} });
      const result = await step.execute({
        inputs: {},
        variables: {},
        env: {},
        stepResults: {},
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        // A run with no identity runs its steps in the system context.
        reactoryContext: contextFor(SYSTEM_USER),
        workflow: { id: 'i-1', nameSpace: 'core', name: 'Scheduled', version: '1.0.0', instanceId: 'i-1' },
      } as any);
      expect(result.success).toBe(true);
    });
  });

  describe('a catalog workflow that has not been parsed yet', () => {
    const discovered = (relative: string, text: string, name = 'Discovered') => ({
      nameSpace: 'catalog-ns', name, version: '1.0.0', category: 'catalog', workflowType: 'YAML',
      location: writeYaml(relative, text), props: {}, isActive: true, component: null as any,
    });

    it('is not exposed to a USER when its file carries a role lock', async () => {
      registry.push(discovered('catalog/Discovered.yaml', yamlText('catalog-ns', 'Discovered', '1.0.0', ['ADMIN'])));
      const svc = serviceFor(USER);

      expect(await listedIds(svc)).not.toContain('catalog-ns.Discovered@1.0.0');
      await expect(svc.getWorkflowWithId('catalog-ns.Discovered@1.0.0')).rejects.toThrow('not found');
      expect((await svc.getWorkflowYamlDefinition('catalog-ns', 'Discovered', '1.0.0')).loadStatus).toBe('NOT_FOUND');
      await expect(svc.startWorkflow('catalog-ns.Discovered@1.0.0', { input: {} } as any)).rejects.toThrow(/Workflow not registered/);
      expect(mockRunnerInstance.startWorkflow).not.toHaveBeenCalled();

      expect(await listedIds(serviceFor(WORKFLOW_ADMIN))).toContain('catalog-ns.Discovered@1.0.0');
    });

    it('is limited to workflow admins while its roles cannot be read', async () => {
      registry.push(discovered('catalog/Broken.yaml', 'nameSpace: [unclosed\n  roles: :', 'Broken'));
      registry.push({ ...discovered('catalog/unused.yaml', ''), name: 'Missing', location: path.join(tmpDir, 'nope.yaml') });

      const userIds = await listedIds(serviceFor(USER));
      expect(userIds).not.toContain('catalog-ns.Broken@1.0.0');
      expect(userIds).not.toContain('catalog-ns.Missing@1.0.0');

      const adminIds = await listedIds(serviceFor(WORKFLOW_ADMIN));
      expect(adminIds).toEqual(expect.arrayContaining(['catalog-ns.Broken@1.0.0', 'catalog-ns.Missing@1.0.0']));
    });

    it('stays open as before when its file declares no roles, and picks up a lock added to the file', async () => {
      const entry = discovered('catalog/Plain.yaml', yamlText('catalog-ns', 'Plain', '1.0.0'), 'Plain');
      registry.push(entry);
      expect(await listedIds(serviceFor(USER))).toContain('catalog-ns.Plain@1.0.0');

      fs.writeFileSync(entry.location, yamlText('catalog-ns', 'Plain', '1.0.0', ['ADMIN', 'SYSTEM']));
      expect(await listedIds(serviceFor(USER))).not.toContain('catalog-ns.Plain@1.0.0');
    });
  });

  describe('the privileged shipped workflows', () => {
    const workflowsDir = path.join(process.cwd(), 'src/modules/reactory-core/workflows');
    const CORE_FILES = [
      { name: 'DeployServer', filename: 'DeployServer.yaml', dir: workflowsDir },
      { name: 'DeployClient', filename: 'DeployClient.yaml', dir: workflowsDir },
      { name: 'SyncClusterData', filename: 'SyncClusterData.yaml', dir: workflowsDir },
      { name: 'VerifyDeployment', filename: 'VerifyDeployment.yaml', dir: workflowsDir },
      { name: 'ArchiveWorkflowRuns', filename: 'ArchiveWorkflowRuns.yaml', dir: workflowsDir },
      { name: 'PurgeWorkflowArchives', filename: 'PurgeWorkflowArchives.workflow.yaml', dir: path.join(workflowsDir, 'Retention') },
    ];
    const DEV_FILES = fs.readdirSync(path.join(workflowsDir, 'dev'))
      .filter((file) => file.endsWith('.yaml'))
      .map((filename) => ({ name: filename.replace(/\.yaml$/, ''), filename, dir: path.join(workflowsDir, 'dev') }));

    it('covers every privileged core workflow and every dev workflow file', () => {
      expect(CORE_FILES.map((f) => `core.${f.name}`).sort()).toEqual([...PRIVILEGED_PLATFORM_WORKFLOWS].sort());
      expect(DEV_FILES.length).toBeGreaterThanOrEqual(10);
    });

    it('locks the core ones to the roles that guard the archive method', () => {
      expect([...PRIVILEGED_WORKFLOW_ROLES].sort()).toEqual([...WORKFLOW_ARCHIVE_ROLES].sort());
    });

    it.each(CORE_FILES)('core.$name declares the privileged lock in its YAML and loads with it', ({ name, filename, dir }) => {
      const registration: any = loadYamlWorkflow('core', name, filename, '1.0.0', dir);
      expect(registration).not.toBeNull();
      expect([...registration.roles].sort()).toEqual([...PRIVILEGED_WORKFLOW_ROLES].sort());
      COMMON_ROLES.forEach((role) => expect(registration.roles).not.toContain(role));
    });

    it.each(DEV_FILES)('reactory-dev.$name declares the dev lock in its YAML and loads with it', ({ name, filename, dir }) => {
      const registration: any = loadYamlWorkflow('reactory-dev', name, filename, '1.0.0', dir);
      expect(registration).not.toBeNull();
      expect([...registration.roles].sort()).toEqual([...DEV_WORKFLOW_ROLES].sort());
      COMMON_ROLES.forEach((role) => expect(registration.roles).not.toContain(role));
    });

    it('cannot be listed or started by a USER; DEVELOPER reaches only the dev ones; the system identity starts them', async () => {
      const shipped = [
        ...CORE_FILES.map((f) => loadYamlWorkflow('core', f.name, f.filename, '1.0.0', f.dir)),
        ...DEV_FILES.map((f) => loadYamlWorkflow('reactory-dev', f.name, f.filename, '1.0.0', f.dir)),
      ] as any[];
      registry = [OPEN, ...shipped];
      const ids = shipped.map((w) => `${w.nameSpace}.${w.name}@${w.version}`);

      expect(await listedIds(serviceFor(USER))).toEqual(['core.OpenWorkflow@1.0.0']);
      for (const id of ids) {
        await expect(serviceFor(USER).startWorkflow(id, { input: {} } as any)).rejects.toThrow(/Workflow not registered/);
      }
      expect(mockRunnerInstance.startWorkflow).not.toHaveBeenCalled();

      const developerIds = await listedIds(serviceFor(DEVELOPER));
      expect(developerIds.filter((id) => id.startsWith('reactory-dev.'))).toHaveLength(DEV_FILES.length);
      expect(developerIds.filter((id) => id.startsWith('core.') && id !== 'core.OpenWorkflow@1.0.0')).toEqual([]);

      for (const id of ids) {
        await expect(serviceFor(SYSTEM_USER).startWorkflow(id, { input: {} } as any)).resolves.toMatchObject({ id: 'instance-1' });
      }
    });

    it('locks catalog copies that carry no roles, in any version', () => {
      const stale = (nameSpace: string, name: string, version: string) => ({
        nameSpace, name, version, category: 'catalog', workflowType: 'YAML', props: {},
        location: writeYaml(`stale/${name}-${version}.yaml`, yamlText(nameSpace, name, version)),
      });

      const devCopy = registeredWorkflowSecurity(stale('reactory-dev', 'BuildElectron', '2.0.0'));
      expect(devCopy.known).toBe(true);
      expect([...devCopy.roles].sort()).toEqual([...DEV_WORKFLOW_ROLES].sort());

      const coreCopy = workflowAccessResource(stale('core', 'DeployServer', '0.9.0'));
      expect(coreCopy.access?.roles?.slice().sort()).toEqual([...PRIVILEGED_WORKFLOW_ROLES].sort());
    });
  });

  describe('the dev workflow flag', () => {
    it.each([
      [undefined, 'production', false],
      [undefined, 'development', true],
      [undefined, undefined, true],
      ['enabled', 'production', true],
      ['TRUE', 'production', true],
      ['disabled', 'development', false],
      ['off', undefined, false],
    ])('%s with NODE_ENV=%s means enabled=%s', (value, nodeEnv, enabled) => {
      expect(resolveDevWorkflowsSetting({ [DEV_WORKFLOWS_ENV]: value, NODE_ENV: nodeEnv }).enabled).toBe(enabled);
    });

    it('treats an unrecognised value as disabled, with a warning', () => {
      const setting = resolveDevWorkflowsSetting({ [DEV_WORKFLOWS_ENV]: 'sometimes', NODE_ENV: 'development' });
      expect(setting.enabled).toBe(false);
      expect(setting.warning).toMatch(/Unrecognised REACTORY_DEV_WORKFLOWS/);
    });

    const loadDevModule = (): any[] => {
      let loaded: any[] = [];
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        loaded = require('../../../workflows/dev').default;
      });
      return loaded;
    };

    it('registers the dev workflows when enabled', () => {
      process.env[DEV_WORKFLOWS_ENV] = 'enabled';
      process.env.NODE_ENV = 'production';
      const loaded = loadDevModule();

      expect(loaded.length).toBeGreaterThanOrEqual(10);
      loaded.forEach((w) => {
        expect(w.nameSpace).toBe('reactory-dev');
        expect([...w.roles].sort()).toEqual([...DEV_WORKFLOW_ROLES].sort());
      });
      expect(fs.existsSync(path.join(tmpDir, 'workflows', 'catalog', 'reactory-dev'))).toBe(true);
    });

    it('neither registers nor copies them into the catalog when disabled', () => {
      process.env[DEV_WORKFLOWS_ENV] = 'disabled';
      expect(loadDevModule()).toEqual([]);
      expect(fs.existsSync(path.join(tmpDir, 'workflows', 'catalog', 'reactory-dev'))).toBe(false);
    });

    it('defaults to not registering them in production', () => {
      delete process.env[DEV_WORKFLOWS_ENV];
      process.env.NODE_ENV = 'production';
      expect(loadDevModule()).toEqual([]);
    });

    it('hides catalog copies of dev workflows from every caller when disabled', async () => {
      const devEntry = {
        nameSpace: 'reactory-dev', name: 'RunServerTests', version: '1.0.0', category: 'catalog', workflowType: 'YAML', props: {},
        location: writeYaml('catalog/RunServerTests.yaml', yamlText('reactory-dev', 'RunServerTests', '1.0.0')),
      };
      registry.push(devEntry);

      process.env[DEV_WORKFLOWS_ENV] = 'disabled';
      for (const user of [USER, DEVELOPER, WORKFLOW_ADMIN, SYSADMIN]) {
        const svc = serviceFor(user);
        expect(await listedIds(svc)).not.toContain('reactory-dev.RunServerTests@1.0.0');
        expect((await svc.getWorkflowYamlDefinition('reactory-dev', 'RunServerTests', '1.0.0')).loadStatus).toBe('NOT_FOUND');
        await expect(svc.startWorkflow('reactory-dev.RunServerTests@1.0.0', { input: {} } as any))
          .rejects.toThrow('Workflow not registered: id="reactory-dev.RunServerTests@1.0.0" version="1.0.0"');
      }
      expect(mockRunnerInstance.startWorkflow).not.toHaveBeenCalled();

      process.env[DEV_WORKFLOWS_ENV] = 'enabled';
      expect(await listedIds(serviceFor(DEVELOPER))).toContain('reactory-dev.RunServerTests@1.0.0');
      expect(await listedIds(serviceFor(USER))).not.toContain('reactory-dev.RunServerTests@1.0.0');
      await expect(serviceFor(DEVELOPER).startWorkflow('reactory-dev.RunServerTests@1.0.0', { input: {} } as any))
        .resolves.toMatchObject({ id: 'instance-1' });
    });
  });
});

/**
 * REST routes for workflows, mounted at `/workflow` by the reactory-core module.
 *
 * Every route needs a signed-in caller and the roles its GraphQL equivalent
 * needs (see `workflowRouteAccess.ts`). Every handler goes through
 * `core.ReactoryWorkflowService@1.0.0` with the request's own context, so the
 * service's access checks apply exactly as they do for GraphQL: a workflow the
 * caller may not see, and a run that is not theirs (unless they administer or
 * operate workflows in its client), are answered for as unknown ones.
 *
 * A start through this router is recorded as an API start (`__origin.kind:
 * 'api'`) under the caller's identity, whatever the request body contains.
 */
import express from 'express';
import yaml from 'js-yaml';
import logger from '@reactory/server-core/logging';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import type { IReactoryWorkflowService } from '@reactory/server-modules/reactory-core/services/Workflow/types';
import { selectWorkflowByName } from '@reactory/server-modules/reactory-core/services/Workflow/workflowAccess';
import {
  RUN_AUTHORITY_KEY,
  RUN_IDENTITY_KEY,
  RUN_ORIGIN_KEY,
  type IWorkflowRunOrigin,
} from '@reactory/server-modules/reactory-core/workflow/WorkflowRunner/runStamp';
import { requireAnyRole, requireSignedInUser, WORKFLOW_ROUTE_ROLES } from './workflowRouteAccess';

export const WORKFLOW_SERVICE_ID = 'core.ReactoryWorkflowService@1.0.0';

/** The origin every start through this router is recorded with. */
export const REST_START_ORIGIN: IWorkflowRunOrigin = Object.freeze({ kind: 'api' }) as IWorkflowRunOrigin;

/** "Everything", for service list methods that page. */
const ALL = Number.MAX_SAFE_INTEGER;

const router = express.Router();

const asyncHandler = (fn: (req: any, res: express.Response) => Promise<any>): express.RequestHandler =>
  (req, res, next) => {
    Promise.resolve(fn(req, res)).catch(next);
  };

const workflowService = (req: any): IReactoryWorkflowService => {
  const service = req.context?.getService?.(WORKFLOW_SERVICE_ID) as IReactoryWorkflowService | undefined;
  if (!service) throw new Error('The workflow service is not available');
  return service;
};

const now = (): string => new Date().toISOString();

const queryText = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const positiveInt = (value: unknown, fallback: number): number => {
  const parsed = typeof value === 'string' ? parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const validateRequired = (fields: string[], data: any): string[] =>
  fields.filter((field) => !isPlainObject(data) || !data[field]);

/** Whether a service error says the thing asked for does not exist (or is not the caller's to see). */
const isNotFound = (message: unknown): boolean =>
  typeof message === 'string' && /not found|not registered/i.test(message);

/**
 * Answers a failed service call: 403 when the service refused the caller,
 * 404 when it reported the target unknown, else 500.
 */
const sendServiceError = (res: express.Response, error: any, what: string): void => {
  const message = error instanceof Error ? error.message : 'Unknown error';
  if (error instanceof InsufficientPermissions || error?.code === 'USER-401') {
    res.status(403).json({ error: 'Forbidden', message, timestamp: now() });
    return;
  }
  if (isNotFound(message)) {
    res.status(404).json({ error: 'Not found', message, timestamp: now() });
    return;
  }
  logger.error(`Workflow route: failed to ${what}`, error);
  res.status(500).json({ error: `Failed to ${what}`, message, timestamp: now() });
};

/**
 * Answers an operation the service reports as `{ success, message }`: 404 when
 * it reported the target unknown, else 400 (the operation could not be done).
 */
const sendOperationFailure = (res: express.Response, message: string | undefined): void => {
  if (isNotFound(message)) {
    res.status(404).json({ error: 'Not found', message, timestamp: now() });
    return;
  }
  res.status(400).json({ error: 'Operation failed', message, timestamp: now() });
};

/** `Map<workflowId, { count, lastError }>` as the list the REST answers have always carried. */
const errorList = (errors: unknown): Array<{ workflowId: string; errorCount: number; lastError: any }> => {
  const entries: Array<[string, any]> = errors instanceof Map
    ? Array.from(errors.entries())
    : (isPlainObject(errors) ? Object.entries(errors) : []);
  return entries.map(([workflowId, stats]) => ({
    workflowId,
    errorCount: stats?.count ?? 0,
    lastError: stats?.lastError,
  }));
};

const plainObject = (value: unknown): Record<string, any> => {
  if (value instanceof Map) return Object.fromEntries(value.entries());
  return isPlainObject(value) ? value : {};
};

/** Every schedule the service lists to the caller. */
const listSchedules = async (service: IReactoryWorkflowService): Promise<any[]> =>
  (await service.getWorkflowSchedules({ page: 1, limit: ALL }))?.schedules || [];

const findSchedule = async (service: IReactoryWorkflowService, scheduleId: string): Promise<any | undefined> =>
  (await listSchedules(service)).find((schedule: any) => schedule?.id === scheduleId);

/**
 * The start data: query parameters and the body, as before, without the run
 * stamp keys (the runner writes those itself).
 */
const startData = (query: unknown, body: unknown): Record<string, any> => {
  const data: Record<string, any> = { ...(isPlainObject(query) ? query : {}), ...(isPlainObject(body) ? body : {}) };
  delete data[RUN_IDENTITY_KEY];
  delete data[RUN_ORIGIN_KEY];
  delete data[RUN_AUTHORITY_KEY];
  return data;
};

/** The workflow id the service starts: `workflowId`, with `@version` added when given separately. */
const startTargetId = (workflowId: string, version: string | undefined): string =>
  (version && !workflowId.includes('@') ? `${workflowId}@${version}` : workflowId);

const versionOf = (workflowId: string): string => {
  const at = workflowId.lastIndexOf('@');
  return at > -1 ? workflowId.substring(at + 1) : '1.0.0';
};

const workflowSummary = (workflow: any) => ({
  nameSpace: workflow.nameSpace,
  name: workflow.name,
  version: workflow.version,
  category: workflow.category,
  autoStart: workflow.autoStart || false,
  hasProps: !!workflow.props,
  propsKeys: workflow.props ? Object.keys(workflow.props) : [],
});

// Every route below needs a signed-in caller.
router.use(requireSignedInUser);

// System status
router.get('/status', requireAnyRole(WORKFLOW_ROUTE_ROLES.monitor), asyncHandler(async (req, res) => {
  try {
    const status = await workflowService(req).getSystemStatus();
    const initialized = status?.system?.initialized === true;
    res.status(200).json({
      system: {
        initialized,
        status: initialized ? 'healthy' : 'initializing',
        timestamp: now(),
      },
      lifecycle: status?.lifecycle,
      errors: errorList(status?.errors),
      configuration: status?.configuration,
      security: status?.security,
    });
  } catch (error) {
    sendServiceError(res, error, 'retrieve system status');
  }
}));

// Workflow registry: only the workflows the caller may see.
router.get('/workflows', requireAnyRole(WORKFLOW_ROUTE_ROLES.user), asyncHandler(async (req, res) => {
  try {
    const nameSpace = queryText(req.query.nameSpace);
    const category = queryText(req.query.category);
    const search = queryText(req.query.search);

    const result = await workflowService(req).getWorkflows(
      { nameSpace, searchString: search },
      { page: 1, limit: ALL },
    );
    let workflows: any[] = result?.workflows || [];
    if (category) workflows = workflows.filter((workflow) => workflow?.category === category);

    res.status(200).json({
      workflows: workflows.map(workflowSummary),
      stats: { total: workflows.length },
      filters: {
        nameSpace: nameSpace || null,
        category: category || null,
        search: search || null,
      },
      timestamp: now(),
    });
  } catch (error) {
    sendServiceError(res, error, 'retrieve registered workflows');
  }
}));

router.get('/workflows/:nameSpace/:name', requireAnyRole(WORKFLOW_ROUTE_ROLES.user), asyncHandler(async (req, res) => {
  const { nameSpace, name } = req.params;
  const version = queryText(req.query.version);
  try {
    const result = await workflowService(req).getWorkflows(
      { nameSpace, name, ...(version ? { version } : {}) },
      { page: 1, limit: ALL },
    );
    // The newest version the caller may see, unless one was asked for.
    const workflow: any = selectWorkflowByName((result?.workflows || []) as any[], nameSpace, name, version);

    if (!workflow) {
      res.status(404).json({
        error: 'Not found',
        message: `Workflow ${nameSpace}.${name}${version ? `@${version}` : ''} not found`,
      });
      return;
    }

    res.status(200).json({
      nameSpace: workflow.nameSpace,
      name: workflow.name,
      version: workflow.version,
      category: workflow.category,
      autoStart: workflow.autoStart || false,
      hasProps: !!workflow.props,
      props: workflow.props || {},
      fullId: `${workflow.nameSpace}.${workflow.name}@${workflow.version}`,
    });
  } catch (error) {
    sendServiceError(res, error, 'retrieve workflow');
  }
}));

// Starting a workflow: the caller must be allowed to start it; the run is theirs.
router.post('/start/:workflowId', requireAnyRole(WORKFLOW_ROUTE_ROLES.user), asyncHandler(async (req, res) => {
  const { workflowId } = req.params;
  const target = startTargetId(workflowId, queryText(req.query.version));
  try {
    const instance: any = await workflowService(req).startWorkflow(
      target,
      startData(req.query, req.body) as any,
      { origin: { ...REST_START_ORIGIN } },
    );
    res.status(201).json({
      instanceId: instance?.id,
      workflowId,
      version: versionOf(target),
      status: 'started',
      timestamp: now(),
    });
  } catch (error) {
    sendServiceError(res, error, 'start workflow');
  }
}));

// Runs
router.get('/instance/:instanceId', requireAnyRole(WORKFLOW_ROUTE_ROLES.user), asyncHandler(async (req, res) => {
  try {
    const instance = await workflowService(req).getWorkflowInstance(req.params.instanceId);
    res.status(200).json(instance);
  } catch (error) {
    sendServiceError(res, error, 'retrieve workflow instance');
  }
}));

router.post('/instance/:instanceId/pause', requireAnyRole(WORKFLOW_ROUTE_ROLES.controlRun), asyncHandler(async (req, res) => {
  const { instanceId } = req.params;
  try {
    const result = await workflowService(req).pauseWorkflowInstance(instanceId);
    if (!result?.success) return sendOperationFailure(res, result?.message);
    res.status(200).json({ instanceId, status: 'paused', timestamp: now() });
  } catch (error) {
    sendServiceError(res, error, 'pause workflow instance');
  }
}));

router.post('/instance/:instanceId/resume', requireAnyRole(WORKFLOW_ROUTE_ROLES.controlRun), asyncHandler(async (req, res) => {
  const { instanceId } = req.params;
  try {
    const result = await workflowService(req).resumeWorkflowInstance(instanceId);
    if (!result?.success) return sendOperationFailure(res, result?.message);
    res.status(200).json({ instanceId, status: 'resumed', timestamp: now() });
  } catch (error) {
    sendServiceError(res, error, 'resume workflow instance');
  }
}));

router.delete('/instance/:instanceId', requireAnyRole(WORKFLOW_ROUTE_ROLES.controlRun), asyncHandler(async (req, res) => {
  const { instanceId } = req.params;
  const reason = queryText(isPlainObject(req.body) ? req.body.reason : undefined);
  try {
    const service = workflowService(req);
    const result = reason
      ? await service.cancelWorkflowInstance(instanceId, reason)
      : await service.cancelWorkflowInstance(instanceId);
    if (!result?.success) return sendOperationFailure(res, result?.message);
    res.status(200).json({
      instanceId,
      status: 'cancelled',
      reason: reason || 'User requested cancellation',
      timestamp: now(),
    });
  } catch (error) {
    sendServiceError(res, error, 'cancel workflow instance');
  }
}));

// Schedules
router.get('/schedules', requireAnyRole(WORKFLOW_ROUTE_ROLES.monitor), asyncHandler(async (req, res) => {
  try {
    const service = workflowService(req);
    const page = positiveInt(req.query.page, 1);
    const limit = positiveInt(req.query.limit, ALL);
    const result = await service.getWorkflowSchedules({ page, limit });
    const metrics = await service.getWorkflowMetrics();
    res.status(200).json({
      schedules: result?.schedules || [],
      pagination: result?.pagination,
      stats: metrics?.scheduler ?? null,
      timestamp: now(),
    });
  } catch (error) {
    sendServiceError(res, error, 'retrieve schedules');
  }
}));

// Creating a schedule through this router is not supported.
router.post('/schedules', requireAnyRole(WORKFLOW_ROUTE_ROLES.admin), asyncHandler(async (req, res) => {
  const missing = validateRequired(['id', 'name', 'workflowId', 'cron'], req.body);
  if (missing.length > 0) {
    res.status(400).json({
      error: 'Validation failed',
      message: `Missing required fields: ${missing.join(', ')}`,
    });
    return;
  }
  res.status(501).json({
    error: 'Not implemented',
    message: 'Schedule creation via API is not currently supported. Please create schedule configuration files in the schedules directory.',
  });
}));

// Registered before `/schedules/:scheduleId/...` for readability; the paths do not overlap.
router.post('/schedules/reload', requireAnyRole(WORKFLOW_ROUTE_ROLES.admin), asyncHandler(async (req, res) => {
  try {
    const service = workflowService(req);
    const result = await service.reloadSchedules();
    if (!result?.success) return sendOperationFailure(res, result?.message);
    const metrics = await service.getWorkflowMetrics();
    res.status(200).json({ status: 'reloaded', stats: metrics?.scheduler ?? null, timestamp: now() });
  } catch (error) {
    sendServiceError(res, error, 'reload schedules');
  }
}));

router.get('/schedules/:scheduleId', requireAnyRole(WORKFLOW_ROUTE_ROLES.monitor), asyncHandler(async (req, res) => {
  const { scheduleId } = req.params;
  try {
    const schedule = await findSchedule(workflowService(req), scheduleId);
    if (!schedule) {
      res.status(404).json({ error: 'Not found', message: `Schedule ${scheduleId} not found` });
      return;
    }
    res.status(200).json(schedule);
  } catch (error) {
    sendServiceError(res, error, 'retrieve schedule');
  }
}));

// Changing a schedule through this router is not supported.
router.put('/schedules/:scheduleId', requireAnyRole(WORKFLOW_ROUTE_ROLES.admin), asyncHandler(async (req, res) => {
  res.status(501).json({
    error: 'Not implemented',
    message: 'Schedule updates via API are not currently supported. Please modify schedule configuration files and reload schedules.',
  });
}));

/** Runs a schedule control operation on a schedule the caller can see. */
const scheduleControl = (
  operation: 'startSchedule' | 'stopSchedule',
  answer: (scheduleId: string) => Record<string, any>,
  what: string,
) => asyncHandler(async (req, res) => {
  const { scheduleId } = req.params;
  try {
    const service = workflowService(req);
    if (!(await findSchedule(service, scheduleId))) {
      res.status(404).json({ error: 'Not found', message: `Schedule ${scheduleId} not found` });
      return;
    }
    const result = await service[operation](scheduleId);
    if (!result?.success) return sendOperationFailure(res, result?.message);
    res.status(200).json({ ...answer(scheduleId), timestamp: now() });
  } catch (error) {
    sendServiceError(res, error, what);
  }
});

// Stops the schedule; the configuration file stays, as before.
router.delete('/schedules/:scheduleId', requireAnyRole(WORKFLOW_ROUTE_ROLES.admin), scheduleControl(
  'stopSchedule',
  (scheduleId) => ({
    scheduleId,
    status: 'stopped',
    message: 'Schedule stopped. To permanently delete, remove the configuration file and reload schedules.',
  }),
  'delete schedule',
));

router.post('/schedules/:scheduleId/start', requireAnyRole(WORKFLOW_ROUTE_ROLES.admin), scheduleControl(
  'startSchedule',
  (scheduleId) => ({ scheduleId, status: 'started' }),
  'start schedule',
));

router.post('/schedules/:scheduleId/stop', requireAnyRole(WORKFLOW_ROUTE_ROLES.admin), scheduleControl(
  'stopSchedule',
  (scheduleId) => ({ scheduleId, status: 'stopped' }),
  'stop schedule',
));

// Audit and monitoring
router.get('/audit', requireAnyRole(WORKFLOW_ROUTE_ROLES.admin), asyncHandler(async (req, res) => {
  try {
    const startDate = queryText(req.query.startDate);
    const endDate = queryText(req.query.endDate);
    const page = positiveInt(req.query.page, 1);
    const limit = positiveInt(req.query.limit, 50);
    const result = await workflowService(req).getWorkflowAuditLog(
      {
        userId: queryText(req.query.userId),
        action: queryText(req.query.action),
        resource: queryText(req.query.resource),
        ...(startDate ? { timestampFrom: new Date(startDate) } : {}),
        ...(endDate ? { timestampTo: new Date(endDate) } : {}),
      },
      { page, limit },
    );
    res.status(200).json({
      logs: result?.entries || [],
      pagination: result?.pagination,
      timestamp: now(),
    });
  } catch (error) {
    sendServiceError(res, error, 'retrieve audit logs');
  }
}));

router.get('/metrics', requireAnyRole(WORKFLOW_ROUTE_ROLES.monitor), asyncHandler(async (req, res) => {
  try {
    const service = workflowService(req);
    const metrics = await service.getWorkflowMetrics();
    const status = await service.getSystemStatus();
    res.status(200).json({
      system: {
        initialized: status?.system?.initialized === true,
        uptime: process.uptime(),
        timestamp: now(),
      },
      workflows: {
        lifecycle: metrics?.lifecycle,
        errors: errorList(metrics?.errors),
        scheduler: metrics?.scheduler ?? null,
      },
      configuration: metrics?.configuration,
      security: metrics?.security,
    });
  } catch (error) {
    sendServiceError(res, error, 'retrieve metrics');
  }
}));

router.get('/configs', requireAnyRole(WORKFLOW_ROUTE_ROLES.admin), asyncHandler(async (req, res) => {
  try {
    const workflowId = queryText(req.query.workflowId);
    const version = queryText(req.query.version);
    const format = queryText(req.query.format) || 'json';
    const result = await workflowService(req).getWorkflowConfigurations();
    const configurations = plainObject(result?.configurations);

    if (workflowId && version) {
      const config = configurations[`${workflowId}@${version}`];
      if (!config) {
        res.status(404).json({
          error: 'Not found',
          message: `Configuration for workflow ${workflowId}@${version} not found`,
        });
        return;
      }
      res.status(200).json(config);
      return;
    }

    if (format === 'yaml') {
      res.setHeader('Content-Type', 'text/yaml');
      res.status(200).send(yaml.dump(configurations));
      return;
    }

    res.status(200).json({
      configurations,
      validation: result?.validation ?? null,
      timestamp: now(),
    });
  } catch (error) {
    sendServiceError(res, error, 'retrieve configurations');
  }
}));

// Error handling middleware
router.use((error: any, req: any, res: any, next: any) => {
  logger.error('Workflow route error', error);

  if (res.headersSent) {
    return next(error);
  }

  res.status(500).json({
    error: 'Internal server error',
    message: error?.message || 'An unexpected error occurred',
    timestamp: now(),
  });
});

export default router;

/**
 * Sign-in and role gates for the `/workflow` REST router.
 *
 * Every route needs a signed-in caller, authenticated by the same JWT strategy
 * as the server's other protected Express routes. The anonymous token the
 * client holds before sign-in is refused: the JWT strategy accepts it and
 * returns a guest user, so passing the strategy alone is not enough.
 *
 * Each route then needs the roles its GraphQL equivalent in
 * `resolvers/Workflow/WorkflowResolver.ts` needs ("any of these roles in the
 * current client", the `@roles` decorator's rule). The roles are a first gate
 * only: the handlers go through `core.ReactoryWorkflowService@1.0.0`, which
 * decides per workflow and per run.
 */
import type express from 'express';
import passport from 'passport';
import logger from '@reactory/server-core/logging';

/** Role sets, named after what they allow, matching `WorkflowResolver.ts`. */
export const WORKFLOW_ROUTE_ROLES = Object.freeze({
  /** List, read and start workflows; read a run (`workflows`, `workflow`, `startWorkflow`, `workflowInstance`). */
  user: Object.freeze(['USER']),
  /** System status, metrics and schedule lists (`workflowSystemStatus`, `workflowMetrics`, `workflowSchedules`). */
  monitor: Object.freeze(['ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR']),
  /** Pause, resume and cancel a run (`pauseWorkflowInstance`, `resumeWorkflowInstance`, `cancelWorkflowInstance`). */
  controlRun: Object.freeze(['WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR']),
  /**
   * Create, change, start, stop and reload schedules; the audit log and the
   * workflow configurations (`createWorkflowSchedule`, `startSchedule`,
   * `reloadSchedules`, `workflowAuditLog`, `workflowConfigurations`, ...).
   */
  admin: Object.freeze(['ADMIN', 'WORKFLOW_ADMIN']),
});

/**
 * True when `user` is a real signed-in user: not missing, not the guest user
 * the JWT strategy returns for an anonymous token, and with an id.
 */
export function isSignedInUser(user: any): boolean {
  if (!user || typeof user !== 'object') return false;
  if (user.anon === true) return false;
  const id = user._id ?? user.id;
  if (id === undefined || id === null || id === '') return false;
  if (id === -1 || id === '-1' || id === 'ANON') return false;
  return true;
}

const unauthorized = (res: express.Response): void => {
  res.status(401).json({
    error: 'Unauthorized',
    message: 'Sign-in required',
    timestamp: new Date().toISOString(),
  });
};

/**
 * Authenticates the request with the `jwt` strategy and refuses it with 401
 * unless it carries a signed-in user. On success the user is on `req.user` and
 * on the request's Reactory context, as the GraphQL endpoint sets them.
 */
export const requireSignedInUser: express.RequestHandler = (req, res, next) => {
  passport.authenticate('jwt', { session: false }, (error: any, user: any) => {
    if (error) {
      next(error);
      return;
    }
    if (!isSignedInUser(user)) {
      unauthorized(res);
      return;
    }
    const request = req as any;
    request.user = user;
    if (!request.context) {
      logger.error('Workflow route: the request has no Reactory context');
      res.status(500).json({ error: 'context-error', message: 'The request has no context' });
      return;
    }
    request.context.user = user;
    if (request.partner) request.context.partner = request.partner;
    next();
  })(req, res, next);
};

/**
 * Refuses the request with 403 unless the caller holds at least one of
 * `roles` in the current client.
 */
export const requireAnyRole = (roles: readonly string[]): express.RequestHandler => (req, res, next) => {
  const context = (req as any).context;
  const permitted = typeof context?.hasRole === 'function'
    && roles.some((role) => context.hasRole(role) === true);
  if (permitted) {
    next();
    return;
  }
  res.status(403).json({
    error: 'Forbidden',
    message: `Requires one of the roles: ${roles.join(', ')}`,
    timestamp: new Date().toISOString(),
  });
};

import Reactory from "@reactorynet/reactory-core";

/**
 * Creates the logger that is handed to a service. Every entry goes through the
 * context, tagged with the fully qualified name of the service.
 *
 * @param context - the context the service was created with
 * @param serviceName - the fully qualified service name, `nameSpace.name@version`
 */
export const createServiceLogger = (
  context: Reactory.Server.IReactoryContext,
  serviceName: string,
): Reactory.Service.ServiceLogger => ({
  log: (message: string, meta: Reactory.Service.LoggingMeta = null, type: Reactory.Service.LOG_TYPE = "debug") => {
    context.log(`${message}`, meta, type, serviceName);
  },
  debug: (message: string, meta: Reactory.Service.LoggingMeta = null) => {
    context.debug(` ${message}`, meta, serviceName);
  },
  info: (message: string, meta: Reactory.Service.LoggingMeta = null) => {
    context.info(`${message}`, meta, serviceName);
  },
  warn: (message: string, meta: Reactory.Service.LoggingMeta = null) => {
    context.warn(`${message}`, meta, serviceName);
  },
  error: (message: string, error?: Error, meta: Reactory.Service.LoggingMeta = {}) => {
    context.error(`${message}`, { error: error, ...meta }, serviceName);
  },
});

/**
 * Gives a service a logger when it does not have one. Services declare a
 * `logger` field and rely on it being set before any of their methods run, so
 * every path that creates a service has to call this. A logger that the service
 * set itself is kept.
 *
 * Call it after the name, namespace and version of the service are set: they
 * are the source of the log entries.
 */
export const ensureServiceLogger = (
  svc: any,
  context: Reactory.Server.IReactoryContext,
): void => {
  if (!svc.logger || typeof svc.logger !== "object") {
    svc.logger = createServiceLogger(
      context,
      `${svc.nameSpace}.${svc.name}@${svc.version}`,
    );
  }
};

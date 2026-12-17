import Reactory from "@reactorynet/reactory-core";
import logger from "@reactory/server-core/logging";
import modules from "@reactory/server-core/modules";
import ApiError from "@reactory/server-core/exceptions";
import { ensureServiceLogger } from "@reactory/server-core/services/serviceLogger";
import { log } from "console";

type DependencySetter = <T>(deps: T) => void;

/**
 * services array
 */
export const services: Reactory.Service.IReactoryServiceDefinition<any>[] = [];
/**
 * services id map
 */
export const serviceRegister: Reactory.Service.IReactoryServiceRegister = {};

const instances: any = {};

/**
 * We load the enabled module service details into a map and array.
 */
modules.enabled.forEach((installedModule: Reactory.Server.IReactoryModule) => {
  try {
    if (installedModule && installedModule.services) {
      if (installedModule.services) {
        logger.debug(
          `Module ${installedModule.name}: (${installedModule.services.length}) services installed`,
        );
        installedModule.services.forEach(
          (
            serviceDefinition:
              | Reactory.Service.IReactoryServiceDefinition<any>
              | any,
          ) => {
            let $service = serviceDefinition;
            if (
              typeof $service === "function" &&
              $service?.prototype?.reactory
            ) {
              $service = ($service as any).prototype.reactory;
            }
            logger.debug(`🔁 ${$service.id} [${$service.serviceType}]`);
            services.push($service);
            serviceRegister[$service.id] = $service;
          },
        );
      }
    } else {
      logger.debug(
        `Module ${installedModule || "NULL-MODULE!"} has no services available`,
      );
    }
  } catch (serviceInstallError) {
    logger.error(`Service install error: ${serviceInstallError.message}`, {
      serviceInstallError,
    });
  }
});

const getAlias = (id: string) => {
  const [fullname, _] = id.split("@");
  const [__, name] = fullname.split(".");

  return name;
};

/**
 * Returns a service based on the service id and injects any properties required into the service.
 * @param serviceId - The string id
 * @param props - The props we want to pass to the service.
 * @param context - The request context that needs to be passed to te service.
 * @param lifeCycle - The service life cycle we want to use for this service.
 * @returns
 */
export const getService = (
  serviceId: string,
  props: any = {},
  context: Reactory.Server.IReactoryContext,
  lifeCycle: Reactory.Service.SERVICE_LIFECYCLE = "instance",
): any => {
  if (serviceRegister[serviceId]) {
    const svcDef = serviceRegister[serviceId];
    let $deps: any = {}; //holder for the dependencies.

    /**
     * Internal helper function to append our dependencies for this service.
     * @param dep
     */
    const append_deps = (dep: string | { alias: string; id: string }) => {
      let alias = null;
      let $id: string | { alias: string; id: string } = dep;

      if (typeof dep === "string") {
        alias = getAlias(dep as string);
        $id = dep as string;
      }

      if (typeof dep === "object") {
        if (dep.alias) alias = dep.alias;
        if (dep.id) $id = dep.id;
      }

      const hasIt = serviceRegister[$id as string] !== undefined;
      if (hasIt === true) {
        $deps[alias] = getService($id as string, props, context);
      } else {
        context.log(
          `🚨 Dependency not found 🚨`,
          { service_id: serviceId, props, missing: dep },
          "warning",
        );
      }
    };

    if (svcDef.dependencies && svcDef.dependencies.length > 0) {
      svcDef.dependencies.forEach((dep) => {
        append_deps(dep);
      });
    }

    const request_key = `svc_request::${serviceId}`;

    /**
     * Check if the service is in the request context state
     */
    if (
      context.state[request_key] !== null &&
      context.state[request_key] !== undefined &&
      lifeCycle === "request"
    ) {
      context.log(
        `Found Service Instance matching key ${request_key}`,
        "debug",
      );
      return context.state[request_key];
    }

    /**
     * Check if the service is a singleton which will be for services
     * that are for the entire life period of the service uptime.
     */
    const singleton_key = `svc_instance::${serviceId}`;
    if (instances[singleton_key] && lifeCycle === "singleton") {
      context.log(`Service singleton instance found`);
      return instances[singleton_key];
    }

    const svc: Reactory.Service.IReactoryService = serviceRegister[
      serviceId
    ].service(
      { ...props, $services: serviceRegister, $dependencies: $deps },
      context,
    );
    //try to auto bind services with property setter binders.
    Object.keys($deps).forEach((dependcyAlias: string) => {
      let isSet = false;
      if (!isSet) {
        const setterName = `set${dependcyAlias.substring(0, 1).toUpperCase()}${dependcyAlias.substring(1)}`;
        if (
          ((svc as any)?.[setterName] as DependencySetter) &&
          typeof ((svc as any)?.[setterName] as DependencySetter) === "function"
        ) {
          try {
            // Call the setter function
            //@ts-ignore
            svc[setterName]($deps[dependcyAlias]);
          } catch (setterError) {
            // if there is an error, we log it and continue
            // we set the dependency on the service object
            // directly.
            //@ts-ignore
            svc[dependcyAlias] = $deps[dependcyAlias];
            context.warn(
              `🚨 Setter error ${setterName}; ${setterError?.message ?? "Unknown"} 🚨`,
              { service_id: serviceId, props, setterError },
              "warning",
            );
          }
        } else {
          // if there is no setter function, we set the dependency on the service object
          // directly.
          //@ts-ignore
          svc[dependcyAlias] = $deps[dependcyAlias];
        }
      }
    });

    if (
      context.state[request_key] === null &&
      context.state[request_key] === undefined &&
      lifeCycle === "request"
    ) {
      context.log(
        ` 🔥🔥 Setting Request service key ${request_key} 🔥🔥`,
        { svc: svc },
        "debug",
      );
      context.state[request_key] = svc;
    }

    if (
      lifeCycle === "singleton" &&
      (null === instances[singleton_key] ||
        undefined === instances[singleton_key])
    ) {
      instances[singleton_key] = svc;
    }
    // ensure that the service has the correct name, namespace and version
    svc.name = svcDef.name;
    svc.nameSpace = svcDef.nameSpace;
    svc.version = svcDef.version;
    // add a logger to the service if it doesn't have one
    ensureServiceLogger(svc, context);
    return svc;
  } else {
    throw new ApiError(`Service ${serviceId} not found in service registry.`);
  }
};

/**
 * How long startServices waits for an onStartup once an earlier service failed.
 */
export const STARTUP_WAIT_AFTER_FAILURE_MS = 10_000;

/**
 * Waits for a service to start, but no longer than the given time. A service
 * that takes longer is not stopped: how it ends is logged when it does.
 * @returns true when the service started in time. Rejects when it failed in time.
 */
const startedWithin = async (
  startup: Promise<unknown>,
  ms: number,
  serviceId: string,
): Promise<boolean> => {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  let started: boolean;
  try {
    started = await Promise.race([startup.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (!started) {
    logger.error(
      `Service ${serviceId} did not start within ${ms / 1000} seconds, continuing with the next service`,
    );
    startup.then(
      () => logger.info(`Service ${serviceId} started late`),
      (error) => logger.error(`Service ${serviceId} failed after the wait for it ended`, error),
    );
  }
  return started;
};

/**
 * Used to initiate services at start of application that requires some pre-loading management.
 * Use cases here may be to check if other systems are online or fetch new remote configuration data.
 * Services that expose the onStartup method will be executed, one after the other.
 *
 * A service that cannot be created, or whose onStartup throws, is logged and the
 * services after it are still started. Those may need the one that failed and wait
 * for it without end (a queue waits for Redis, for example), which would keep the
 * server from coming up. So after the first failure the wait for each service is
 * limited; without a failure there is no limit.
 * @param props
 * @param context
 * @returns true when every service started, false when at least one failed.
 */
export const startServices = async (
  props: any,
  context: Reactory.Server.IReactoryContext,
): Promise<boolean> => {
  const failed: string[] = [];
  for (const service of services) {
    try {
      if (!service || !service.id) {
        logger.warn(
          `Service definition is missing or does not have an id. Skipping service startup.`,
          { service },
        );
        continue;
      }
      logger.debug(`Initializing service ${service.id} (${service.name})`);
      const instance = getService(service?.id as string, props, context);
      logger.debug(`Starting service ${service.id} (${service.name})`, {
        service,
      });

      if (!instance) {
        logger.warn(
          `Service instance for ${service.id} could not be created. Skipping service startup.`,
          { service },
        );
        continue;
      }

      if (instance.onStartup && typeof instance.onStartup === "function") {
        try {
          if (failed.length === 0) {
            await instance.onStartup(context);
          } else {
            const started = await startedWithin(
              Promise.resolve(instance.onStartup(context)),
              STARTUP_WAIT_AFTER_FAILURE_MS,
              service.id,
            );
            if (!started) failed.push(service.id);
          }
        } catch (serviceStartupError) {
          logger.error(
            `An error occured while starting service ${service.id}, please check log for details`,
            serviceStartupError,
          );
          failed.push(service.id);
        }
      }
    } catch (serviceError) {
      logger.error(
        `An error occured while initializing service ${service.id}, please check log for details`,
        serviceError,
      );
      failed.push(service.id);
    }
  }

  if (failed.length > 0) {
    logger.error(
      `${failed.length} of ${services.length} services failed to start: ${failed.join(", ")}`,
    );
  }
  return failed.length === 0;
};

/**
 * Stops the services that expose the onStop function. This is useful for services that need to send
 * a pre-shutdown notification to other system.
 * @param props
 * @param context
 * @returns
 */
export const stopServices = async (
  props: any,
  context: any,
): Promise<boolean> => {
  try {
    let startup_promises: Promise<void>[] = [];

    services.forEach(
      (service: Reactory.Service.IReactoryServiceDefinition<any>) => {
        const instance = getService(service.id, props, context);

        if (instance.onShutdown) {
          startup_promises.push(
            (
              instance as Reactory.Service.IReactoryShutdownAwareService
            ).onShutdown(),
          );
        }
      },
    );

    await Promise.all(startup_promises).then();

    return Promise.resolve(true);
  } catch (serviceStartupError) {
    logger.error(
      "An error occured while shutting down services, please check log for details",
      serviceStartupError,
    );
    return Promise.resolve(false);
  }
};

export const listServices = (
  filter: Reactory.Server.ReactoryServiceFilter,
): Reactory.Service.IReactoryServiceDefinition<any>[] => {
  let filtered: Reactory.Service.IReactoryServiceDefinition<any>[] = services;

  if (filter.id) {
    filtered = filtered.filter(
      (svc: Reactory.Service.IReactoryServiceDefinition<any>) =>
        svc.id === filter.id,
    );
  }

  if (filter.name) {
    filtered = filtered.filter(
      (svc: Reactory.Service.IReactoryServiceDefinition<any>) =>
        svc.name === filter.name,
    );
  }

  if (filter.type) {
    filtered = filtered.filter(
      (svc: Reactory.Service.IReactoryServiceDefinition<any>) =>
        svc.serviceType === filter.type,
    );
  }

  if (filter.lifeCycle) {
    filtered = filtered.filter(
      (svc: Reactory.Service.IReactoryServiceDefinition<any>) =>
        svc.lifeCycle === filter.lifeCycle,
    );
  }

  return filtered;
};

export default services;

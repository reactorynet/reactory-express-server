import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import ApiError, { InsufficientPermissions } from '@reactory/server-core/exceptions';
import ReactoryClient from '../models/ReactoryClient';
import { canAdministerServer } from '../utils/partnerAuthority';
import type { ReactoryAuditService } from './ReactoryAuditService';
import {
  buildEnvironmentDefinitions,
  describeEnvironmentVariable,
  searchEnvironmentDefinitions,
  IEnvironmentVariable,
  IEnvironmentVariableDefinition,
} from '../environment';

export const ENVIRONMENT_SERVICE_ID = 'core.ReactoryEnvironmentService@1.0.0';

const AUDIT_SERVICE_ID = 'core.ReactoryAuditService@1.0.0';
const REDACTED = '[REDACTED]';
const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;

/**
 * For each variable with a change running or waiting, the end of its last
 * change. These promises never reject, and a key leaves the map when its last
 * change ends.
 */
const changesInProgress = new Map<string, Promise<void>>();

/**
 * Runs the changes of one variable one after another, in the order they come,
 * whichever service instance takes them. A change that cannot be recorded then
 * puts back the value from before it, and never undoes a later change.
 * Changes of different variables do not wait for each other.
 */
const changeInTurn = <T>(key: string, change: () => Promise<T>): Promise<T> => {
  const result = (changesInProgress.get(key) ?? Promise.resolve()).then(change);
  // The next change waits for this one to end, whether it succeeds or fails.
  const ended = result.then(
    () => undefined,
    () => undefined,
  );
  changesInProgress.set(key, ended);
  void ended.then(() => {
    if (changesInProgress.get(key) === ended) changesInProgress.delete(key);
  });
  return result;
};

export interface IEnvironmentVariableQuery {
  search?: string | null;
  paging?: { page?: number | null; pageSize?: number | null } | null;
}

export interface IEnvironmentVariablePage {
  paging: { page: number; pageSize: number; total: number; hasNext: boolean };
  variables: IEnvironmentVariable[];
}

/**
 * Lets administrators inspect and correct the environment variables that the
 * loaded modules declare.
 *
 * A change applies to the running process only. It is lost when the server
 * restarts, it does not reach other server processes, and code that read the
 * variable at startup keeps the value it read.
 */
export class ReactoryEnvironmentService implements Reactory.Service.IReactoryDefaultService {
  name: string = 'ReactoryEnvironmentService';
  nameSpace: string = 'core';
  version: string = '1.0.0';
  description: string = 'Lists and updates the environment variables the loaded modules use';

  context: Reactory.Server.IReactoryContext;

  constructor(_props: unknown, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  /** A page of variables, sorted by key. Secrets come without their value. */
  @roles(['ADMIN'])
  async listVariables(query: IEnvironmentVariableQuery = {}): Promise<IEnvironmentVariablePage> {
    const page = Math.max(1, Math.floor(query.paging?.page || 1));
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(query.paging?.pageSize || DEFAULT_PAGE_SIZE)));
    const matches = searchEnvironmentDefinitions(buildEnvironmentDefinitions(this.context.modules), query.search);
    const start = (page - 1) * pageSize;

    return {
      paging: { page, pageSize, total: matches.length, hasNext: start + pageSize < matches.length },
      variables: matches.slice(start, start + pageSize).map((definition) => describeEnvironmentVariable(definition)),
    };
  }

  /**
   * Refuses everyone who does not administer the whole server. The process is
   * shared by all applications on it, and some variables, such as the secret
   * that signs sessions, protect every one of them.
   */
  private async assertCanChangeServer(): Promise<void> {
    const applications = await ReactoryClient.find({}, { _id: 1 }).lean().exec();
    if (canAdministerServer(this.context.user, applications.map(({ _id }: { _id: unknown }) => _id))) return;
    throw new InsufficientPermissions(
      'Environment variables apply to every application on this server. To change one you must be an administrator of all of them, or a system administrator.',
    );
  }

  /**
   * Sets a declared variable in this process and records the change in the
   * audit log. The previous value is put back when the change cannot be recorded.
   * Changes of the same variable wait for each other.
   *
   * ADMIN alone is not enough: it is a role in one application.
   */
  @roles(['ADMIN'])
  async setVariable(key: string, value: string): Promise<IEnvironmentVariable> {
    const definition = buildEnvironmentDefinitions(this.context.modules).find((candidate) => candidate.key === key);
    // Only declared variables can be changed, so this is not a way to set
    // arbitrary process settings such as NODE_OPTIONS.
    if (!definition) throw new ApiError(`${key} is not an environment variable that a loaded module declares`);
    if (typeof value !== 'string') throw new ApiError(`The value for ${key} must be text`);
    await this.assertCanChangeServer();

    return changeInTurn(key, () => this.applyChange(definition, value));
  }

  /**
   * Reads, sets and records one change. It must run inside changeInTurn: if
   * another change of the variable started while this one waited for the audit
   * log, putting back the previous value would undo that change.
   */
  private async applyChange(definition: IEnvironmentVariableDefinition, value: string): Promise<IEnvironmentVariable> {
    const { key } = definition;
    const previous = process.env[key];
    const before = describeEnvironmentVariable(definition);
    process.env[key] = value;
    const after = describeEnvironmentVariable(definition);
    const secret = before.secret || after.secret;
    const auditValue = (raw: string | undefined) => (secret && raw ? REDACTED : raw ?? null);

    try {
      await this.context.getService<ReactoryAuditService>(AUDIT_SERVICE_ID).logAuditEvent({
        action: 'environment.variable.update',
        source: ENVIRONMENT_SERVICE_ID,
        eventType: 'update',
        resourceType: 'EnvironmentVariable',
        resourceId: key,
        before: { key, value: auditValue(previous) },
        after: { key, value: auditValue(value) },
        metadata: { secret, modules: definition.modules },
        actorType: 'admin',
        moduleName: 'reactory-core',
        moduleVersion: '1.0.0',
      });
    } catch (error) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
      this.context.error(`Could not record the change to ${key}, so it was undone`, { error });
      throw new ApiError(`${key} was not changed, because the change could not be recorded in the audit log`);
    }

    this.context.info(`Environment variable ${key} was changed`);
    return after;
  }

  onStartup(): Promise<void> {
    return Promise.resolve();
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(context: Reactory.Server.IReactoryContext): boolean {
    this.context = context;
    return true;
  }
}

export const ReactoryEnvironmentServiceDefinition: Reactory.Service.IReactoryServiceDefinition<ReactoryEnvironmentService> = {
  id: ENVIRONMENT_SERVICE_ID,
  name: 'ReactoryEnvironmentService',
  nameSpace: 'core',
  version: '1.0.0',
  description: 'Lists and updates the environment variables the loaded modules use',
  service: (props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) =>
    new ReactoryEnvironmentService(props, context),
  serviceType: 'data',
  dependencies: [],
  tags: ['environment', 'configuration', 'administration'],
};

export default ReactoryEnvironmentServiceDefinition;

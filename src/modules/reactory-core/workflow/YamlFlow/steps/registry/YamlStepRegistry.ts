/**
 * Registry for managing YAML workflow step types
 * Handles registration, creation, and validation of step implementations
 */

import { 
  IYamlStep, 
  StepConstructor, 
  StepMetadata, 
  StepRegistrationOptions 
} from '../interfaces/IYamlStep';
import { StepCreationParams } from '../../types/WorkflowDefinition';

// Import core step implementations
import { ApiCallStep } from '../core/ApiCallStep';
import { CliCommandStep } from '../core/CliCommandStep';
import { ConditionStep } from '../core/ConditionStep';
import { DataTransformationStep } from '../core/DataTransformationStep';
import { DelayStep } from '../core/DelayStep';
import { EndStep } from '../core/EndStep';
import { FileOperationStep } from '../core/FileOperationStep';
import { ForEachStep } from '../core/ForEachStep';
import { LogStep } from '../core/LogStep';
import { GraphQLMutationStep } from '../core/GraphQLMutationStep';
import { ServiceInvokeStep } from '../core/ServiceInvokeStep';
import { InvokeWorkflowStep } from '../core/InvokeWorkflowStep';
import { TelemetryStep } from '../core/TelemetryStep';
import { ValidationStep } from '../core/ValidationStep';
import { StartStep } from '../core/StartStep';
import { TaskStep } from '../core/TaskStep';
import { ParallelStep } from '../core/ParallelStep';
import { WhileStep } from '../core/WhileStep';
import { CustomStep } from '../core/CustomStep';
import { JoinStep } from '../core/JoinStep';
import { GraphQLStep } from '../core/GraphQLStep';
import { GRPCStep } from '../core/GRPCStep';
import { UserActivityStep } from '../core/UserActivityStep';
import { GraphQLQueryStep } from '../core/GraphQLQueryStep';
import { EmailStep } from '../core/EmailStep';
import { TodoStep } from '../core/TodoStep';
import { SearchStep } from '../core/SearchStep';
import { SetVariableStep } from '../core/SetVariableStep';
import { MongoQueryStep } from '../core/MongoQueryStep';
import { MongoWriteStep } from '../core/MongoWriteStep';
import { UserLookupStep } from '../core/UserLookupStep';
import { MySqlStep } from '../core/MySqlStep';
import { PostgresSQLStep } from '../core/PostgresSQLStep';
import { MSSQLStep } from '../core/MSSQLStep';
import { CrossInstanceVariableStep } from '../core/CrossInstanceVariableStep';
import { PythonScriptStep } from '../core/PythonScriptStep';
import {
  IWorkflowStepDesignerDefinition,
  IWorkflowStepCatalogEntry,
} from '../../types/StepDesignerDefinition';
import {
  IStepTrustLookup,
  StepTrustLevel,
  normaliseStepTrust,
} from '../../types/StepTrust';

/** Registry metadata extended with the optional designer definition + source. */
type RegisteredStepMetadata = StepMetadata & {
  definition?: IWorkflowStepDesignerDefinition;
  source?: 'core' | 'module';
};

/**
 * Central registry for all YAML workflow step types
 * Manages step registration, creation, and validation
 */
export class YamlStepRegistry implements IStepTrustLookup {
  /** Map of step type to metadata */
  private steps: Map<string, RegisteredStepMetadata> = new Map();
  
  /**
   * Constructor - automatically registers default core steps
   */
  constructor() {
    this.registerDefaultSteps();
  }
  
  /**
   * Register a new step type
   * @param stepType - Unique identifier for the step type
   * @param constructor - Constructor function for the step class
   * @param options - Registration options. `options.trust` says whether the step
   *   may run in a restricted definition; omitted means `privileged`, so a module
   *   step stays closed until it is reviewed and registered as `safe`.
   */
  public registerStep(
    stepType: string,
    constructor: StepConstructor,
    options: StepRegistrationOptions = {},
    definition?: IWorkflowStepDesignerDefinition,
    source: 'core' | 'module' = 'core'
  ): void {
    if (this.steps.has(stepType) && !options.force) {
      throw new Error(`Step type "${stepType}" is already registered`);
    }

    const metadata: RegisteredStepMetadata = {
      stepType,
      constructor,
      options,
      trust: normaliseStepTrust(options.trust),
      acceptsSecrets: options.acceptsSecrets === true,
      registeredAt: new Date(),
      definition,
      source,
    };

    this.steps.set(stepType, metadata);
  }

  /**
   * Return the catalog of all registered step types, including any designer
   * definitions modules contributed. Surfaced to the Visual Workflow Designer
   * via the `workflowStepCatalog` GraphQL query so module steps render in the UI.
   */
  public getStepCatalog(): IWorkflowStepCatalogEntry[] {
    return Array.from(this.steps.values())
      .map((m) => ({
        stepType: m.stepType,
        description: m.options?.description,
        version: m.options?.version,
        source: m.source || 'core',
        trust: m.trust,
        acceptsSecrets: m.acceptsSecrets,
        definition: m.definition,
      }))
      .sort((a, b) => a.stepType.localeCompare(b.stepType));
  }

  /**
   * Trust level of a step type. A type that is not registered is privileged, so
   * nothing unknown can pass a restricted check.
   */
  public getStepTrust(stepType: string): StepTrustLevel {
    return this.steps.get(stepType)?.trust ?? 'privileged';
  }

  /**
   * Whether a step type may refer to keychain secrets. False for a type that is
   * not registered, and for every type not registered with `acceptsSecrets: true`.
   */
  public acceptsSecrets(stepType: string): boolean {
    return this.steps.get(stepType)?.acceptsSecrets === true;
  }
  
  /**
   * Check if a step type is registered
   * @param stepType - Step type to check
   * @returns True if registered
   */
  public hasStep(stepType: string): boolean {
    return this.steps.has(stepType);
  }
  
  /**
   * Get the constructor for a registered step type
   * @param stepType - Step type to get
   * @returns Constructor function
   */
  public getStepClass(stepType: string): StepConstructor {
    const metadata = this.steps.get(stepType);
    if (!metadata) {
      throw new Error(`Step type "${stepType}" is not registered`);
    }
    return metadata.constructor;
  }
  
  /**
   * Get list of all registered step types
   * @returns Array of step type names
   */
  public getRegisteredSteps(): string[] {
    return Array.from(this.steps.keys()).sort();
  }
  
  /**
   * Create a step instance from creation parameters.
   *
   * Resolves the effective `config` and `inputs` from the creation params,
   * then instantiates the step class with both values.
   *
   * @param params - Step creation parameters
   * @returns Created step instance
   */
  public createStep(params: StepCreationParams): IYamlStep {
    const { config, inputs } = this.resolveConfigAndInputs(params);
    // BaseYamlStep accepts an optional third `inputs` argument; the published
    // IStepConstructor type only declares (id, config), so widen it here.
    const StepClass = this.getStepClass(params.type) as new (
      id: string,
      config: Record<string, any>,
      inputs?: Record<string, any>
    ) => IYamlStep;
    const step = new StepClass(params.id, config, inputs);

    // Validate configuration if the step supports it
    if (typeof step.validateConfig === 'function') {
      const validation = step.validateConfig(config);
      if (!validation.valid) {
        throw new Error(
          `Step configuration validation failed: ${validation.errors.join(', ')}`
        );
      }
    }

    return step;
  }

  /**
   * Resolve the effective config and inputs for a step.
   *
   * `config` = static, step-type-specific configuration
   * `inputs` = dynamic parameters with variable substitution
   *
   * For backward compatibility, if only `inputs` is provided (e.g. from
   * the YAML designer which stores config in the `inputs` field as a JSON
   * string), it is treated as `config`.
   */
  private resolveConfigAndInputs(params: StepCreationParams): {
    config: Record<string, any>;
    inputs: Record<string, any>;
  } {
    let config: Record<string, any> = {};
    let inputs: Record<string, any> = {};

    // Resolve config
    if (
      params.config &&
      typeof params.config === 'object' &&
      Object.keys(params.config).length > 0
    ) {
      config = { ...params.config };
    }

    // Collect top-level step properties that are not standard metadata keys
    const standardKeys = new Set(['id', 'type', 'config', 'inputs', 'label', 'dependsOn', 'outputVariable', 'name', 'source', 'description']);
    for (const key of Object.keys(params)) {
      if (!standardKeys.has(key) && (params as any)[key] !== undefined) {
        config[key] = (params as any)[key];
      }
    }

    // Resolve inputs
    const rawInputs = params.inputs;
    if (rawInputs != null) {
      if (typeof rawInputs === 'string') {
        try {
          const parsed = JSON.parse(rawInputs);
          if (parsed && typeof parsed === 'object') {
            // If config is empty, treat parsed inputs as config (backward compat)
            if (Object.keys(config).length === 0) {
              config = { ...parsed, ...config };
            } else {
              inputs = parsed;
            }
          }
        } catch {
          // Not valid JSON — store as raw wrapper in inputs
          inputs = { raw: rawInputs };
        }
      } else if (typeof rawInputs === 'object') {
        // If config is empty, treat object inputs as config (backward compat)
        if (Object.keys(config).length === 0) {
          config = { ...rawInputs, ...config };
        } else {
          inputs = rawInputs;
        }
      }
    }

    return { config, inputs };
  }
  
  /**
   * Get metadata for a registered step type
   * @param stepType - Step type to get metadata for
   * @returns Step metadata
   */
  public getStepMetadata(stepType: string): StepMetadata {
    const metadata = this.steps.get(stepType);
    if (!metadata) {
      throw new Error(`Step type "${stepType}" is not registered`);
    }
    return { ...metadata }; // Return copy to prevent modification
  }
  
  /**
   * Unregister a step type
   * @param stepType - Step type to unregister
   */
  public unregisterStep(stepType: string): void {
    if (!this.steps.has(stepType)) {
      throw new Error(`Step type "${stepType}" is not registered`);
    }
    this.steps.delete(stepType);
  }
  
  /**
   * Clear all registered steps
   */
  public clear(): void {
    this.steps.clear();
  }
  
  /**
   * Get registry statistics
   * @returns Registry statistics
   */
  public getStats(): {
    totalSteps: number;
    coreSteps: number;
    customSteps: number;
    stepsByType: Record<string, number>;
  } {
    const allSteps = Array.from(this.steps.keys());
    const coreSteps = ['log', 'delay', 'validation', 'data_transformation', 'api_call', 'cli_command', 'file_operation'];
    
    return {
      totalSteps: allSteps.length,
      coreSteps: allSteps.filter(step => coreSteps.includes(step)).length,
      customSteps: allSteps.filter(step => !coreSteps.includes(step)).length,
      stepsByType: allSteps.reduce((acc, step) => {
        acc[step] = 1;
        return acc;
      }, {} as Record<string, number>)
    };
  }
  
  /**
   * Register all default core step types.
   *
   * Each registration states its trust level. A step is `safe` only when it works
   * on the run's own data and nothing else: it cannot reach the file system, a
   * shell, a database, the network, another workflow instance's data or arbitrary
   * server code, and it does not evaluate code the author supplied. Everything
   * else is `privileged` and cannot run in a restricted (user-authored)
   * definition. The comment above each group gives the reason. Do not mark a step
   * safe without re-reading its implementation, and for a structural step also
   * the way YamlFlowBuilder interprets it.
   * @private
   */
  private registerDefaultSteps(): void {
    // ── Safe: work on the run's own data only ────────────────────────────────

    // Writes the resolved message to the instance log and the server log.
    this.registerStep('log', LogStep, {
      description: 'Log messages during workflow execution',
      version: '1.0.0',
      trust: 'safe',
    });

    // Waits in-process up to a minute, longer in the engine's durable sleep.
    // Restricted runs are capped at REACTORY_WORKFLOW_RESTRICTED_MAX_DELAY_MS
    // (default 30 days).
    this.registerStep('delay', DelayStep, {
      description: 'Add delays between workflow steps',
      version: '1.0.0',
      trust: 'safe',
    });

    // Checks run data against a schema or rules. Patterns are compiled with
    // RegExp, never evaluated as code. Restricted runs test them with length
    // limits and a time bound (policy/BoundedRegex.ts).
    this.registerStep('validation', ValidationStep, {
      description: 'Validate data against schemas',
      version: '1.0.0',
      trust: 'safe',
    });

    // Fixed operations (filter, map, sort, group, aggregate, merge, extract and a
    // fixed set of custom functions) over run data; filter conditions are parsed
    // by a pattern, not evaluated. Results go to run variables.
    this.registerStep('data_transformation', DataTransformationStep, {
      description: 'Transform and manipulate data',
      version: '1.0.0',
      trust: 'safe',
    });

    // Markers that only log and echo their config.
    this.registerStep('start', StartStep, {
      description: 'Workflow entry point',
      version: '1.0.0',
      trust: 'safe',
    });

    this.registerStep('end', EndStep, {
      description: 'Workflow exit point',
      version: '1.0.0',
      trust: 'safe',
    });

    // Echoes its resolved configuration; it does not run anything.
    this.registerStep('task', TaskStep, {
      description: 'Generic task execution',
      version: '1.0.0',
      trust: 'safe',
    });

    // Containers: the builder walks their child steps without evaluating any
    // expression, and every child is checked on its own.
    this.registerStep('parallel', ParallelStep, {
      description: 'Execute branches concurrently',
      version: '1.0.0',
      trust: 'safe',
    });

    this.registerStep('join', JoinStep, {
      description: 'Wait for parallel branches to complete',
      version: '1.0.0',
      trust: 'safe',
    });

    // Saga step (workflow-es transactional block with compensation). Structural:
    // the builder never instantiates the step class for it.
    this.registerStep('saga', CustomStep, {
      description: 'Transactional body with compensation on failure',
      version: '1.0.0',
      trust: 'safe',
    });

    // Reads and writes the run's own variables. Its `env` source reads the
    // instance `env`, never process.env.
    this.registerStep('set_variable', SetVariableStep, {
      description: 'Set, get or delete workflow-scoped variables',
      version: '1.0.0',
      trust: 'safe',
    });

    // To-do lists kept in the run's own variables.
    this.registerStep('todo', TodoStep, {
      description: 'Create, update and query workflow to-do items',
      version: '1.0.0',
      trust: 'safe',
    });

    // ── Branching and loops ──────────────────────────────────────────────────
    // In a restricted definition the builder, ConditionStep, WhileStep and
    // ForEachStep evaluate these expressions with the safe evaluator
    // (expressions/SafeExpression.ts), which interprets an allowlisted
    // expression over the run's own data and never executes author text, and
    // both loops are bounded (execution/ExpressionGuard.ts). Trusted
    // definitions keep `new Function`.

    this.registerStep('condition', ConditionStep, {
      description: 'Conditional branching',
      version: '1.0.0',
      trust: 'safe',
    });

    this.registerStep('for_each', ForEachStep, {
      description: 'Iterate over a collection',
      version: '1.0.0',
      trust: 'safe',
    });

    this.registerStep('while', WhileStep, {
      description: 'Loop with condition evaluation',
      version: '1.0.0',
      trust: 'safe',
    });

    // Wait for external event step (workflow-es suspend/resume). The event key
    // is evaluated with `new Function`, and the step receives whatever payload
    // any publisher sends under that name and key.
    this.registerStep('wait_event', CustomStep, {
      description: 'Pause workflow until an external event arrives',
      version: '1.0.0',
      trust: 'privileged',
    });

    // ── Privileged: shell, file system, scripts ──────────────────────────────

    this.registerStep('cli_command', CliCommandStep, {
      description: 'Execute command line operations',
      version: '1.0.0',
      trust: 'privileged',
    });

    this.registerStep('file_operation', FileOperationStep, {
      description: 'Perform file system operations',
      version: '1.0.0',
      trust: 'privileged',
    });

    this.registerStep('python_script', PythonScriptStep, {
      description: 'Execute inline Python scripts or external Python files with ETL JSON data integration',
      version: '1.0.0',
      trust: 'privileged',
    });

    // ── Privileged: databases and stores ─────────────────────────────────────

    this.registerStep('mongo_query', MongoQueryStep, {
      description: 'Query MongoDB (find / findOne / aggregate / count)',
      version: '1.0.0',
      trust: 'privileged',
    });

    this.registerStep('mongo_write', MongoWriteStep, {
      description: 'Write to MongoDB (insert / update / delete)',
      version: '1.0.0',
      trust: 'privileged',
    });

    // Relational database steps (via core.ReactorySQLService)
    this.registerStep('mysql', MySqlStep, {
      description: 'Execute a MySQL query',
      version: '1.0.0',
      trust: 'privileged',
    });

    this.registerStep('postgres', PostgresSQLStep, {
      description: 'Execute a PostgreSQL query',
      version: '1.0.0',
      trust: 'privileged',
    });

    this.registerStep('mssql', MSSQLStep, {
      description: 'Execute a Microsoft SQL Server query',
      version: '1.0.0',
      trust: 'privileged',
    });

    // Variables shared across instances, stored directly in MongoDB.
    this.registerStep('cross_instance_variable', CrossInstanceVariableStep, {
      description: 'Set, get or delete persistent cross-instance variables (global or workflow scoped)',
      version: '1.0.0',
      trust: 'privileged',
    });

    // Any index on the search backend: search, index, create and delete.
    this.registerStep('search', SearchStep, {
      description: 'Search, index and manage MeiliSearch indexes',
      version: '1.0.0',
      trust: 'privileged',
    });

    // Reads any user record by id, email or username, with no client check.
    this.registerStep('user_lookup', UserLookupStep, {
      description: 'Look up a Reactory user by id, email or username',
      version: '1.0.0',
      trust: 'privileged',
    });

    // Writes Task documents directly, assigns them to any user (resolving an
    // email across clients) and names the component and props that user's UI
    // renders.
    this.registerStep('user_activity', UserActivityStep, {
      description: 'Pause workflow for user interaction',
      version: '1.0.0',
      trust: 'privileged',
    });

    // ── Network, services, other workflows ───────────────────────────────────
    //
    // api_call, service_invoke and the graphql steps accept secrets
    // (`acceptsSecrets`): they exist to send a value to another system, which is
    // what a secret is for. No other core step does; a reference in one is
    // refused at run time and by the save-time check
    // (validators/SecretReferenceValidator.ts).

    // Safe: in a restricted run every request goes through the outbound policy
    // (policy/OutboundPolicy.ts): public addresses and default ports only unless
    // the client allowlist names the host, the connection pinned to the checked
    // address, redirects re-checked, a timeout and a response size cap.
    this.registerStep('api_call', ApiCallStep, {
      description: 'Make HTTP API calls',
      version: '1.0.0',
      trust: 'safe',
      acceptsSecrets: true,
    });

    // Safe: a restricted run may call only the methods services have opted in
    // from code (policy/ServiceInvokeAllowlist.ts); the list starts empty.
    this.registerStep('service_invoke', ServiceInvokeStep, {
      description: 'Invoke a Reactory service method',
      version: '1.0.0',
      trust: 'safe',
      acceptsSecrets: true,
    });

    // The graphql steps stay privileged. graphql_query and graphql_mutate post
    // to the server's own API with the run user's bearer token, at an address
    // taken from the instance env, which a restricted author controls; the
    // in-process services they try first are not registered, so they always use
    // HTTP. graphql posts to any endpoint with author-supplied headers. Opening
    // them needs an in-process executor that never forwards the token.
    this.registerStep('graphql', GraphQLStep, {
      description: 'Execute GraphQL query or mutation',
      version: '1.0.0',
      trust: 'privileged',
      acceptsSecrets: true,
    });

    this.registerStep('graphql_mutate', GraphQLMutationStep, {
      description: 'Executes a GraphqlQL Mutation',
      version: '1.0.0',
      trust: 'privileged',
      acceptsSecrets: true,
    });

    this.registerStep('graphql_query', GraphQLQueryStep, {
      description: 'Execute a graphql Query',
      version: '1.0.0',
      trust: 'privileged',
      acceptsSecrets: true,
    });

    this.registerStep('grpc', GRPCStep, {
      description: 'Execute gRPC service call',
      version: '1.0.0',
      trust: 'privileged',
    });

    // Sends mail to any address, with an author-chosen sender, and passes
    // attachments (which may name a local path or a URL) to the mail transport.
    this.registerStep('email', EmailStep, {
      description: 'Send email via the Reactory email service',
      version: '1.0.0',
      trust: 'privileged',
    });

    // Writes author-named metrics and labels into the process-wide telemetry
    // service, which every client shares.
    this.registerStep('telemetry', TelemetryStep, {
      description: 'Emit metrics and trace data',
      version: '1.0.0',
      trust: 'privileged',
    });

    // Safe: starts the child through core.ReactoryWorkflowService with the
    // run's own context, so the service's start check applies to the run
    // identity, and reads the child back through the same service.
    this.registerStep('invoke_workflow', InvokeWorkflowStep, {
      description: 'Start (and optionally await) another workflow',
      version: '1.0.0',
      trust: 'safe',
    });

    // Catch-all whose meaning is defined by whoever handles it.
    this.registerStep('custom', CustomStep, {
      description: 'Custom user-defined step logic',
      version: '1.0.0',
      trust: 'privileged',
    });
  }
}

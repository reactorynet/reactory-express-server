# Reactory Workflow Engine

## Overview

The Reactory Workflow Engine is a comprehensive workflow orchestration system that supports two distinct workflow paradigms:

- **CODE workflows** -- Programmatic TypeScript workflows built on the `workflow-es` library, supporting sequential, parallel, conditional, and loop patterns.
- **YAML workflows (YamlFlow)** -- Declarative, YAML-defined workflows executed by the `YamlWorkflowExecutor`, with a rich step registry, parameter substitution, dependency resolution, dry-run mode, cancellation, and progress callbacks.

Both paradigms are managed through a unified `WorkflowRunner` singleton that provides enterprise-grade features including scheduling, error handling with circuit breakers, lifecycle management, configuration management, security controls, and a GraphQL API.

## Architecture

The workflow engine follows a modular architecture with core orchestration components, a YAML execution engine, and a step registry system.

### Core Components

1. **WorkflowRunner** -- Central orchestrator and singleton manager. Routes CODE workflows to the `workflow-es` host and YAML workflows to `YamlWorkflowExecutor`.
2. **YamlWorkflowExecutor** -- Execution engine for declarative YAML workflows with step-by-step execution, validation, dependency resolution (topological sort), dry-run mode, cancellation, and progress callbacks.
3. **YamlStepRegistry** -- Central registry for all step types. Auto-registers 12 built-in core steps and supports module-contributed steps via `IReactoryModule.workflowSteps`.
4. **Scheduler** -- Cron-based scheduling system for recurring workflows.
5. **LifecycleManager** -- Workflow instance lifecycle and dependency management.
6. **ErrorHandler** -- Comprehensive error handling with circuit breakers and retry logic.
7. **ConfigurationManager** -- Hot-reloadable configuration management.
8. **SecurityManager** -- Authentication, authorization, and audit logging.

### Workflow Types

| Type | Definition | Execution Engine | Patterns |
|------|-----------|-----------------|----------|
| **CODE** | TypeScript classes implementing `WorkflowBase<T>` | `workflow-es` WorkflowHost | Sequential, parallel, conditional, loop, saga |
| **YAML** | Declarative `.yaml` files with step definitions | `YamlWorkflowExecutor` | Step dependencies, conditional branching, iteration, service invocation |

The `WorkflowRunner.startWorkflow()` method inspects the `workflowType` property on the registered workflow and routes execution accordingly. YAML workflows receive full lifecycle tracking through the `LifecycleManager`, just like CODE workflows.

## High-Level Architecture Diagram

```mermaid
graph TB
    subgraph "Workflow Engine Core"
        WR[WorkflowRunner<br/>Central Orchestrator]
        WH[WorkflowHost<br/>workflow-es Core]
        YE[YamlWorkflowExecutor<br/>YAML Engine]
        SR[YamlStepRegistry<br/>Step Registry]

        WR -->|CODE workflows| WH
        WR -->|YAML workflows| YE
        YE --> SR
    end

    subgraph "Management Layer"
        SCH[Scheduler<br/>Cron Jobs]
        LCM[LifecycleManager<br/>Instance Management]
        EH[ErrorHandler<br/>Error Recovery]
        CM[ConfigurationManager<br/>Configuration]
        SM[SecurityManager<br/>Security & Audit]
    end

    subgraph "Storage Layer"
        MONGO[(MongoDB<br/>Persistence)]
        FS[(File System<br/>YAML & Configs)]
        MEM[(In-Memory<br/>Cache)]
    end

    subgraph "External Interfaces"
        GQL[GraphQL API<br/>Queries & Mutations]
        API[REST API<br/>Endpoints]
        AMQ[AMQ Messages<br/>Events]
        CRON[Cron Tasks<br/>Scheduled]
    end

    WR --> SCH
    WR --> LCM
    WR --> EH
    WR --> CM
    WR --> SM

    WH --> MONGO
    CM --> FS
    SCH --> MEM
    YE --> FS

    GQL --> WR
    API --> WR
    AMQ --> WR
    CRON --> WR

    style WR fill:#4CAF50
    style WH fill:#2196F3
    style YE fill:#9C27B0
    style SR fill:#E91E63
    style MONGO fill:#FF9800
```

## Component Interaction Flow

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant WR as WorkflowRunner
    participant SM as SecurityManager
    participant CM as ConfigurationManager
    participant LCM as LifecycleManager
    participant EH as ErrorHandler
    participant WH as WorkflowHost
    participant YE as YamlWorkflowExecutor
    participant SR as YamlStepRegistry
    participant DB as MongoDB

    Client->>API: POST /start/workflow-id
    API->>WR: startWorkflow()
    WR->>SM: validatePermissions()
    SM-->>WR: validation result
    WR->>CM: getConfiguration()
    CM-->>WR: workflow config
    WR->>LCM: createInstance()
    LCM->>DB: persist instance
    LCM-->>WR: instance created

    alt CODE Workflow
        WR->>WH: startWorkflow()
        WH->>DB: persist workflow state
        WH-->>WR: workflow started
    end

    alt YAML Workflow
        WR->>YE: executeWorkflow(definition, options)
        YE->>YE: validateWorkflow()
        YE->>YE: resolveDependencies() (topological sort)
        loop For each step in execution order
            YE->>SR: createStep(stepConfig)
            SR-->>YE: step instance
            YE->>YE: executeStep(step, context)
        end
        YE-->>WR: WorkflowExecutionResult
        WR->>LCM: completeWorkflow() or failWorkflow()
    end

    alt Error occurs
        WH->>EH: handleError()
        EH->>EH: apply retry logic
        EH->>WH: retry/fail decision
    end

    WR-->>API: workflow result
    API-->>Client: success response
```

---

## YAML Workflow Engine (YamlFlow)

The YamlFlow engine provides a declarative, configuration-driven approach to workflow definition and execution. Workflows are defined in YAML files and executed by the `YamlWorkflowExecutor` with full step-by-step tracking.

### YamlFlow Components

| Component | File | Description |
|-----------|------|-------------|
| **YamlFlowParser** | `YamlFlow/YamlFlowParser.ts` | Parses YAML workflow definition strings into `YamlWorkflowDefinition` objects. Computes workflow complexity metrics. |
| **YamlFlowBuilder** | `YamlFlow/YamlFlowBuilder.ts` | Builds executable workflow representations from parsed YAML definitions. |
| **YamlFlowRegistry** | `YamlFlow/YamlFlowRegistry.ts` | Registers and manages YAML workflow definitions by namespace, name, and version. |
| **YamlWorkflowExecutor** | `YamlFlow/execution/YamlWorkflowExecutor.ts` | Main execution engine. Validates workflows, resolves dependencies via topological sort, executes steps in order, supports dry-run, cancellation, and progress callbacks. |
| **YamlStepRegistry** | `YamlFlow/steps/registry/YamlStepRegistry.ts` | Central registry for all step types. Auto-registers 12 core steps. Supports dynamic registration from modules. |
| **YamlValidator** | `YamlFlow/validators/YamlValidator.ts` | Validates YAML workflow structure against a JSON Schema (`WorkflowSchema.json`) using Ajv. |
| **ParameterSubstitution** | `YamlFlow/parsers/ParameterSubstitution.ts` | Resolves `${variable}` expressions in workflow definitions. Supports `env`, `workflow`, `input`, `variables`, `step`, and `outputs` sources. |
| **BaseYamlStep** | `YamlFlow/steps/base/BaseYamlStep.ts` | Abstract base class for all step implementations. Provides `execute()` wrapper with timing, error handling, skip-if-disabled, `resolveTemplate()`, `getConfigValue()`, and `validateConfig()`. |

### YamlFlow Architecture Diagram

```mermaid
graph LR
    subgraph "Definition Layer"
        YAML[YAML File] --> PARSER[YamlFlowParser]
        PARSER --> DEF[YamlWorkflowDefinition]
        DEF --> REG[YamlFlowRegistry]
    end

    subgraph "Validation Layer"
        DEF --> VAL[YamlValidator]
        VAL -->|JSON Schema| AJV[Ajv]
        DEF --> PSUB[ParameterSubstitution]
    end

    subgraph "Execution Layer"
        DEF --> EXEC[YamlWorkflowExecutor]
        EXEC -->|resolve deps| TOPO[Topological Sort]
        EXEC -->|create steps| SREG[YamlStepRegistry]
        SREG --> STEP[Step Instance]
        STEP --> BASE[BaseYamlStep]
    end

    style EXEC fill:#9C27B0,color:#fff
    style SREG fill:#E91E63,color:#fff
```

### YAML Workflow Definition Format

YAML workflows follow a structured definition format with metadata, inputs, outputs, variables, and steps:

```yaml
nameSpace: sampleWorkflows
name: userOnboardingWorkflow
version: 1.0.0
description: Complete user onboarding process
author: Reactory Development Team
tags:
  - onboarding
  - user-management

metadata:
  timeout: 300000
  retryPolicy:
    maxAttempts: 3
    backoffStrategy: exponential
    initialDelay: 1000
  security:
    requiresAuthentication: true
    permissions:
      - user.create

inputs:
  userData:
    type: object
    required: true
    description: User data for onboarding

outputs:
  userId:
    type: string
    source: step.createUser.userId

variables:
  currentTimestamp: "${workflow.startTime}"

steps:
  - id: logStart
    name: Log Workflow Start
    type: log
    config:
      message: "Starting onboarding for ${input.userData.email}"
      level: info

  - id: validateData
    name: Validate Input
    type: validation
    dependsOn: logStart
    config:
      rules:
        - field: "${input.userData.email}"
          type: pattern
          value: "^[\\w-\\.]+@([\\w-]+\\.)+[\\w-]{2,4}$"
          message: "Invalid email format"
```

### Parameter Substitution

The `ParameterSubstitution` engine supports the following expression sources within `${...}` syntax:

| Pattern | Source | Example |
|---------|--------|---------|
| `${env.VAR}` | Environment variables | `${env.API_BASE_URL}` |
| `${workflow.property}` | Workflow properties (id, instanceId, nameSpace, name, version) | `${workflow.name}` |
| `${input.param}` | Input parameters | `${input.userData.email}` |
| `${variables.name}` | Workflow variables | `${variables.currentTimestamp}` |
| `${step.stepId.output}` | Previous step outputs | `${step.createUser.userId}` |
| `${outputs.name}` | Workflow outputs | `${outputs.userId}` |

Substitution is performed recursively over strings, arrays, and objects. The engine supports strict mode (errors on unresolved references) and non-strict mode (returns empty strings for unresolved references).

### Execution Lifecycle

The `YamlWorkflowExecutor` follows this execution flow:

1. **Validation** -- Validates workflow structure, checks for duplicate step IDs, verifies step types exist in the registry, validates dependencies, checks for circular dependencies, and validates individual step configurations.
2. **Dependency Resolution** -- Performs topological sort on step dependencies to determine execution order.
3. **Context Creation** -- Builds the execution context with workflow inputs, environment variables, and step output tracking.
4. **Step Execution** -- Iterates through steps in dependency order, creating step instances from the registry and executing them with the current context. Step outputs are accumulated and made available to subsequent steps.
5. **Progress Reporting** -- Emits progress events (`workflow_started`, `step_started`, `step_completed`, `step_failed`, `workflow_completed`, `workflow_failed`) via an optional callback.
6. **Cancellation** -- Checks a cancellation flag before each step, enabling graceful mid-execution cancellation.

### Execution Options

```typescript
interface ExecutionOptions {
  dryRun?: boolean;          // Validate only, don't execute
  continueOnError?: boolean;  // Continue executing after step failure
  inputs?: Record<string, any>;  // Additional input data
  environment?: Record<string, string>;  // Additional env vars
  onProgress?: (event: ProgressEvent) => void;  // Progress callback
  reactoryContext?: Reactory.Server.IReactoryContext;  // Server context
}
```

---

## Step Registry System

The `YamlStepRegistry` is the central registry for all workflow step types. It manages step registration, instantiation, and validation.

### How It Works

1. **Auto-Registration** -- On construction, the registry automatically registers all 12 built-in core step types.
2. **Module Discovery** -- During `WorkflowRunner.initialize()`, the `discoverModuleSteps()` method iterates all enabled `IReactoryModule` instances and registers any step providers found in their `workflowSteps` array.
3. **Step Creation** -- When the executor needs a step, it calls `registry.createStep(stepConfig)`, which resolves the configuration (supporting both `config` objects and `inputs` JSON strings from the YAML designer), instantiates the step class, and validates the configuration.

### Module Step Registration

Any Reactory module can contribute custom step types to the workflow engine by implementing the `workflowSteps` property on `IReactoryModule`:

```typescript
// In a module's index.ts
const MyModule: Reactory.Server.IReactoryModule = {
  nameSpace: 'mycompany',
  name: 'MyModule',
  version: '1.0.0',
  // ... other module properties
  workflowSteps: [
    {
      stepType: 'myCustomStep',
      constructor: MyCustomStep,
      options: {
        description: 'My custom workflow step',
        version: '1.0.0'
      }
    }
  ]
};
```

The `WorkflowRunner.discoverModuleSteps()` method handles registration:

```typescript
private discoverModuleSteps(): void {
  for (const mod of modules) {
    if (!mod.workflowSteps) continue;
    for (const stepProvider of mod.workflowSteps) {
      this.stepRegistry.registerStep(
        stepProvider.stepType,
        stepProvider.constructor,
        stepProvider.options || {}
      );
    }
  }
}
```

### Step Trust and Workflow Tiers

Every registered step type has a trust level, `safe` or `privileged`, set with the `trust` registration option. A step is `safe` only when it works on the run's own data (inputs, variables, step results, the instance `env`) and cannot reach the file system, a shell, a database, the network, another workflow instance's data or arbitrary server code, and does not evaluate code the author supplied, or when it reaches beyond the run only under controls that a restricted run applies (below). A step registered without `trust` is `privileged`, so a module's steps stay closed until someone reviews them and registers them with `trust: 'safe'`. The level of each core step, with the reason, is next to its registration in `YamlStepRegistry.registerDefaultSteps()`, and `getStepCatalog()` returns it.

Each built YAML definition has a tier, passed as the optional second argument of `buildYamlWorkflowClass(definition, tier)`:

| | `trusted` (default) | `restricted` |
| --- | --- | --- |
| Steps | All | Only `safe` steps. A privileged step is refused when reached: the run is terminated with a recorded reason and the step does not execute. A privileged structural step (`wait_event`) is not interpreted, so its expressions and child steps never run. |
| `${env.X}`, `${process.env.X}` | Instance `env`, then the server's `process.env` | Instance `env` only |
| `condition`, `while`, `for_each` expressions | JavaScript, run with `new Function` | Interpreted by the safe evaluator; see below |
| `while` iterations, `for_each` items | Not bounded | Bounded; see `docs/ENVIRONMENT_CONFIGURATION.md` |
| `api_call` | `fetch`, any URL | Outbound policy (`YamlFlow/policy/OutboundPolicy.ts`): `http`/`https`, public addresses and default ports unless the client setting `workflow.restricted.outbound` lists the host, connection pinned to the checked address, redirects re-checked, timeout and response size cap |
| `service_invoke` | Any method of any service | Only methods a service opted in with `allowServiceMethodForRestrictedWorkflows` (`YamlFlow/policy/ServiceInvokeAllowlist.ts`); none by default. In a shared run, of either tier, only methods opted in with `{ sharedRuns: true }` |
| `invoke_workflow` | Started through `core.ReactoryWorkflowService` as the run identity | Same |
| `delay` | Any duration | At most `REACTORY_WORKFLOW_RESTRICTED_MAX_DELAY_MS` (default 30 days) |
| `validation` patterns | `RegExp` | Length limits and a time bound per test and per step (`YamlFlow/policy/BoundedRegex.ts`) |
| `retryOnErrors` patterns (`/…/` entries of a step's or `metadata.retryPolicy`) | `RegExp` | The same bounds, per failed attempt. A pattern that reaches a bound makes the failure final (no retry), and the final error says the retry filter could not be evaluated within its limits. Plain-text entries stay a case-insensitive substring test |

The tier is bound when the engine class is built and is never read from instance data; the step body reads it (`YamlStepBody.tier`) to choose how `retryOnErrors` patterns are tested. User-owned definitions are built restricted, except a version a workflow administrator promoted ("Promotion to the trusted tier", under "User-Owned Workflows"); in a run of such a version by anyone but its owner, the run stops at the first privileged step, with the reason recorded. A retry policy otherwise works in a restricted definition exactly as in a trusted one (`maxAttempts`, backoff, delays). Saving a user-owned draft reports a `retryOnErrors` pattern longer than a restricted run allows (`validators/RetryPatternValidator.ts`, code `USER_WORKFLOW_RETRY_PATTERN_TOO_LONG`), and such a draft cannot be published or promoted. `validators/StepTrustValidator.ts` (`findStepTrustViolations`) lists the steps a restricted definition may not contain, at any nesting depth, for use when a definition is saved. The limits and the client setting are documented in `docs/ENVIRONMENT_CONFIGURATION.md`, "Restricted Workflow Runs".

#### Expressions in restricted workflows

A restricted definition's `condition`, `while` and `for_each` expressions use the JavaScript expression syntax trusted workflows use, limited to an allowlist. `YamlFlow/expressions/SafeExpression.ts` parses each expression with acorn and interprets the tree; it never executes author text.

- **Names**: `input`, `inputs`, `variables`, `env` (the instance `env`, never `process.env`), `steps`, `step`, `stepResults`, `workflow`, bound as the trusted evaluator at the same place binds them, plus `undefined`.
- **Values**: string, number, boolean and `null` literals, array literals, property access on plain objects and arrays (own properties only; `a.b`, `a[b]`, `a?.b`), and `length` and indices of strings and arrays.
- **Operators**: `!`, unary `-` and `+`, `typeof`, `void`; `==`, `!=`, `===`, `!==`, `<`, `<=`, `>`, `>=`; `+`, `-`, `*`, `/`, `%`, `**`; `&&`, `||`, `??`; `a ? b : c`.
- **Calls**: `Number(x)`, `String(x)`, `Boolean(x)`; on strings `includes`, `startsWith`, `endsWith`, `indexOf`, `toLowerCase`, `toUpperCase`, `trim`; on arrays `includes`, `indexOf`.
- **`${...}` fragments**: `"${steps.check.exists} !== true"` works. Each fragment is parsed as an expression of its own and stands for its value, so no value can change what the expression means.
- **Refused**: any other name (`process`, `require`, `JSON`, `Math`, ...), any other call, a call through a computed property, functions, assignment, `++`/`--`, `new`, `this`, template literals, object literals, regular expressions, `in`, `instanceof`, `delete`, bitwise operators, comments, and the property names `__proto__`, `constructor` and `prototype` however they are written or computed. Expressions are limited to 1000 characters, 200 parts and 32 levels of nesting.
- A missing path (`variables.a.b` when `a` is not set) makes the expression `undefined`, as with `new Function`. A refused expression is never read as `false`: the run is terminated with a recorded reason when the step is reached.

`validators/ExpressionSafetyValidator.ts` (`findUnsafeExpressions`) lists every expression in a definition that the evaluator would refuse, with its step id, path and reason, for use when a definition is saved.

#### Secret references

A step can use a secret from the keychain (`core.UserKeychainService`) without the value ever being written into the definition, the run's data or the log.

- **In a step's configuration**: `${secrets.NAME}`. Names may contain dots, so everything after `secrets.` is the name (`${secrets.github.token}` names `github.token`).
- **In a run's inputs**, including a schedule's properties: the value `{ "$secret": "NAME" }`. The run's data keeps the marker. A step template that resolves an input holding a marker (`${input.credentials}`) receives the secret in its place.
- **Whose secret**: the keychain of the run's own identity, the user and client stamped on the run. A shared workflow never uses its author's secrets; each user who runs or schedules it supplies their own under the same name. A run whose identity names no user has no keychain, and a reference in it fails the step.
- **Shared runs**: in a run of a user-owned workflow by someone other than its owner, and in every run such a run starts, only what the person starting it handed over resolves: a `${secrets.NAME}` reference fails, and so does a marker they did not pass. See "Shared runs" under User-Owned Workflows.
- **Which steps**: only step types registered with `acceptsSecrets: true` (off by default). Among the core steps these are `api_call`, `service_invoke`, `graphql`, `graphql_query` and `graphql_mutate`. A reference in any other step fails it. `secrets` is not a name the safe expression evaluator knows, and trusted expressions do not bind it, so no `condition`, `while`, `for_each` or event key can read a secret.
- **Resolution**: template resolution is synchronous, so `YamlStepBody` resolves the secrets a step refers to before it runs (`execution/StepSecretResolution.ts`), with a keychain capability held privately in that file and a purpose naming the workflow, the run and the step. The values go into a `StepSecretValues` object on the step's execution context, which is not enumerable and serialises to `{}`; `BaseYamlStep` reads from it.
- **Redaction**: after the step, every resolved value, and its JSON-escaped, URL-encoded and base64 forms, is replaced with `[secret:NAME]` in the step's outputs, metadata, error, stack trace, control directive and log lines, then in the whole of the run's data, before anything is persisted. An error thrown by the step is replaced with a redacted copy before the engine records it. A value shorter than 8 characters is refused (the step fails), because replacing it everywhere would mangle unrelated text and replacing it less would leak it.
- **Declaring secrets**: a definition lists the secrets it needs in a top-level `secrets` block, each with a `name`, a `description` and `required` (default `true`). A declaration never holds a value.

```yaml
secrets:
  - name: github.token
    description: Personal access token with repo scope
    required: true
steps:
  - id: list_issues
    type: api_call
    config:
      url: https://api.github.com/repos/example/example/issues
      auth: { type: bearer, token: "${secrets.github.token}" }
```

`validators/SecretReferenceValidator.ts` (`findSecretReferenceViolations`) lists, with step ids and at any nesting depth, every reference in a step that does not accept secrets, every reference to a name the `secrets` block does not declare, every malformed reference, and problems in the block itself, for use when a definition is saved. Input markers can only be checked when the run starts. For a user-owned definition, `validators/SharedRunSecretValidator.ts` adds a problem for any marker written in the definition and a warning for each `${secrets.NAME}`.

### Built-in Step Types

All 12 core steps are located in `YamlFlow/steps/core/` and extend `BaseYamlStep`:

| Step Type | Class | Description |
|-----------|-------|-------------|
| `start` | `StartStep` | Workflow entry point. Marks the beginning of workflow execution. |
| `end` | `EndStep` | Workflow exit point. Marks the end of workflow execution. |
| `log` | `LogStep` | Log messages during execution with configurable level (debug, info, warn, error) and structured data. |
| `delay` | `DelayStep` | Pause execution for a specified duration in milliseconds or human-readable format ("5s", "1m"). |
| `validation` | `ValidationStep` | Validate data against JSON Schema and custom rules (pattern, required, range, etc.). |
| `dataTransformation` | `DataTransformationStep` | Pipeline of data transformations: filter, map, sort, group, aggregate, merge, extract. |
| `apiCall` | `ApiCallStep` | HTTP client with configurable auth, retry, timeout, expected status codes, and response field extraction. |
| `cliCommand` | `CliCommandStep` | Execute shell commands with configurable security checks and output capture. |
| `fileOperation` | `FileOperationStep` | Full filesystem operations: read, write, copy, move, delete, mkdir, stat, list. |
| `condition` | `ConditionStep` | Conditional branching with sandboxed JavaScript expression evaluation. |
| `for_each` | `ForEachStep` | Iterate over a collection with configurable concurrency. |
| `service_invoke` | `ServiceInvokeStep` | Invoke Reactory service methods by FQN (e.g., `"namespace.ServiceName@version"`). Resolves the service from the Reactory context and calls the specified method with parameters. |

### Placeholder Step Stubs

The following step types exist as empty placeholder implementations for future development:

| Step Type | Class | Planned Purpose |
|-----------|-------|-----------------|
| `serviceCall` | `ServiceCallStep` | Generic service call abstraction |
| `telemetry` | `TelemetryStep` | Emit telemetry/tracing data |
| `mongoDbQuery` | `MongoDbQStep` | MongoDB query execution |
| `postgresQuery` | `PostgresSQLStep` | PostgreSQL query execution |
| `mssqlQuery` | `MSSQLStep` | Microsoft SQL Server query execution |
| `mysqlQuery` | `MySqlStep` | MySQL query execution |

### BaseYamlStep Abstract Class

All step implementations extend `BaseYamlStep` (`YamlFlow/steps/base/BaseYamlStep.ts`), which provides:

- **`execute(context)`** -- Wrapper method that handles timing, skip-if-disabled logic, error catching, and metadata attachment. Delegates to the abstract `executeStep()` method.
- **`executeStep(context)`** -- Abstract method that subclasses must implement with their step-specific logic.
- **`resolveTemplate(template, context)`** -- Resolves `${variable}` substitutions in strings using the execution context. Supports `context.variables`, `context.env`, and `steps.<stepId>.<outputPath>` references.
- **`getConfigValue(path, defaultValue)`** -- Safely access nested configuration values via dot-notation paths.
- **`validateConfig(config)`** -- Override point for step-specific configuration validation. Returns `{ valid: boolean, errors: string[] }`.
- **`getStepInfo()`** -- Returns step metadata for debugging and logging.

### CoreStepType Type System

The type system includes a `CoreStepType` union that enumerates all known step types, plus `(string & {})` for extensibility:

```typescript
type CoreStepType =
  | 'log' | 'delay' | 'validation' | 'dataTransformation'
  | 'apiCall' | 'cliCommand' | 'fileOperation'
  | 'conditional' | 'parallel' | 'forEach' | 'while' | 'custom'
  | 'start' | 'end' | 'condition' | 'for_each' | 'service_invoke';

type StepType = CoreStepType | (string & {});
```

This pattern allows TypeScript autocompletion for known types while permitting any string for custom step types contributed by modules.

---

## WorkflowDesigner UI (In Progress)

A visual workflow builder has been implemented in the PWA client at `src/components/shared/WorkflowDesigner/WorkflowDesigner.tsx`. This designer provides a graphical interface for creating, editing, and visualizing workflows.

### Features

- **Three rendering modes**: DOM, Optimized DOM, and WebGL (circuit board theme)
- **Drag-and-drop** step placement on a canvas
- **Visual connection creation** between steps via ports
- **Step library panel** with categorized steps for browsing and adding
- **Properties panel** for editing step configuration
- **Validation summary** showing workflow errors and warnings
- **Keyboard shortcuts** for common operations
- **Undo/redo history** for edit operations
- **YAML integration** via `convertYamlToDesignerDefinition` for loading existing YAML workflows into the designer
- **Server-side integration** -- The `WorkflowDetailsPanel` includes a "Designer" tab for YAML workflows

### Current Status

The designer is functional for visualization and basic editing. The following items remain in progress:

- Rendering performance optimizations for large workflows
- Additional step visual representations
- Full round-trip designer-to-YAML export (designer -> YAML serialization)

---

## Modes of Workflow Invocation

### 1. Direct API Invocation

**Use Case**: On-demand workflow execution triggered by user actions or external systems.

```typescript
// REST API endpoint
POST /workflow/start/:workflowId?version=1
{
  "data": { /* workflow input data */ },
  "priority": "normal",
  "metadata": { /* additional context */ }
}
```

**Architecture Flow**:
```mermaid
graph LR
    Client[Client Request] --> API[REST API]
    API --> WR[WorkflowRunner]
    WR -->|CODE| WH[WorkflowHost]
    WR -->|YAML| YE[YamlWorkflowExecutor]
    WH --> EXEC[Workflow Execution]
    YE --> EXEC
```

### 2. Scheduled Execution

**Use Case**: Recurring workflows, batch processing, maintenance tasks.

```yaml
# Schedule configuration
schedules:
  - id: "daily-report"
    name: "Daily Report Generation"
    workflow:
      id: "generate-report"
      version: "1"
    schedule:
      cron: "0 9 * * *"  # Daily at 9 AM
      timezone: "UTC"
    properties:
      reportType: "daily"
```

**Architecture Flow**:
```mermaid
graph LR
    CRON[Cron Schedule] --> SCH[Scheduler]
    SCH --> WR[WorkflowRunner]
    WR --> WH[WorkflowHost]
    WH --> EXEC[Workflow Execution]
```

#### Platform and personal schedules

The scheduler runs two kinds of schedule (`Scheduler/`):

| | Platform | Personal |
| --- | --- | --- |
| Kept in | a `*-schedule.yaml` file (`FileScheduleStore`) | `reactory_workflow_schedules` (`MongoScheduleStore`), id `db:<id>` |
| Created by | a workflow administrator (`kind: PLATFORM`, the default for them) | anyone with the `schedule` permission on the workflow (`kind: PERSONAL`, the default for everyone else) |
| Runs as | `runAs` from the file, else the system account | its owner, in its client; `runAs` is refused |
| Seen and changed by | workflow administrators | its owner and the workflow administrators of its client |
| Limits | none | the client setting `workflow.schedules.limits`, unless the owner administers workflows |

Every change goes through `ReactoryWorkflowService`, which authorises it before it reaches the scheduler or the store, so GraphQL, the REST routes and other callers follow the same rules. A database change is written through `MongoScheduleStore` and applied with `scheduler.refreshDatabaseSchedule(id)` on the server that made it; other servers pick it up at their next sync pass. The rules for personal schedules are in `services/Workflow/ownedSchedules.ts`.

At each firing, after the slot lock, `Scheduler/firingChecks.ts` checks a personal schedule: the owner exists and is not deleted, has an enabled membership in the schedule's client, and may still `execute` the workflow; then, for an owner who is not a workflow administrator, the minimum interval and the number of runs of the schedule in progress. A failed owner, membership or permission check disables the schedule with a reason and notifies the owner (`Scheduler/scheduleNotices.ts`); nothing runs and no other identity is used. A limit, a failed lookup, or a workflow not yet registered on the server only skips the slot.

A personal schedule on a user-owned workflow that belongs to someone else is stored pinned to a version: the one named, or the newest registered when none is (`services/Workflow/scheduleVersions.ts`). It keeps running that version when the author publishes another; only the schedule's owner moves it, by an update that names the version (an update naming the workflow without a version pins the newest again). Such a schedule that has no version (one made before this rule) is disabled at its next firing with a reason, and nothing runs. The owner's schedules on their own workflow, and schedules on platform workflows, may leave the version out and follow the newest.

Properties may refer to the owner's secrets as `{ "$secret": "NAME" }` (see Secret references above). The schedule stores the names it uses (`secretRefs`, returned as `secretNames`), each must be in the owner's keychain when the schedule is saved, and the value is read from the keychain only inside the step that uses it. The secrets the workflow declares as required must be in the keychain as well when the schedule's owner owns the workflow, or the workflow is a platform one; on someone else's user-owned workflow they are not required (`scheduleRequiredSecrets` in `services/Workflow/ownedSchedules.ts`), because its runs are shared and read only the secrets the properties pass in.

GraphQL: `WorkflowSchedule` carries `kind`, `source` (`FILE` or `DATABASE`), `owner`, `isMine`, `secretNames`, `disabledReason`, and `pinnedVersion` (null when it follows the newest), `latestVersion` and `newerVersionAvailable`; `myWorkflowSchedules` and `myWorkflowSchedule(id)` list the caller's own. Operator documentation: `docs/ENVIRONMENT_CONFIGURATION.md`, section 10.

### 3. Event-Driven Execution

**Use Case**: Reactive workflows triggered by system events, message queues, or external notifications.

```typescript
// AMQ Message Handler
amq.subscribe('workflow.trigger', (message) => {
  workflowRunner.startWorkflow(
    message.workflowId,
    message.version,
    message.data
  );
});
```

**Architecture Flow**:
```mermaid
graph LR
    EVENT[System Event] --> AMQ[Message Queue]
    AMQ --> WR[WorkflowRunner]
    WR --> WH[WorkflowHost]
    WH --> EXEC[Workflow Execution]
```

### 4. Dependency-Based Execution

**Use Case**: Complex workflows with inter-dependencies, pipeline orchestration.

```typescript
// Workflow with dependencies
const dependencyConfig = {
  workflowId: "process-results",
  dependencies: [
    { workflowId: "data-extraction", condition: "completed" },
    { workflowId: "validation", condition: "completed" }
  ]
};
```

**Architecture Flow**:
```mermaid
graph TB
    WF1[Workflow A] --> LCM[LifecycleManager]
    WF2[Workflow B] --> LCM
    LCM --> DEP{Dependencies<br/>Met?}
    DEP -->|Yes| WF3[Dependent Workflow]
    DEP -->|No| WAIT[Wait for Dependencies]
    WAIT --> DEP
```

## Workflow Lifecycle States

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> RUNNING: Start Execution
    RUNNING --> PAUSED: Pause Request
    RUNNING --> COMPLETED: Success
    RUNNING --> FAILED: Error/Timeout
    RUNNING --> CANCELLED: Cancel Request

    PAUSED --> RUNNING: Resume
    PAUSED --> CANCELLED: Cancel

    FAILED --> RUNNING: Retry
    FAILED --> CLEANING_UP: Cleanup

    COMPLETED --> CLEANING_UP: Cleanup
    CANCELLED --> CLEANING_UP: Cleanup

    CLEANING_UP --> [*]: Cleanup Complete
```

## Error Handling and Recovery

### Circuit Breaker Pattern

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN: Failure Threshold Reached
    OPEN --> HALF_OPEN: Recovery Timeout
    HALF_OPEN --> CLOSED: Success
    HALF_OPEN --> OPEN: Failure

    CLOSED: Normal Operation
    OPEN: Fail Fast
    HALF_OPEN: Test Recovery
```

### Retry Strategy

```mermaid
graph TD
    START[Workflow Step Fails] --> EVAL{Evaluate Error}
    EVAL -->|Retryable| RETRY[Apply Retry Logic]
    EVAL -->|Non-Retryable| FAIL[Mark as Failed]

    RETRY --> BACKOFF[Calculate Backoff Delay]
    BACKOFF --> WAIT[Wait for Delay]
    WAIT --> ATTEMPT[Retry Attempt]
    ATTEMPT --> SUCCESS{Success?}

    SUCCESS -->|Yes| COMPLETE[Step Complete]
    SUCCESS -->|No| MAXED{Max Attempts?}

    MAXED -->|Yes| FAIL
    MAXED -->|No| RETRY
```

## Management Interfaces

### 1. WorkflowRunner - Central Orchestrator

**Primary Interface**: Main entry point for all workflow operations.

```typescript
class WorkflowRunner {
  // Core operations
  async initialize(): Promise<void>
  async startWorkflow(id: string, version: string, data: any): Promise<string>
  async pauseWorkflow(instanceId: string): Promise<void>
  async resumeWorkflow(instanceId: string): Promise<void>
  async cancelWorkflow(instanceId: string): Promise<void>

  // YAML workflow support
  getStepRegistry(): YamlStepRegistry
  private discoverModuleSteps(): void
  private executeYamlWorkflow(workflow: IWorkflow, data: any, context?): Promise<string>

  // Management operations
  registerWorkflow(workflow: IWorkflow): void
  getWorkflowStatus(instanceId: string): WorkflowStatus
  getWorkflowStats(): Promise<IWorkflowStats>
}
```

**Use Cases**:
- Single point of entry for workflow operations
- Workflow registration and discovery (CODE and YAML)
- Instance management and monitoring
- Integration with external systems

### 2. Scheduler - Time-Based Execution

**Primary Interface**: Manage cron-based workflow scheduling.

```typescript
class WorkflowScheduler {
  // Schedule management
  async addSchedule(config: IScheduleConfig): Promise<void>
  async removeSchedule(scheduleId: string): Promise<void>
  async updateSchedule(scheduleId: string, config: IScheduleConfig): Promise<void>

  // Monitoring
  getScheduleStatus(scheduleId: string): IScheduledWorkflow
  getSchedulerStats(): ISchedulerStats

  // Control
  async pauseSchedule(scheduleId: string): Promise<void>
  async resumeSchedule(scheduleId: string): Promise<void>
}
```

**Use Cases**:
- Batch processing jobs
- Recurring maintenance tasks
- Report generation
- Data synchronization
- Cleanup operations

### 3. LifecycleManager - Instance Management

**Primary Interface**: Comprehensive workflow instance lifecycle management.

```typescript
class WorkflowLifecycleManager {
  // Instance management
  async createInstance(config: IWorkflowInstance): Promise<string>
  async updateInstanceStatus(instanceId: string, status: WorkflowStatus): Promise<void>
  async addDependency(instanceId: string, dependency: IWorkflowDependency): Promise<void>

  // Resource management
  async checkResourceUsage(instanceId: string): Promise<ResourceUsage>
  async enforceResourceLimits(): Promise<void>

  // Cleanup and maintenance
  async cleanupCompletedWorkflows(): Promise<void>
  async getLifecycleStats(): Promise<IWorkflowLifecycleStats>
}
```

**Use Cases**:
- Complex workflow orchestration
- Resource-constrained environments
- Dependency management
- Performance monitoring
- Automated cleanup

### 4. ConfigurationManager - Dynamic Configuration

**Primary Interface**: Hot-reloadable configuration management.

```typescript
class ConfigurationManager {
  // Configuration operations
  async loadConfiguration(workflowId: string): Promise<IWorkflowConfig>
  async saveConfiguration(config: IWorkflowConfig): Promise<void>
  async validateConfiguration(config: IWorkflowConfig): Promise<IValidationResult>

  // Hot reload
  enableHotReload(): void
  disableHotReload(): void

  // Environment management
  getEnvironmentConfig(environment: string): Promise<IWorkflowConfig[]>
  migrateConfiguration(fromEnv: string, toEnv: string): Promise<void>
}
```

**Use Cases**:
- Environment-specific configurations
- A/B testing workflows
- Feature flags and toggles
- Runtime parameter adjustments
- Configuration validation and migration

### 5. SecurityManager - Security and Audit

**Primary Interface**: Comprehensive security and audit management.

```typescript
class SecurityManager {
  // Authentication & Authorization
  async validateUser(userId: string, token: string): Promise<IUser>
  async checkPermissions(userId: string, workflowId: string, action: string): Promise<boolean>

  // Rate limiting
  async checkRateLimit(userId: string, endpoint: string): Promise<IRateLimitInfo>

  // Audit logging
  async logAction(entry: IAuditLogEntry): Promise<void>
  async getAuditLog(filters: AuditFilters): Promise<IAuditLogEntry[]>

  // Security events
  async reportSecurityEvent(event: ISecurityEvent): Promise<void>
  async getSecurityEvents(): Promise<ISecurityEvent[]>
}
```

**Use Cases**:
- Multi-tenant environments
- Compliance requirements
- Security monitoring
- Access control
- Forensic analysis

## Workflow Definition Patterns

### CODE Workflows

#### 1. Simple Sequential Workflow

```typescript
class SimpleWorkflow implements WorkflowBase<any> {
  public id: string = "simple-workflow";
  public version: number = 1;

  public build(builder: WorkflowBuilder<any>) {
    builder
      .startWith(InitializeStep)
      .then(ProcessDataStep)
      .then(SaveResultsStep)
      .then(CleanupStep);
  }
}
```

#### 2. Parallel Execution Workflow

```typescript
class ParallelWorkflow implements WorkflowBase<any> {
  public id: string = "parallel-workflow";
  public version: number = 1;

  public build(builder: WorkflowBuilder<any>) {
    builder
      .startWith(InitializeStep)
      .parallel()
        .do(branch1 => branch1
          .startWith(ProcessTypeAStep)
          .then(ValidateTypeAStep))
        .do(branch2 => branch2
          .startWith(ProcessTypeBStep)
          .then(ValidateTypeBStep))
      .joinWith(CombineResultsStep)
      .then(FinalizeStep);
  }
}
```

#### 3. Conditional Workflow

```typescript
class ConditionalWorkflow implements WorkflowBase<any> {
  public id: string = "conditional-workflow";
  public version: number = 1;

  public build(builder: WorkflowBuilder<any>) {
    builder
      .startWith(CheckConditionStep)
      .if(data => data.condition === 'A')
        .do(then => then
          .startWith(ProcessPathAStep)
          .then(ValidatePathAStep))
      .if(data => data.condition === 'B')
        .do(then => then
          .startWith(ProcessPathBStep)
          .then(ValidatePathBStep))
      .then(FinalizeStep);
  }
}
```

#### 4. Loop-based Workflow

```typescript
class LoopWorkflow implements WorkflowBase<any> {
  public id: string = "loop-workflow";
  public version: number = 1;

  public build(builder: WorkflowBuilder<any>) {
    builder
      .startWith(InitializeStep)
      .foreach(data => data.items)
        .do(then => then
          .startWith(ProcessItemStep)
          .then(ValidateItemStep))
      .then(AggregateResultsStep);
  }
}
```

### YAML Workflows

#### 1. Simple Sequential YAML Workflow

```yaml
nameSpace: examples
name: simpleSequential
version: 1.0.0
description: A simple sequential workflow

steps:
  - id: start
    name: Start
    type: start
    config: {}

  - id: logMessage
    name: Log a message
    type: log
    dependsOn: start
    config:
      message: "Hello from YAML workflow"
      level: info

  - id: end
    name: End
    type: end
    dependsOn: logMessage
    config: {}
```

#### 2. Conditional YAML Workflow

```yaml
nameSpace: examples
name: conditionalFlow
version: 1.0.0
description: Demonstrates conditional branching

inputs:
  action:
    type: string
    required: true

steps:
  - id: checkAction
    name: Evaluate Condition
    type: condition
    config:
      expression: "input.action === 'approve'"
      thenStep: approve
      elseStep: reject

  - id: approve
    name: Approve
    type: log
    config:
      message: "Request approved"
      level: info

  - id: reject
    name: Reject
    type: log
    config:
      message: "Request rejected"
      level: warn
```

#### 3. Service Invocation YAML Workflow

```yaml
nameSpace: examples
name: serviceInvoke
version: 1.0.0
description: Invoke a Reactory service

steps:
  - id: callService
    name: Invoke User Service
    type: service_invoke
    config:
      service: "core.ReactoryUserService@1.0.0"
      method: "findByEmail"
      params:
        email: "${input.email}"
```

## GraphQL API

The `WorkflowResolver` exposes a comprehensive GraphQL API with role-based access control. All queries and mutations use the `core.ReactoryWorkflowService@1.0.0` service.

### Queries

| Query | Required Roles | Description |
|-------|---------------|-------------|
| `workflowSystemStatus` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR | System health and status |
| `workflowMetrics` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR | Execution metrics and statistics |
| `workflowConfigurations` | ADMIN, WORKFLOW_ADMIN | All workflow configurations |
| `workflows` | USER | List workflows with optional filter and pagination |
| `workflowRegistry` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR | Full workflow registry |
| `workflow` | USER | Get workflow by namespace and name |
| `workflowWithId` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR | Get workflow by FQN ID |
| `workflowYamlDefinition` | USER | Get YAML workflow definition by namespace, name, and version |
| `workflowInstances` | USER | List workflow instances with filter and pagination |
| `workflowInstance` | USER | Get a specific workflow instance |
| `workflowExecutionHistory` | USER | Execution history with filtering |
| `userWorkflows` | any signed-in user; the service decides | The caller's own user-owned workflows in every state (see below) |
| `userWorkflow` | any signed-in user; the service decides | One user-owned workflow with its draft, versions and problems |

`workflows` takes `filter.scope` (`ALL`, `MINE`, `SHARED_WITH_ME`, `PLATFORM`) and `filter.ownerId`, and each `RegisteredWorkflow` carries `origin`, `owner`, `trustTier` (read-only), `myPermissions`, `requiredSecrets` and `access` (null unless the caller may manage the workflow). `workflowStepCatalog` gives each step its `trust` (`SAFE`, `PRIVILEGED`) and `acceptsSecrets`, so a designer can hide what a restricted definition cannot use.

## User-Owned Workflows

Users author workflows of their own through the workflow service. A user-owned workflow is a document in the definition store, never a file; `definitions/README.md` describes the store and how the runner loads it. The service logic is in `services/Workflow/userDefinitions.ts` (operations), `services/Workflow/userDefinitionSharing.ts` (sharing checks), `definitions/draftChecks.ts` (checks on a draft) and `definitions/definitionLimits.ts` (limits).

### Who may author

Creating, saving and publishing need the per-client role `WORKFLOW_AUTHOR`, or a workflow administrator role (ADMIN, WORKFLOW_ADMIN) or a platform role (SYSADMIN, SYSTEM), in the client the caller is signed in to (decision D1). `WORKFLOW_AUTHOR` counts in any enabled membership of that client. The GraphQL gate on every operation below is any signed-in user (USER, ADMIN or WORKFLOW_ADMIN); the service makes the decision.

### What the server sets

| Field | Value |
| --- | --- |
| Namespace | `user-<ownerId>` |
| Client | the caller's current client; a hard boundary nothing overrides |
| Owner | the caller who creates it |
| Trust tier | `restricted` for everything the owner publishes; only a workflow administrator's promotion creates a `trusted` version ("Promotion to the trusted tier" below) |

An input that names `nameSpace`, `clientId`, `clientKey`, `ownerId`, `owner`, `trustTier` (or `client`, `partner`, `tier`, `origin`, `promotion`, `promotedBy`, `promotedAt`) is refused, YAML that names a promotion field (`promotion`, `trustTier`, `tier`, `promotedBy`, `promotedAt`, at the top level, in `metadata` or in `metadata.security`) is refused on create and save, and the GraphQL inputs have no such fields. The namespace, name and version written in the YAML are replaced when a version is published. The secrets a definition declares are read from its YAML's `secrets:` block.

### Operations

| Mutation / query | Who | What it does |
| --- | --- | --- |
| `createUserWorkflow(input)` | an author | Creates the workflow and its draft. Runs the draft checks and returns the problems; the draft is stored either way. Refused for a reserved namespace (one a module or the catalog uses) and over the limits. |
| `saveUserWorkflowDraft(nameSpace, name, input)` | the owner or a workflow admin of its client, holding the author role | Saves the draft. Stored even when it has problems, which come back on the result, so an author never loses work. |
| `publishUserWorkflow(nameSpace, name, version?)` | as for saving | Publishes the draft as a new immutable version (the next patch number, or a higher version given) and registers it on this server at once. Refused while any problem remains: `published: false` with the same problems, and nothing written. Publishing content equal to the newest version writes nothing (`created: false`). |
| `disableUserWorkflow` / `enableUserWorkflow(nameSpace, name, version?)` | the owner or a workflow admin of its client | One version, or every version. The registry entries are refreshed at once. |
| `deleteUserWorkflow(nameSpace, name)` | as above | Soft deletes the draft and every version. Runs in flight finish. |
| `setUserWorkflowAccess(nameSpace, name, access)` | as above | Sets the sharing settings on the draft and every version. Takes effect at once, without a new version. |
| `userWorkflow(nameSpace, name)` | as above | The draft (source, designer layout), status, versions with their registration state, problems, declared secrets, sharing settings and the caller's permissions. |
| `userWorkflows(filter, pagination)` | anyone, for their own | The caller's own workflows in their current client, in every state. A workflow admin may pass `ownerId` or `allOwners`; anyone else asking for that gets an empty list. |
| `promoteUserWorkflow(nameSpace, name, contentHash, note?)` | a workflow admin of its client | Promotes the reviewed content to a new trusted version. See "Promotion to the trusted tier". |
| `withdrawUserWorkflowPromotion(nameSpace, name, version, reason)` | a workflow admin of its client | Withdraws a promotion: the version is disabled for good. |

Anyone else, including a workflow administrator of another client and a person the workflow is shared with, gets the same "not found" for every one of these, whether or not the workflow exists. Published versions are read and run through the registry as any workflow is (`workflows`, `workflowYamlDefinition`, `startWorkflow`).

**Checks on a draft** (`draftChecks.ts`): the YAML parses and validates against the workflow schema once stamped with the workflow's namespace, name and version, and passes the three checks of the restricted tier (steps, expressions, secret references) exactly as the runner will check it, plus the step limit. A problem is `{ code, message, path, stepId }`.

**Why the runner refused a version**: each version on `userWorkflow` has `registration` (`REGISTERED`, `REJECTED`, `RETIRED`, `NOT_LOADED`) and, when rejected, its problems. The reasons are held in memory by each server (every server checks the same document with the same code), so they are rebuilt at start rather than stored.

### Promotion to the trusted tier

A user-owned workflow runs in the restricted tier. A workflow administrator may promote content they reviewed to the trusted tier, so its privileged steps run and the other limits of the restricted tier no longer apply to it (decision D2). The code is in `services/Workflow/userPromotion.ts`, `definitions/promotion.ts` and `definitions/promotionChecks.ts`.

**Who.** A workflow administrator of the workflow's client: ADMIN or WORKFLOW_ADMIN in that client, by the access service's rules (`isWorkflowAdminPrincipal`), acting from that client; the same people who may save a platform definition with `saveWorkflowYaml`. The GraphQL gate is ADMIN or WORKFLOW_ADMIN; the service then checks the client. An administrator of another client gets "not found", like anyone who may not manage the workflow; the owner, whose `WORKFLOW_AUTHOR` role gives nothing here, is refused. An administrator may promote a workflow they own; the record and the audit event say so (`selfPromotion`).

**What.** Exact content. The administrator reads the draft (`userWorkflow`, which records `workflow_definition.admin_read` when the workflow is someone else's private one) or a version, and promotes by naming the `contentHash` they read. The call is refused (`PROMOTION_CONTENT_CHANGED`) when neither the draft nor a published version holds that content any more, for example because the owner saved in between. The content is written as a **new** published version with its own number, marked trusted, with who promoted it, when, the hash, the note, and where it was read from. A tier never changes in place, so earlier versions keep theirs. Anything the owner publishes afterwards is restricted until it is promoted again: that is how an edit by the owner resets a promotion.

**What a promotion lifts, and what it never lifts** (`definitions/promotionChecks.ts`, one list):

| Lifted | Never lifted |
| --- | --- |
| A privileged step (`STEP_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW`) | Parse and schema errors, the identity of the document, a step type no module registers (`STEP_TYPE_UNKNOWN`) |
| An expression only the safe evaluator refuses (`EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW`) | The author limits of `workflow.definitions.limits` (steps, source size, versions kept) |
| At run time: the restricted tier's limits (server environment kept out of templates, outbound policy, `service_invoke` allowlist, bounded loops, regular expressions and delays) | A literal `{ "$secret": … }` marker, secret references in steps that take none, the `startFromSharedRuns` mark, a promotion field, a `wait_event` timeout, a `retryOnErrors` pattern longer than the restricted limit, and every other finding; a code in neither list is never lifted |

The checks run as trusted when the content is promoted and again whenever a server loads the version. When a check that is never lifted finds something, the result has `promoted: false` and its problems, and nothing is written.

**What stays.** A promoted workflow is still user-owned: its namespace, owner, sharing, the shared-run rules (decision D10, next section), schedule pinning and the version limit apply unchanged. Changing who it is shared with does not reset the promotion; the audit event records the sharing settings at the time of promotion. People it is shared with can view, start and schedule it as before, but in a run by anyone other than its owner each privileged step waits for an approval (below).

**Runs by anyone but the owner.** Only the owner's own runs, and runs of the owner's own schedules, use the trusted tier for privileged steps freely. In any other run of a promoted version (a person it is shared with, a workflow administrator who is not the owner, a schedule of theirs, or a run another person's workflow started with `invoke_workflow`), a privileged step does not run on the starter's authority. The run **waits** at it, and the people who may approve get a request (decision D12, `workflow/approvals/`; "Step approval" below). If they approve, the step runs; if they reject it, or nobody answers in time, the run ends. Safe steps run as before. A step type that no module registers is still refused at once, and a privileged step of a restricted workflow is still refused and ends the run, with no request. The decision is one function, `decideStepTrust` in `YamlFlow/execution/StepTrustGuard.ts` (outcomes `run`, `refuse`, `approval`), called once, from `YamlStepBody.run`; what an `approval` means for one execution is `YamlFlow/execution/StepApprovalGate.ts`.

**How the tier is decided.** Only from the stored promotion record, checked on every load against the version's own content: a `trustTier` field on its own, a record with a field missing, or a hash that does not match the version's YAML builds the version restricted (`definitions/README.md`, "Promotion to the trusted tier"). Nothing an author writes is read for it, and no setting or variable makes a user-owned workflow trusted.

**Withdrawing.** `withdrawUserWorkflowPromotion` disables the version, as disabling does, and marks its promotion withdrawn. Nobody can enable that version again: named, `enableUserWorkflow` refuses it (`PROMOTION_WITHDRAWN`); enabling every version skips it. Runs in flight finish. To trust the content again, promote it again, which creates another version.

**Audit.** `workflow_definition.promote` (actor, owner, version, hash, the version it was read from, note, `selfPromotion`, sharing settings) and `workflow_definition.promotion_withdraw` (actor, owner, version, hash, reason).

**For a review screen.** Read the draft and the versions with `userWorkflow`; promote with the hash that was shown:

```graphql
query Review($ns: String!, $name: String!) {
  userWorkflow(nameSpace: $ns, name: $name) {
    id owner { id } yaml contentHash problems { code message }
    versions { version status trustTier contentHash
      promotion { promotedBy { id } promotedAt note selfPromotion withdrawnAt withdrawalReason holds } }
  }
}

mutation Promote($ns: String!, $name: String!, $hash: String!, $note: String) {
  promoteUserWorkflow(nameSpace: $ns, name: $name, contentHash: $hash, note: $note) {
    promoted version workflowId sourceVersion registered trustTier
    problems { code message path stepId } warnings { code message }
    definition { id versions { version trustTier } }
  }
}

mutation Withdraw($ns: String!, $name: String!, $version: String!, $reason: String!) {
  withdrawUserWorkflowPromotion(nameSpace: $ns, name: $name, version: $version, reason: $reason) {
    id versions { version status trustTier promotion { withdrawnAt withdrawalReason holds } }
  }
}
```

`UserWorkflow.trustTier` keeps its meaning for existing callers: the tier a publish of the draft gets, always `RESTRICTED`. Each version has its own `trustTier`; `RegisteredWorkflow.trustTier` is `TRUSTED` for a promoted version whose promotion holds.

#### Step approval

**What happens.** When the run reaches the step, the server makes a request (`reactory_workflow_step_approvals`) naming the run, the version (namespace, name, version, promoted content hash), the step id and type, the starter, when it was asked and when it expires, what the approver is shown, and a fingerprint of what will run. Nothing in it comes from a caller. Until an approval for this execution exists, the step is not created, no context is built for it and no secret is resolved for it. The run's engine pointer waits on the event `workflow.step_approval.answered`, keyed by the request id. The event only wakes the step: the step then reads the outcome from the request, never from the event's payload, and a wake without an answer in the request makes the step wait again.

**Who may answer** (`approvals/mayAnswerStepApproval.ts`, the one decision, checked when they answer and again when the step is about to run):

- the workflow's owner, and
- ADMIN or WORKFLOW_ADMIN of the run's client, at client level,

each acting from the run's client, with an enabled membership there. Not the starter, unless they are such an administrator: then the answer is allowed and the request and the audit event record that approver and starter are the same person (`samePerson`). Not someone the workflow is merely shared with, not a workflow operator, not an administrator of another client, and not a platform role (SYSADMIN, SYSTEM) without one of those roles in the client; the last is the rule promotion uses, and the same open question about acting across clients. Anyone who may not answer a request is told it does not exist, exactly as for a request that does not exist; nothing about the request, the run or the workflow is revealed.

**Whose rights.** An approved step runs with the **approver's** rights, not the starter's: its Reactory context is built from the approver's identity in the run's client, through the same identity resolution a run's own identity goes through (`createWorkflowContext`), fresh and not from the cache. Only that execution gets it; the run's identity, its authority (still a shared run) and every other step stay as they are. Immediately before the step runs, the server checks again that the approver still exists, is not deleted, has an enabled membership in the run's client and may still approve; if not, nothing runs, the approval is superseded and a new request is made. The approver is read only from the server's record of the answer, never from anything a step or an expression can write. When a workflow administrator approves, the step runs with more than the owner has; that is the approver's decision, limited to what they were shown. For a step type that acts with the server's own power (`cli_command`, `file_operation`, `python_script`, the database steps, `grpc`, `custom`, `cross_instance_variable`) the approval is the gate in the same way. An approved step's outputs go into the run, which its starter can read: approving a step that reads data as you hands what it reads to the run.

**Secrets do not change.** They still resolve under the run's own identity and its shared authority: `${secrets.NAME}` written in the definition does not resolve, a marker resolves only where the starter put it and only from the starter's keychain, and the approver's keychain is never read for the step. The context lent to the approved step gives no access to any keychain: the server registers it as lent where it builds it (`context/lentContexts.ts`, a server-private registry, not a property a step can copy or clear), and `core.UserKeychainService@1.0.0` refuses `list`, `set`, `remove` and `resolve` with `APPROVED_STEP` when it is reached from that context, from a context derived or copied from it (one that holds its user document: a spread, `Object.create`, `new ReactoryContext(session, lent)`, `extend()`), or through an instance built with it, even after the instance's `context` is replaced. Nothing is read and nothing is changed. Each refusal is audited (resource type `user_secret`, the operation's action, `success: false`, `errorMessage: 'APPROVED_STEP'`) with the approver as the user and the approval request, run, execution and step in its metadata. The approver's own sign-in and their own runs use their keychain as before. The boundary: the trust tiers, the approval and this bar limit what a workflow's author can make existing step types do through the context a step is handed. A module's own code, including the step types it registers, is server code and is trusted like the server.

**What the approver is shown** (`workflowStepApproval`, `approvals/StepApprovalPreview.ts`): the workflow and version, who started the run (id, email and name), the step id and type, and the step's configuration with every `${…}` reference to the run's data resolved as the step would resolve it, every secret by name only (`{ "$secret": "NAME" }` for one the starter passed, `{ "$secretReference": "NAME" }` for one written in the definition) and every `${env.…}` reference left unresolved. Nothing else of the run: not its id, not its other inputs, variables or step outputs, not its log. **For starters:** the owner of a workflow cannot read your runs, but the owner and the workflow administrators of the client see, in a request, the values of your inputs, the run's variables and earlier steps' outputs that the step's configuration refers to, and nothing else of your run. A configuration over 64 KiB is shown cut short and marked.

**Exactly that runs.** An approval is bound to the fingerprint: a SHA-256 over the version's content hash, the step id and type, and the resolved configuration (secrets by name and place, never by value). When the step is about to run it is resolved again; if the fingerprint differs, because something the step refers to changed while the request waited, the approval is not used: the request is closed as superseded and a new one is made. References to the environment are not part of the fingerprint, and a step that reads run data by some other means than `${…}` in its configuration (for example `user_activity`'s `propsMap` paths) is bound only by what its configuration says.

**How far one approval goes.** One execution of one step. An execution is one engine execution pointer: each iteration of a loop asks for itself (the iterations of a `for_each` run side by side, so their requests are open at once), while a retry of the same execution under its retry policy, or its resume after a wait of its own, is still covered. The approver may instead answer `APPROVE_FOR_RUN`: this execution, and every privileged step of the version listed on the request (`privilegedSteps`, by id and type), for the rest of **that run instance** only, never a run it starts through `invoke_workflow`. It covers the run's requests that are already open too: each open request for a listed step is superseded ("Covered by approval … for the rest of the run.") and its execution woken to run under the approval, so the parallel iterations of a loop need one answer. The approver's standing and the promotion are checked at each covered execution, each one is audited, and when the standing no longer holds, the approval is superseded and a new request is made. Standing approvals for a version do not exist.

**How many at once.** One run may have at most `workflow.approvals.limits` `openRequestsPerRun` requests open (default 10, from 1 to 100; `docs/ENVIRONMENT_CONFIGURATION.md` section 11), so a loop over a starter's long list cannot flood the approvers. An execution over the limit makes no request, no task and no notification: it waits, and is looked at again whenever one of the run's requests is answered, expires or is closed (the event `workflow.step_approval.queue`, keyed by the run, which only wakes). An approval for the rest of the run then covers it like any other listed step. The people who may answer are notified once per run while it has open requests, not once per request.

**Rejection and expiry.** A rejection needs a reason. The run ends as Terminated, recorded the way a refusal is (instance log, `__errors`, termination reason with the approver and their reason); it is not retried and `continueOnError` does not skip it. A request nobody answers expires after the client's period (`workflow.approvals.expiry`, default 7 days, from 1 hour to 30 days; `docs/ENVIRONMENT_CONFIGURATION.md` section 11) and ends the run the same way. Expiry survives a restart: every server sweeps for expired requests at start and every minute. On several servers exactly one outcome wins: an answer and an expiry change the request's state with one conditional write each, and only the one that applied it wakes the run. A wake that a crash left unpublished is published again by the next sweep. A request whose run was cancelled, finished or deleted, or whose version's promotion was withdrawn, cannot be approved: an attempt closes it, and a run that still waits on it ends.

**The switch.** While user-owned workflows are off for the client, the three calls refuse like every other door of the feature. Runs that wait keep waiting: nobody can answer them until the switch is on again, and they end when their requests expire.

**The task queue and notifications.** The owner gets an ordinary workflow task in their queue (`userTasks`, `userWorkflowTasks`; category `workflow_step_approval`, `componentProps.stepApprovalRequestId`, and no run id), closed by the server when the request ends. The owner and the client's workflow administrators (ADMIN, WORKFLOW_ADMIN at client level, at most 100) get an in-app notification when a run that had no open request makes one. The starter gets one when it is approved, rejected or expires. The request is answered with `answerWorkflowStepApproval` only: `completeWorkflowTask` on its task is refused (it would approve without showing what runs), and so are `updateTask` and `deleteTask`; `createTask` cannot make such a task, and nothing ever adopts a task as a request.

**What readers of the run see.** Those who can read the run (its starter, workflow administrators and operators of its client, platform roles) see that it waits, and for which step: the run's data has `__approval: { status: "waiting", stepId, stepType, requestedAt, expiresAt }` (or `status: "queued"` for an execution waiting for room under the limit), and its waiting pointer names the event. There is no new event on the live activity stream.

**Audit** (resource type `workflow_step_approval`, in the workflow audit log under `APPROVAL`): `workflow_step_approval.request`, `.approve` (with `scope` `once` or `run` and `samePerson`), `.reject`, `.expire`, `.supersede`, `.close`, and `.execute` for every execution under an approval. Each carries the request, workflow, version, content hash, run, step, fingerprint, owner, starter and approver; never a secret value, the resolved configuration or the approver's reason.

**The calls**, for the client's card:

```graphql
query OpenApprovals {
  workflowStepApprovals {
    id status nameSpace name version
    startedBy { id email name } step { id type }
    requestedAt expiresAt callerStartedRun
  }
}

query Approval($id: String!) {
  workflowStepApproval(id: $id) {
    id status nameSpace name version contentHash
    startedBy { id email name } step { id type }
    configuration configurationTruncated fingerprint
    privilegedSteps { id type }
    requestedAt expiresAt callerStartedRun
    answeredAt answeredById decision scope reason
  }
}

mutation Answer($id: String!, $decision: WorkflowStepApprovalDecision!, $reason: String) {
  # decision: APPROVE_ONCE, APPROVE_FOR_RUN, or REJECT (reason required)
  answerWorkflowStepApproval(id: $id, decision: $decision, reason: $reason) {
    request { id status decision scope answeredAt }
  }
}
```

`workflowStepApprovals` lists the open requests the caller may answer in the client they act from (at most 100, newest first); `workflowStepApproval` answers null for a request that does not exist or that the caller may not answer; `answerWorkflowStepApproval` fails with the same "not found" for both, and with a message when the request is no longer open (answered, expired, closed) or its run no longer waits. Link a task to its card with `componentProps.stepApprovalRequestId`.

### Sharing

The owner, or a workflow administrator of the workflow's client, sets the visibility (decisions D5 and D6):

- `PRIVATE`: the owner and the workflow administrators of its client.
- `SHARED`: also the roles, organisations, business units, teams and people named. The roles, organisations and business units are locks that must all match on the same membership; teams and people are added regardless. A shared workflow names at least one.

Everything named must exist in the workflow's client: a role of the client, an organisation open to it, a business unit or team of such an organisation, a user with an enabled membership. An owner who is not a workflow administrator may name only organisations, business units and teams they belong to, and may name a role only together with an organisation or business unit, so that a role narrows a group and never opens the workflow to everyone in the client who holds it; a workflow administrator may name any in the client, and roles alone.

Sharing grants `view`, `execute` and `schedule` (the person's own schedules), never `edit` or `manage`. A person it is shared with sees and runs its published versions, and never its draft. Unsharing takes effect at once; a person's schedule on it is disabled at its next firing (section 10 of `docs/ENVIRONMENT_CONFIGURATION.md`). What their runs may do is in "Shared runs" below.

### Shared runs

A **shared run** is a run of a user-owned workflow by someone other than its owner: a person it is shared with, or a workflow administrator. A run that a shared run starts through `invoke_workflow` is a shared run too, whatever workflow it runs, and so is every run further down that chain. The owner's own runs, and runs of module and catalog workflows that no shared run started, are not shared runs and follow the rules above unchanged (decision D10).

A shared run acts with no more authority than the owner of the workflow, and with no secret the person starting it did not hand over (`YamlFlow/execution/RunAuthority.ts`):

| | The owner's own run | A shared run |
| --- | --- | --- |
| `${secrets.NAME}` written in the definition | resolves from the owner's keychain | fails the step before the keychain is read; the error names the secret and says the person starting the workflow has to pass it in |
| `{ "$secret": "NAME" }` in the inputs | resolves | resolves only where the person starting it put it: in the inputs they passed, or in their own schedule's properties |
| `invoke_workflow` | starts what the owner may start | starts only a user-owned workflow, or a platform workflow an operator marked `startFromSharedRuns` (see below); and only what the run's user and every owner whose workflow is in the chain may start, each checked by the access service in their workflow's client; an owner who no longer exists, is deleted, or has no enabled membership there may start nothing. Anything else is refused before the child starts |
| `service_invoke` | methods on the restricted allowlist | only methods whose allowlist entry says `sharedRuns: true` (off by default), in either tier |
| A privileged step of a promoted version | runs | waits for an approval by the owner or a workflow administrator of the client, and runs as the approver; rejected or unanswered, the run ends ("Step approval" above, `YamlFlow/execution/PromotedSharedRunGuard.ts`) |
| A run it starts | as before | a shared run, in which no secret resolves at all |

**For an author.** Write `${secrets.NAME}` only for a workflow you run yourself; publishing one is allowed, with a warning (`SECRET_REFERENCE_OWNER_ONLY`). For a workflow you share, declare an input and let each person pass their own secret as `{ "$secret": "NAME" }` when they start or schedule it. Never write a marker in the definition: a marker anywhere in it (an input default, a step's configuration, the input of an `invoke_workflow` step, a value a step sets, the designer's JSON for a step's inputs) stops the publish (`SECRET_MARKER_IN_DEFINITION`), and the runner refuses to load such a version. A workflow you share can start only workflows you may start yourself, and of platform workflows only those an operator marked as safe to start from shared runs. An `invoke_workflow` step whose literal target a shared run will not be allowed to start (a platform workflow that is not marked, or one you cannot see) publishes with a warning (`INVOKE_TARGET_OWNER_ONLY`): your own runs still start it. A target written as a template is checked when it runs.

**For someone a workflow is shared with.** The workflow runs as you, but only with what its owner could do: it cannot read any secret of yours unless you pass it in as a marker, and the secret you pass reaches only the steps that read that input. A schedule you create on it needs in your keychain only the secrets its properties pass in as markers, not the ones the workflow declares (a shared run never reads those); the owner's own schedules still need the declared ones. It runs the version it was created on (the newest at the time, unless you name one) and keeps running it when the owner publishes another; `pinnedVersion`, `latestVersion` and `newerVersionAvailable` on the schedule show when a newer one exists, and moving the schedule to it is an update you make. A manual start runs the newest version, and its result names the version that ran.

**Which platform workflows a shared run may start.** None, unless an operator marks one (`YamlFlow/policy/SharedRunStartPolicy.ts`). The mark is `startFromSharedRuns: true`:

- on a module's code registration, as a field of the workflow entry (`{ nameSpace, name, version, ..., startFromSharedRuns: true }`);
- in a platform YAML definition, module or catalog file, under `metadata.security` beside `roles`:

  ```yaml
  metadata:
    security:
      startFromSharedRuns: true
  ```

Only `true` marks a workflow; any other value, a missing one, or a file that cannot be read leaves it unmarked. No shipped workflow is marked. A user-owned definition never carries the mark: creating or saving one that names it is refused, a draft that names it cannot be published (`SHARED_RUN_START_MARK_IN_DEFINITION`), and the reader ignores it on any entry that is, or looks, user-owned. The platform definition API (`saveWorkflowDefinition`, `saveWorkflowYaml`) refuses it too (`SHARED_RUN_START_MARK_NOT_SETTABLE`): it is set in the file on the server or in the module's code, and a designer save that leaves the metadata out removes it from the file. The rule is checked when `invoke_workflow` runs, on the entry the runner would start for the id given (a template target resolves first), at every depth of a chain, including below a user-owned child.

Marking a workflow is the operator's statement that the workflow, and whatever it starts in turn, is safe to run as the person who started the shared run, with inputs chosen by the author of the shared workflow, and that its result may be returned to that author's workflow. The marked workflow still runs as that person; a run it starts is a shared run and is held to the same rules.

When a shared run's start is refused, the error says the target is not marked only to a starter who may view it; anyone else gets the error an unknown workflow gets, whether the target does not exist, is hidden from them, or is not marked.

`invoke_workflow` is the only way a restricted run starts another workflow: no other safe core step reaches the workflow service or the event bus, `service_invoke` reaches only allowlisted methods (none by default), and module steps are privileged until reviewed (`SharedRunStartPolicy.test.ts` pins this).

**How a run is marked.** At start the runner records `__authority { shared, owners, starterSecrets, startedByRun }` in the instance data, beside `__identity` and `__origin`. `owners` are the user ids and client keys whose authority bounds the run; `starterSecrets` are the path and name of each marker in what the starter passed, taken from their payload before any input default the definition adds, and empty for a run another run started. The server writes it and nothing else does: start data goes under `inputs` (and the REST route drops the key), a code run's data is overwritten by the stamp, and steps and expressions are given `inputs`, `variables`, `env` and `stepResults`, never the instance data. The engine also binds a user-owned definition's owner into its steps when it builds the definition, so a run of it by anyone else is shared even if the record were missing. Each step gets the run's authority, frozen, as `runAuthority` on its context; `invoke_workflow` passes it to the workflow service, which checks the owners and has the runner stamp the child.

**Limitations.**

- No secret resolves in a run that a shared run started, by reference or by marker. A shared workflow that needs a secret in a child workflow cannot pass one on; the child has to be started by the person directly.
- A marker resolves only at the exact place in the inputs where the person starting the run put it. A definition that reads it from somewhere else (an input default, a variable, a step output) gets no secret.
- The rules bound what a shared run can start and read. They do not change who the run acts as: every step, in the shared workflow and in any marked platform workflow it starts, runs as the person who started it. That is what marking a platform workflow accepts.
- `${secrets.NAME}` does not resolve in a shared run even when the starter would agree to supply that name; the definition has to take the secret as an input.

### Limits and audit

Limits for authors who are not workflow administrators come from the client setting `workflow.definitions.limits` (definitions per user, versions kept per workflow, source size, steps); `docs/ENVIRONMENT_CONFIGURATION.md` section 11 lists the defaults and what happens to the oldest version at the limit. Every create, publish, disable, enable, delete and sharing change is audited (`workflow_definition.*`), and so is a workflow administrator reading a private definition that is not theirs (decision D7).


### Rollout, the per-client switch and the audit log

User-owned workflows are off in a client until its setting `workflow.definitions.enabled` is `{ "enabled": true }` (`definitions/userWorkflowsSwitch.ts`). While it is off, the access service denies every permission on the client's user-owned workflows and on schedules of them, to everyone; the authoring calls refuse with "User-owned workflows are not enabled for this client"; the runner refuses to start them; and a personal schedule on one skips its slots and stays enabled. Runs in flight finish and nothing is deleted. A refused start, read by id, change or schedule writes `workflow_access.denied` (`services/Workflow/accessRefusals.ts`), and `workflowAuditLog` shows the client's workflow events to its workflow administrators (`services/Workflow/workflowAuditLog.ts`).

The `user-` namespace belongs to the definition store (`definitions/reservedUserNamespace.ts`): the platform catalog API refuses it, the catalog scan skips such folders, and the runner registers nothing there that did not come from the store. Deleting run history needs the same right as cancelling the run, within its client (`services/Workflow/runHistoryDeletion.ts`).

The migration note for operators, with the steps before deploying, the roles, settings, secret keys, audit events and how to find out why someone cannot see or start a workflow, is `docs/USER_WORKFLOWS_ROLLOUT.md`. Who may do what is stated cell by cell in the access matrix, `services/Workflow/__tests__/support/accessMatrixTable.ts`.
## Monitoring and Observability

### Live activity stream

`GET /activity/stream` (`routes/activity/Activity.ts`) sends signed-in users server-sent events as runs start and finish (`run.started`, `run.finished`) and as support tickets change (`activity/index.ts`). A run event carries the instance id, the engine workflow id, the time and, when finished, `complete` or `failed`.

A run event reaches a viewer only if that viewer could read the run through the workflow service: the user who started it, workflow administrators (`ADMIN`, `WORKFLOW_ADMIN`) and operators (`WORKFLOW_OPERATOR`) of the client the run belongs to, and holders of a platform role. This is the run rule of `services/Workflow/runAccess.ts`, decided by `core.WorkflowAccessService` (`activity/runReader.ts`); a person a workflow is shared with, and its owner, do not receive other people's runs of it. The client is a hard boundary. The runner puts the run's starter and client on each event (`activity/runFacts.ts`, read from the stamped `data.__identity` as the service reads it); those fields are removed before the event is written. An event without a client, or one whose check fails, is sent to no one.

The viewer is the access service's principal for the request. It is resolved before the first frame and again every minute while the stream is open, with the user reloaded, so a change of roles or memberships takes effect within a minute; a deleted user receives no further run events. Between refreshes each event costs one decision in memory per open stream.

### Metrics Collection

```mermaid
graph LR
    subgraph "Metrics Sources"
        WR[WorkflowRunner] --> METRICS[Metrics Collector]
        SCH[Scheduler] --> METRICS
        LCM[LifecycleManager] --> METRICS
        EH[ErrorHandler] --> METRICS
    end

    METRICS --> PROM[Prometheus]
    METRICS --> LOGS[Application Logs]
    METRICS --> EVENTS[System Events]

    PROM --> GRAFANA[Grafana Dashboard]
    LOGS --> ELK[ELK Stack]
    EVENTS --> ALERTS[Alert Manager]
```

### Key Metrics

- **Workflow Execution Metrics**
  - Execution time distribution
  - Success/failure rates
  - Queue depth and throughput
  - Resource utilization

- **System Health Metrics**
  - Circuit breaker states
  - Retry attempt rates
  - Database connection health
  - Memory and CPU usage

- **Business Metrics**
  - Workflow completion by type
  - SLA compliance
  - Error categorization
  - User activity patterns

## API Reference

### REST Endpoints

```
GET    /workflow/status                    # System health
POST   /workflow/start/:workflowId         # Start workflow
GET    /workflow/instance/:instanceId      # Get instance status
POST   /workflow/instance/:instanceId/pause # Pause instance
POST   /workflow/instance/:instanceId/resume # Resume instance
DELETE /workflow/instance/:instanceId      # Cancel instance

GET    /workflow/schedules                 # List schedules
POST   /workflow/schedules                 # Create schedule
GET    /workflow/schedules/:scheduleId     # Get schedule
PUT    /workflow/schedules/:scheduleId     # Update schedule
DELETE /workflow/schedules/:scheduleId     # Delete schedule

GET    /workflow/audit                     # Audit logs
GET    /workflow/metrics                   # System metrics
GET    /workflow/configs                   # Configuration list
```

## Configuration Examples

### Workflow Configuration

```yaml
# config/workflows/data-processing.yml
id: "data-processing"
nameSpace: "etl"
name: "Data Processing Pipeline"
version: "1.0"
enabled: true
maxRetries: 3
timeout: 300000  # 5 minutes
priority: "normal"
concurrency: 5

dependencies:
  - "data-validation"

properties:
  batchSize: 1000
  outputFormat: "json"

security:
  permissions:
    - "data:read"
    - "data:write"
  requireAuth: true
  allowedRoles:
    - "data-engineer"
    - "admin"

monitoring:
  enabled: true
  metrics:
    - "execution_time"
    - "error_rate"
  alerts:
    - "execution_timeout"
    - "high_error_rate"
```

### Schedule Configuration

```yaml
# config/schedules/daily-reports.yml
id: "daily-reports"
name: "Daily Report Generation"
description: "Generate daily reports for all clients"

workflow:
  id: "generate-reports"
  version: "1.0"
  nameSpace: "reporting"

schedule:
  cron: "0 6 * * *"  # Daily at 6 AM
  timezone: "UTC"
  enabled: true

properties:
  reportTypes:
    - "sales"
    - "inventory"
    - "analytics"
  outputPath: "/reports/daily"

retry:
  attempts: 3
  delay: 300  # 5 minutes

timeout: 1800  # 30 minutes
maxConcurrent: 1
```

## Best Practices

### 1. Workflow Design

- **Single Responsibility**: Each workflow should have a clear, single purpose
- **Idempotency**: Design workflows to be safely retryable
- **Error Handling**: Include explicit error handling for all external dependencies
- **Resource Management**: Consider memory and CPU usage in long-running workflows
- **State Management**: Keep workflow state minimal and serializable
- **Prefer YAML for Declarative Flows**: Use YAML workflows when the logic is primarily linear or branch-based; use CODE workflows when complex programmatic logic is needed

### 2. YAML Workflow Design

- **Use `dependsOn`** to express step ordering rather than relying on array position
- **Validate early**: Place `validation` steps near the start of the workflow
- **Use parameter substitution** (`${...}`) to keep workflows environment-agnostic
- **Keep step configs focused**: Each step should do one thing well
- **Provide meaningful step IDs**: Use descriptive IDs like `validateUserInput` rather than `step1`

### 3. Custom Step Development

- **Extend `BaseYamlStep`**: Always extend the base class rather than implementing `IYamlStep` directly
- **Implement `validateConfig()`**: Provide meaningful configuration validation
- **Use `resolveTemplate()`**: Always resolve templates for string config values to support parameter substitution
- **Handle errors gracefully**: Return error results rather than throwing exceptions when possible
- **Register via module**: Contribute steps through `IReactoryModule.workflowSteps` for clean module boundaries

### 4. Configuration Management

- **Environment Separation**: Use separate configurations for different environments
- **Version Control**: Store configurations in version control
- **Validation**: Always validate configurations before deployment
- **Documentation**: Document all configuration parameters and their effects

### 5. Security

- **Principle of Least Privilege**: Grant minimal necessary permissions
- **Input Validation**: Validate all input data and parameters
- **Audit Logging**: Log all significant actions and access attempts
- **Rate Limiting**: Implement appropriate rate limits for API endpoints

### 6. Monitoring

- **Comprehensive Metrics**: Monitor both technical and business metrics
- **Alerting**: Set up alerts for critical failures and performance degradation
- **Dashboard**: Create operational dashboards for real-time monitoring
- **Trend Analysis**: Track metrics over time to identify patterns

### 7. Performance

- **Connection Pooling**: Use connection pooling for database access
- **Caching**: Implement appropriate caching strategies
- **Batching**: Process data in batches when possible
- **Resource Limits**: Set appropriate resource limits and timeouts

## Troubleshooting Guide

### Common Issues

1. **Workflow Stuck in Running State**
   - Check for deadlocks in workflow steps
   - Verify database connectivity
   - Review step timeout configurations

2. **High Error Rates**
   - Examine error handler logs
   - Check circuit breaker states
   - Verify external service availability

3. **Performance Issues**
   - Monitor resource utilization
   - Check database query performance
   - Review workflow concurrency settings

4. **Schedule Not Executing**
   - Verify cron expression syntax
   - Check scheduler service status
   - Review schedule configuration

5. **YAML Workflow Validation Failures**
   - Check for duplicate step IDs
   - Verify all step types are registered in the `YamlStepRegistry`
   - Ensure `dependsOn` references point to existing step IDs
   - Look for circular dependencies between steps
   - Validate parameter substitution expressions match available sources

6. **Step Type Not Found**
   - Confirm the step type is registered in `YamlStepRegistry` (check the 12 core types)
   - If using a custom step from a module, verify the module is enabled and its `workflowSteps` array is populated
   - Check `WorkflowRunner.discoverModuleSteps()` log output at startup

7. **Parameter Substitution Not Resolving**
   - Verify the expression source (`env`, `input`, `variables`, `step`, `workflow`, `outputs`) is correct
   - Check that referenced step outputs are available (step must have executed successfully)
   - Enable strict mode to surface unresolved reference errors

## Directory Structure

```
workflow/
  README.md                          # This file
  ARCHITECTURE.md                    # Detailed architecture docs
  GRAPHQL_MAPPING.md                 # GraphQL schema mapping
  index.ts                           # Module exports

  WorkflowRunner/
    WorkflowRunner.ts                # Central orchestrator (singleton)
    index.ts
    __tests__/

  Scheduler/
    Scheduler.ts                     # Cron-based scheduler
    SchedulerLock.model.ts
    __tests__/

  LifecycleManager/
    LifecycleManager.ts              # Workflow instance lifecycle
    index.ts
    models/
    __tests__/

  ErrorHandler/
    ErrorHandler.ts                  # Circuit breakers, retry logic
    __tests__/

  ConfigurationManager/
    ConfigurationManager.ts          # Hot-reloadable config
    __tests__/

  SecurityManager/
    SecurityManager.ts               # Auth, audit, rate limiting
    __tests__/

  YamlFlow/
    index.ts                         # YamlFlow entry point
    YamlFlowParser.ts                # YAML parsing
    YamlFlowBuilder.ts               # Workflow building
    YamlFlowRegistry.ts              # Definition registry
    YamlToWorkflow.ts                # Conversion utilities

    execution/
      YamlWorkflowExecutor.ts        # Execution engine
      types/
        ExecutionTypes.ts            # Execution type definitions

    parsers/
      ParameterSubstitution.ts       # ${variable} resolution

    validators/
      YamlValidator.ts               # JSON Schema validation

    schema/
      WorkflowSchema.json            # Workflow JSON Schema

    steps/
      base/
        BaseYamlStep.ts              # Abstract base class
      core/
        StartStep.ts                 # start
        EndStep.ts                   # end
        LogStep.ts                   # log
        DelayStep.ts                 # delay
        ValidationStep.ts            # validation
        DataTransformationStep.ts    # dataTransformation
        ApiCallStep.ts               # apiCall
        CliCommandStep.ts            # cliCommand
        FileOperationStep.ts         # fileOperation
        ConditionStep.ts             # condition
        ForEachStep.ts               # for_each
        ServiceInvokeStep.ts         # service_invoke
        ServiceCallStep.ts           # (placeholder)
        TelemetryStep.ts             # (placeholder)
        MongoDbQStep.ts              # (placeholder)
        PostgresSQLStep.ts           # (placeholder)
        MSSQLStep.ts                 # (placeholder)
        MySqlStep.ts                 # (placeholder)
      interfaces/
        IYamlStep.ts                 # Step interfaces (re-exports from reactory-core)
      registry/
        YamlStepRegistry.ts          # Central step registry

    types/
      WorkflowDefinition.ts          # YAML type definitions (re-exports from reactory-core)

    samples/
      user-onboarding.yaml           # Sample YAML workflow

    __tests__/
      YamlWorkflowSchema.test.ts
      execution/
        YamlWorkflowExecutor.test.ts
      steps/
        YamlStepRegistry.test.ts

  samples/                           # CODE workflow samples (workflow-es)
    01-hello-world.ts
    02-hello-world.ts
    03-data.ts
    04-events.ts
    05-outcomes.ts
    06-deferred-steps.ts
    07-foreach.ts
    08-while.ts
    09-if.ts
    11-parallel.ts
    12-saga.ts
```

## Future Enhancements

### Planned

- **Database step implementations** -- Complete the MongoDB, PostgreSQL, MSSQL, and MySQL step stubs with query execution, parameterized queries, connection pooling, and result mapping
- **Telemetry step** -- Implement OpenTelemetry span creation and trace context propagation within workflows
- **AI-powered workflow generation** -- WorkflowWill persona integration from the `reactory-reactor` module for natural language workflow creation
- **Additional module-contributed steps** -- GraphQL query steps, search index steps (MeiliSearch), and other integration steps from `reactory-reactor`
- **Full round-trip designer export** -- Complete the designer-to-YAML serialization pipeline so workflows edited in the visual designer can be saved back as YAML definitions
- **Complete module step registry ingestion** -- Wire all enabled modules through the step discovery pipeline at startup for production readiness
- **Advanced Analytics** -- Machine learning-based performance optimization
- **Multi-Region Support** -- Distributed workflow execution
- **Workflow Versioning** -- Advanced version management and migration
- **Integration Hub** -- Pre-built connectors for common services
- **Real-time Streaming** -- Support for real-time data processing workflows

### Completed

- YAML Workflow Engine (YamlFlow) with parser, builder, registry, executor, validator
- 12 core step implementations with BaseYamlStep base class
- YamlStepRegistry with auto-registration and module discovery
- Parameter substitution engine with 6 source types
- WorkflowDesigner UI (in progress, functional for visualization)
- GraphQL API with role-based access control
- Dual-engine routing (CODE/YAML) in WorkflowRunner
- Lifecycle tracking for YAML workflows via LifecycleManager

---

This documentation provides a comprehensive overview of the Reactory Workflow Engine. For specific implementation details, refer to the individual component documentation and code examples in the samples directory.

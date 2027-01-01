import coreClis from './cli';
import coreResolvers from './resolvers';
import coreTypes from './graph/types';
import directives from './graph/directives';
import coreWorkflows from './workflows';
import coreForms from './forms';
import models from './models';
import coreServices from './services';
import routes from './routes';
import translations from './data/translations';
import Reactory from '@reactorynet/reactory-core';
import middleware from './middleware';
import env from './env';

const ReactoryCoreModule: Reactory.Server.IReactoryModule = {
  id: 'reactory-core',
  nameSpace: 'core',
  version: '1.0.0',
  name: 'ReactoryServer',
  dependencies: [],
  priority: 0,
  env,
  graphDefinitions: {
    Resolvers: coreResolvers,
    Types: [...coreTypes],
    Directives: directives    
  },
  //@ts-ignore
  workflows: [...coreWorkflows],
  forms: [ ...coreForms ],
  services: [ ...coreServices ],
  translations: translations,
  models: [ ...models ],
  clientPlugins: [],
  serverPlugins: [],
  //@ts-ignore
  cli: [...coreClis],
  description: 'Reactory Core Module. The core module for the Reactory Server, providing essential services, models, and workflows.',
  grpc: null,
  passportProviders: [],
  pdfs: [],
  middleware,
  routes,
  /**
   * Roles this module uses for access control. The role catalogue derives the
   * set of roles the backend can honour from these declarations, so a role that
   * is enforced by core code must be declared here.
   *
   * The platform baseline roles (ANON, USER, ADMIN, DEVELOPER) and the internal
   * SYSTEM role are supplied by the platform and are therefore not repeated.
   */
  roles: [
    'BUSINESS_UNIT_ADMIN',
    'ORGANIZATION_ADMIN',
    'SUPPORT',
    'SUPPORT_ADMIN',
    'SUPPORT_AGENT',
    'SYSADMIN',
    'TEAM_ADMIN',
    'WORKFLOW_ADMIN',
    'WORKFLOW_OPERATOR',
  ],
  featureFlags: [
    {
      id: 'workflow-editor-beta-ui',
      nameSpace: 'core',
      name: 'WorkflowEditorBetaUI',
      version: '1.0.0',
      title: 'Workflow Editor Beta UI',
      description: 'Enable the new beta user interface for the workflow editor with improved design and user experience',
      permissions: {
        viewer: ['USER', 'ADMIN'],
        editor: ['ADMIN'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    },
    {
      id: 'workflow-advanced-features',
      nameSpace: 'core',
      name: 'WorkflowAdvancedFeatures',
      version: '1.0.0',
      title: 'Advanced Workflow Features',
      description: 'Enable advanced workflow features including conditional logic, loops, and complex branching',
      permissions: {
        viewer: ['USER', 'ADMIN'],
        editor: ['ADMIN'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    },
    {
      id: 'workflow-collaboration',
      nameSpace: 'core',
      name: 'WorkflowCollaboration',
      version: '1.0.0',
      title: 'Workflow Collaboration',
      description: 'Enable real-time collaboration features for workflow editing with multiple users',
      permissions: {
        viewer: ['USER', 'ADMIN'],
        editor: ['ADMIN'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    },
    {
      id: 'workflow-templates-beta',
      nameSpace: 'core',
      name: 'WorkflowTemplatesBeta',
      version: '1.0.0',
      title: 'Beta Workflow Templates',
      description: 'Access beta workflow templates with new patterns and use cases',
      permissions: {
        viewer: ['USER', 'ADMIN'],
        editor: ['ADMIN'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    },
    {
      id: 'workflow-validation-experimental',
      nameSpace: 'core',
      name: 'WorkflowValidationExperimental',
      version: '1.0.0',
      title: 'Experimental Workflow Validation',
      description: 'Enable experimental workflow validation features including AI-powered validation and advanced error detection',
      permissions: {
        viewer: ['USER', 'ADMIN'],
        editor: ['ADMIN'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    },
    {
      id: 'workflow-ai-assistance',
      nameSpace: 'core',
      name: 'WorkflowAIAssistance',
      version: '1.0.0',
      title: 'AI Workflow Assistance',
      description: 'Enable AI-powered assistance for workflow creation, optimization suggestions, and automated workflow generation',
      permissions: {
        viewer: ['USER', 'ADMIN'],
        editor: ['ADMIN'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    },
    {
      id: 'forms-engine-v5',
      nameSpace: 'core',
      name: 'FormsEngineV5',
      version: '1.0.0',
      title: 'Forms Engine v5',
      description: 'Render forms via the new react-jsonschema-form v5 adapter (the "form-engine" track) instead of the legacy in-tree fork. Per-form override is also available via formDef.options.engine; this flag controls the global default for forms that do not pin themselves.',
      permissions: {
        viewer: ['USER', 'ADMIN', 'DEVELOPER'],
        editor: ['ADMIN', 'DEVELOPER'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    },
    {
      id: 'auth-directive-strict',
      nameSpace: 'core',
      name: 'AuthDirectiveStrict',
      version: '1.0.0',
      title: '@auth directive: strict denial',
      description: 'When on (the default), a field denied by the @auth schema directive raises a GraphQL error with code FORBIDDEN or UNAUTHENTICATED. Set enabled: true, value: false on a tenant to keep the legacy behaviour, where a denied field resolves to null, while clients migrate. Transitional: removed after one release.',
      permissions: {
        viewer: ['ADMIN'],
        editor: ['ADMIN'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    },
    {
      id: 'workspace-git',
      nameSpace: 'core',
      name: 'WorkspaceGit',
      version: '1.0.0',
      title: 'Workspace git operations (beta)',
      description: 'Gates the whole workspace-and-git feature (WP-11): the git UI, the git mutations (pull, push, branch create/checkout/delete) and the workspace CRUD mutations and UI. OFF unless the tenant sets it to enabled: true, value: true — the server refuses every workspace write and every git call with code FEATURE_DISABLED otherwise, so a disabled feature cannot be reached by calling the mutation directly. Reads of a .code-workspace file stay available; a workspace opened with the flag off reports no git state at all (no badge). Clients read it through ReactoryEffectiveFeatureFlags as core.WorkspaceGit@1.0.0.',
      permissions: {
        viewer: ['USER', 'ADMIN'],
        editor: ['ADMIN'],
        admin: ['ADMIN']
      },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0'
    }
  ]
};

export default ReactoryCoreModule
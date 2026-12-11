/**
 * Development utility workflows (reactory-dev namespace).
 *
 * These workflows encode common operations engineers perform during the
 * development lifecycle: committing changes, running tests, triggering
 * investigations, etc.
 *
 * Run any workflow on a live server with the GraphQL `startWorkflow` mutation:
 *   id: `reactory-dev.<Name>@1.0.0`
 *
 * They are registered only where `REACTORY_DEV_WORKFLOWS` allows it, which by
 * default is every server whose `NODE_ENV` is not `production`
 * (`devWorkflowsFlag.ts`). Each YAML file carries a role lock in
 * `metadata.security.roles`, and the workflow service adds the same lock to
 * any `reactory-dev` workflow that lacks one (`services/Workflow/workflowAccess.ts`).
 */

import Reactory from '@reactorynet/reactory-core';
import { loadYamlWorkflow } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlToWorkflow';
import logger from '@reactory/server-core/logging';
import { DEV_WORKFLOW_NAMESPACE, resolveDevWorkflowsSetting } from './devWorkflowsFlag';

const NS = DEV_WORKFLOW_NAMESPACE;
const VERSION = '1.0.0';

const DEV_WORKFLOW_NAMES: string[] = [
  'GitCommit',
  'RunServerTests',
  'RunClientTests',
  'RunWorkflowESTests',
  'BuildClient',
  'BuildElectron',
  'DeployServerPodman',
  'SystemHealthMonitor',
  'SelfHealingOrchestrator',
  'KnowledgeAndGraphSync',
];

const loadDevWorkflows = (): Reactory.Workflow.IWorkflow[] => {
  const setting = resolveDevWorkflowsSetting();
  if (setting.warning) logger.warn(`[Workflow Loader] ${setting.warning}`);
  if (!setting.enabled) {
    logger.info(`[Workflow Loader] ${NS} workflows are not registered on this server (REACTORY_DEV_WORKFLOWS, ${setting.source}).`);
    return [];
  }
  return DEV_WORKFLOW_NAMES
    .map((name) => loadYamlWorkflow(NS, name, `${name}.yaml`, VERSION, __dirname))
    .filter((w): w is Reactory.Workflow.IWorkflow => w !== null);
};

const devWorkflows: Reactory.Workflow.IWorkflow[] = loadDevWorkflows();

export { DEV_WORKFLOW_NAMES };
export default devWorkflows;

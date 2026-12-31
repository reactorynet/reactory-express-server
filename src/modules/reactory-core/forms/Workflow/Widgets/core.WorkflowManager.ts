import Reactory from '@reactorynet/reactory-core';
import { WorkflowManagerProps, WorkflowManagerModule } from './types';

/**
 * WorkflowManager Module
 *
 * Starts a workflow from a registry row. The server has no operation to
 * activate or deactivate a registered workflow, so this module offers none.
 */
const WorkflowManager = (props: WorkflowManagerProps): WorkflowManagerModule => {
  const { reactory } = props;

  /** The server's message when it refused, or null. */
  const refusalOf = (result: any): string | null => {
    const errors = result?.errors;
    if (!Array.isArray(errors) || errors.length === 0) return null;
    return errors.map((error: any) => error?.message).filter(Boolean).join('; ') || 'The server refused the request.';
  };

  const executeWorkflow = async (args: { workflow: any; input?: any }): Promise<any> => {
    const { workflow, input = {} } = args;
    // The full id: the server starts exactly this version.
    const workflowId = `${workflow.nameSpace}.${workflow.name}@${workflow.version}`;

    // The registry row says what the caller may do with the workflow.
    if (Array.isArray(workflow.myPermissions) && !workflow.myPermissions.includes('EXECUTE')) {
      reactory.createNotification(`You may not start ${workflowId}.`, { type: 'warning' });
      return null;
    }

    try {
      const result = await reactory.graphqlMutation(`
        mutation StartWorkflow($workflowId: String!, $input: WorkflowExecutionInput) {
          startWorkflow(workflowId: $workflowId, input: $input) {
            id
            name
            nameSpace
            version
            status
            startTime
          }
        }
      `, {
        workflowId,
        input: {
          input,
          tags: ['executed-from-grid'],
          priority: 1
        }
      });

      const refused = refusalOf(result);
      const started = (result as any)?.data?.startWorkflow;
      if (refused || !started) {
        throw new Error(refused || 'The server did not start the workflow');
      }
      reactory.createNotification(
        `Started ${workflow.nameSpace}.${workflow.name}, version ${started.version || workflow.version}`,
        { type: 'success' }
      );
      return started;
    } catch (error: any) {
      reactory.createNotification(
        `Failed to execute workflow: ${error.message}`,
        { type: 'error' }
      );
      reactory.log('Error executing workflow', { message: error?.message, workflowId }, 'error');
      return null;
    }
  };

  return {
    executeWorkflow
  };
};

const Definition: any = {
  name: 'WorkflowManager',
  nameSpace: 'core',
  version: '1.0.0',
  component: null,
  roles: ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR'],
  componentType: ''
}

//@ts-ignore
if (window && window.reactory) {
  //@ts-ignore
  const reactory: Reactory.Client.IReactoryApi = window.reactory.api as Reactory.Client.IReactoryApi;
  reactory.registerComponent(
    Definition.nameSpace,
    Definition.name,
    Definition.version,
    WorkflowManager({ reactory }),
    ['Workflow'],
    Definition.roles,
    false,
    [],
    'workflow'
  );
  //@ts-ignore
  window.reactory.api.amq.raiseReactoryPluginEvent('loaded', { 
    componentFqn: `${Definition.nameSpace}.${Definition.name}@${Definition.version}`, 
    component: WorkflowManager 
  });
}

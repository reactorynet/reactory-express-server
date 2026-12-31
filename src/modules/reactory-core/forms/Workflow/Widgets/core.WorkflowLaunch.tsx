import Reactory from '@reactorynet/reactory-core';
import { WorkflowLaunchProps } from './types';

/**
 * WorkflowLaunch Component
 * 
 * Embeds the WorkflowLauncher form for executing workflows
 */
const WorkflowLaunch = (props: WorkflowLaunchProps) => {
  const { reactory, workflow } = props;

  const { Material, React } = reactory.getComponents<{
    Material: Reactory.Client.Web.IMaterialModule,
    React: Reactory.React
  }>([
    'material-ui.Material',
    'react.React',
  ]);

  const { MaterialCore } = Material;
  const { Box, Typography, Icon, Button, TextField, Alert, CircularProgress } = MaterialCore;

  const [inputData, setInputData] = React.useState('{}');
  const [executing, setExecuting] = React.useState(false);
  const [result, setResult] = React.useState<any>(null);
  const [error, setError] = React.useState<string | null>(null);

  const targetWorkflowFormInputId: string = `${workflow.nameSpace}.${workflow.name}InputForm@${workflow.version}`;
  const InputForm = reactory.getComponent<React.FC<any>>(targetWorkflowFormInputId);
  const executeWorkflow = async (data: any) => {
    setExecuting(true);
    setError(null);
    setResult(null);

    try {
      // Parse input JSON
      let parsedInput = {};
      try {
        const jsonString = typeof data === 'string' ? data : (inputData && inputData.trim() ? inputData : '{}');
        parsedInput = JSON.parse(jsonString);
      } catch (e) {
        throw new Error('Invalid JSON input');
      }

      const workflowId = `${workflow.nameSpace}.${workflow.name}@${workflow.version}`;

      const response = await reactory.graphqlMutation(`
        mutation StartWorkflow($workflowId: String!, $input: WorkflowExecutionInput) {
          startWorkflow(workflowId: $workflowId, input: $input) {
            id
            status
            startTime
            version
          }
        }
      `, {
        workflowId,
        input: {
          input: parsedInput,
          tags: [`launched-from-ui`],
          priority: 1
        }
      });

      // A refusal resolves with errors and no run: show what the server said.
      const errors = (response as any)?.errors;
      const refused = Array.isArray(errors) && errors.length > 0
        ? errors.map((e: any) => e?.message).filter(Boolean).join('; ')
        : null;
      if (refused || !response.data?.startWorkflow) {
        throw new Error(refused || 'The server did not start the workflow');
      }
      setResult(response.data.startWorkflow);
      reactory.createNotification('Workflow started successfully', { type: 'success' });
    } catch (err: any) {
      setError(err.message || 'Failed to execute workflow');
      reactory.createNotification('Failed to start workflow', { type: 'error' });
      reactory.log('Error executing workflow', { message: err?.message, workflowId: `${workflow.nameSpace}.${workflow.name}@${workflow.version}` }, 'error');
    } finally {
      setExecuting(false);
    }
  };

  // What the server answered: its refusal, or the run and the version that ran.
  const outcome = (
    <>
      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      {result && (
        <Alert severity="success" sx={{ mb: 2 }}>
          <Typography variant="subtitle2">Workflow Started</Typography>
          <Typography variant="caption" sx={{
            display: "block"
          }}>
            Instance ID: {result.id}
          </Typography>
          <Typography variant="caption" sx={{
            display: "block"
          }}>
            Status: {result.status}
          </Typography>
          <Typography variant="caption" sx={{
            display: "block"
          }}>
            Version: {result.version || workflow.version}
          </Typography>
        </Alert>
      )}
    </>
  );

  if(InputForm) {
    return (
      <Box sx={{ p: 3 }}>
        <Typography variant="caption" color="text.secondary" sx={{ mb: 1, display: 'block' }}>
          {workflow.nameSpace}.{workflow.name}@{workflow.version}: runs version {workflow.version}
        </Typography>
        {outcome}
        <InputForm reactory={reactory} workflow={workflow} onSubmit={(formData: any) =>{          
          executeWorkflow(JSON.stringify(formData));
        }} />
      </Box>
    );
  } else {
    return (
      <Box sx={{ p: 3 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 3 }}>
          <Icon>play_circle</Icon>
          <Typography variant="h6">
            Launch Workflow
          </Typography>
        </Box>

        <Alert severity="info" sx={{ mb: 3 }}>
          Execute this workflow with custom input parameters. The workflow will run asynchronously.
        </Alert>

        <Box sx={{ mb: 3 }}>
          <Typography variant="subtitle2" sx={{ mb: 1 }}>
            Workflow ID
          </Typography>
          <Typography 
            variant="body2" 
            sx={{ 
              p: 1.5,             
              fontFamily: 'monospace',
              borderRadius: 1
            }}
          >
            {workflow.nameSpace}.{workflow.name}@{workflow.version}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ mt: 0.5, display: 'block' }}>
            Runs version {workflow.version}. The server starts exactly the version named by this id.
          </Typography>
        </Box>

        <Box sx={{ mb: 3 }}>
          <Typography variant="subtitle2" sx={{ mb: 1 }}>
            Input Parameters (JSON)
          </Typography>
          <TextField
            fullWidth
            multiline
            rows={10}
            value={inputData}
            onChange={(e) => setInputData(e.target.value)}
            placeholder='{\n  "key": "value"\n}'
            variant="outlined"
            sx={{ 
              fontFamily: 'monospace',
              '& textarea': { fontFamily: 'monospace' }
            }}
          />
          <Typography variant="caption" color="text.secondary" sx={{ mt: 0.5, display: 'block' }}>
            Enter workflow input as JSON. Leave empty for no input parameters.
          </Typography>
        </Box>

        {outcome}

        <Box sx={{ display: 'flex', gap: 2 }}>
          <Button
            variant="contained"
            startIcon={executing ? <CircularProgress size={20} /> : <Icon>play_arrow</Icon>}
            onClick={executeWorkflow}
            disabled={executing}
          >
            {executing ? 'Starting...' : 'Start Workflow'}
          </Button>

        </Box>
      </Box>
    );
  }

};

const Definition: any = {
  name: 'WorkflowLaunch',
  nameSpace: 'core',
  version: '1.0.0',
  component: WorkflowLaunch,
  roles: ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR']
}

//@ts-ignore
if (window?.reactory?.api) {
  //@ts-ignore
  window.reactory.api.registerComponent(
    Definition.nameSpace,
    Definition.name,
    Definition.version,
    WorkflowLaunch,
    ['Workflow'],
    Definition.roles,
    true,
    [],
    'widget'
  );
  //@ts-ignore
  window.reactory.api.amq.raiseReactoryPluginEvent('loaded', { 
    componentFqn: `${Definition.nameSpace}.${Definition.name}@${Definition.version}`, 
    component: WorkflowLaunch 
  });
}

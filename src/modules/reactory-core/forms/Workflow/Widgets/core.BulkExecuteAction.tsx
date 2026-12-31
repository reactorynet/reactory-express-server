import Reactory from '@reactorynet/reactory-core';

interface BulkExecuteActionProps {
  reactory: Reactory.Client.IReactoryApi;
  selectedWorkflows: any[];
  onComplete: () => void;
  onCancel: () => void;
}

const BulkExecuteAction = (props: BulkExecuteActionProps) => {
  const { reactory, selectedWorkflows, onComplete, onCancel } = props;

  const { React, Material } = reactory.getComponents<any>(['react.React', 'material-ui.Material']);
  const { MaterialCore } = Material;
  const { Dialog, DialogTitle, DialogContent, DialogActions, Button, Typography, List, ListItem, ListItemText, CircularProgress, Alert, Icon, Box, Checkbox, FormControlLabel } = MaterialCore;

  const [processing, setProcessing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [useDefaultInput, setUseDefaultInput] = React.useState(true);

  // The registry row says what the caller may do; a workflow they may not
  // start is skipped rather than sent.
  const mayExecute = (workflow: any) => !Array.isArray(workflow.myPermissions) || workflow.myPermissions.includes('EXECUTE');
  const idOf = (workflow: any) => `${workflow.nameSpace}.${workflow.name}@${workflow.version}`;
  const startable = selectedWorkflows.filter(mayExecute);
  const skipped = selectedWorkflows.filter((workflow) => !mayExecute(workflow));
  // Workflows this dialog has already started. A second press after a partial
  // failure retries only the ones that failed, so nothing starts twice.
  const [started, setStarted] = React.useState([] as string[]);
  const pending = startable.filter((workflow) => !started.includes(idOf(workflow)));

  const handleConfirm = async () => {
    setProcessing(true);
    setError(null);

    try {
      const results = await Promise.allSettled(
        pending.map(async (workflow) => {
          const workflowId = idOf(workflow);
          const result = await reactory.graphqlMutation(`
            mutation StartWorkflow($workflowId: String!, $input: WorkflowExecutionInput) {
              startWorkflow(workflowId: $workflowId, input: $input) {
                id
                status
              }
            }
          `, {
            workflowId,
            input: {
              input: {},
              tags: ['bulk-execution'],
              priority: 1
            }
          });

          const refused = Array.isArray((result as any)?.errors) && (result as any).errors.length > 0
            ? (result as any).errors.map((e: any) => e?.message).filter(Boolean).join('; ')
            : null;
          if (refused || !result.data?.startWorkflow) {
            throw new Error(`${workflowId}: ${refused || 'the server did not start it'}`);
          }
          return { workflow, instance: result.data.startWorkflow };
        })
      );

      const startedNow = results
        .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled')
        .map((r) => idOf(r.value.workflow));
      setStarted((previous: string[]) => [...previous, ...startedNow]);
      const succeeded = startedNow.length;
      const failures = results
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => r.reason?.message || 'Failed to start');

      if (succeeded > 0) {
        reactory.createNotification(
          `Started ${succeeded} workflow${succeeded > 1 ? 's' : ''}${failures.length > 0 ? `, ${failures.length} failed` : ''}`,
          { type: failures.length === 0 && skipped.length === 0 ? 'success' : 'warning' }
        );
      }
      if (failures.length > 0) {
        // Keep the dialog open with what the server said for each one.
        setError(failures.join('\n'));
        return;
      }
      onComplete();
    } catch (err: any) {
      setError(err.message || 'Failed to execute workflows');
      reactory.createNotification('Failed to execute workflows', { type: 'error' });
    } finally {
      setProcessing(false);
    }
  };

  return (
    <Dialog open={true} onClose={onCancel} maxWidth="sm" fullWidth>
      <DialogTitle>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Icon color="primary">play_arrow</Icon>
          Execute Workflows
        </Box>
      </DialogTitle>
      <DialogContent>
        {error && <Alert severity="error" sx={{ mb: 2, whiteSpace: 'pre-line' }}>{error}</Alert>}
        <Typography variant="body1" sx={{ mb: 2 }}>
          {started.length > 0
            ? `Started ${started.length}. Retry the ${pending.length} that failed:`
            : `Execute the following ${pending.length} workflow${pending.length !== 1 ? 's' : ''}:`}
        </Typography>
        {skipped.length > 0 && (
          <Alert severity="warning" sx={{ mb: 2 }}>
            You may not start {skipped.map((w) => `${w.nameSpace}.${w.name}@${w.version}`).join(', ')}; {skipped.length > 1 ? 'they are' : 'it is'} skipped.
          </Alert>
        )}
        <List dense sx={{ maxHeight: 300, overflow: 'auto', bgcolor: '#f5f5f5', borderRadius: 1 }}>
          {pending.map((workflow, index) => (
            <ListItem key={index}>
              <ListItemText
                primary={`${workflow.nameSpace}.${workflow.name}@${workflow.version}`}
                secondary={workflow.description || 'No description'}
                slotProps={{
                  primary: { sx: { fontFamily: 'monospace', fontSize: '0.875rem' } }
                }}
              />
            </ListItem>
          ))}
        </List>
        <FormControlLabel
          control={<Checkbox checked={useDefaultInput} onChange={(e) => setUseDefaultInput(e.target.checked)} />}
          label="Use empty input for all workflows"
          sx={{ mt: 2 }}
        />
        <Alert severity="info" sx={{ mt: 2 }}>
          Workflows will start with empty input parameters and be tagged as "bulk-execution".
        </Alert>
      </DialogContent>
      <DialogActions>
        <Button onClick={onCancel} disabled={processing}>Cancel</Button>
        <Button
          onClick={handleConfirm}
          variant="contained"
          color="primary"
          disabled={processing || pending.length === 0}
          startIcon={processing ? <CircularProgress size={20} /> : <Icon>play_arrow</Icon>}
        >
          {processing ? 'Starting...' : started.length > 0 ? 'Retry failed' : 'Execute'}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

const Definition: any = {
  name: 'BulkExecuteAction',
  nameSpace: 'core',
  version: '1.0.0',
  component: BulkExecuteAction,
  roles: ['ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR']
}

//@ts-ignore
if (window?.reactory?.api) {
  //@ts-ignore
  window.reactory.api.registerComponent(Definition.nameSpace, Definition.name, Definition.version, BulkExecuteAction, ['Workflow', 'Bulk Action'], Definition.roles, true, [], 'widget');
  //@ts-ignore
  window.reactory.api.amq.raiseReactoryPluginEvent('loaded', { componentFqn: `${Definition.nameSpace}.${Definition.name}@${Definition.version}`, component: BulkExecuteAction });
}



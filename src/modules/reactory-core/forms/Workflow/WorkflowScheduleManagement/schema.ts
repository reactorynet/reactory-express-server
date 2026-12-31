import Reactory from '@reactorynet/reactory-core';

const schema: Reactory.Schema.ISchema = {
  type: 'object',
  title: 'Workflow Schedules',
  properties: {
    message: {
      type: 'string'
    },
    schedules: {
      type: 'array',
      title: 'Schedules',
      items: {
        type: 'object',
        title: 'Schedule ${formData.id}',
        properties: {
          id: { type: 'string', title: 'Schedule ID' },
          name: { type: 'string', title: 'Name' },
          description: { type: 'string', title: 'Description' },
          enabled: { type: 'boolean', title: 'Enabled' },
          kind: { type: 'string', title: 'Kind', enum: ['PLATFORM', 'PERSONAL'] },
          source: { type: 'string', title: 'Source', enum: ['FILE', 'DATABASE'] },
          workflow: {
            type: 'object',
            title: 'Workflow',
            properties: {
              id: { type: 'string', title: 'Workflow ID' },
              nameSpace: { type: 'string', title: 'Namespace' },
              name: { type: 'string', title: 'Name' },
              version: { type: 'string', title: 'Version' }
            }
          },
          schedule: {
            type: 'object',
            title: 'Schedule',
            properties: {
              cron: { type: 'string', title: 'Cron Expression' },
              timezone: { type: 'string', title: 'Timezone' },
              enabled: { type: 'boolean', title: 'Enabled' }
            }
          },
          lastRun: { type: 'string', title: 'Last Run', format: 'date-time' },
          nextRun: { type: 'string', title: 'Next Run', format: 'date-time' },
          runCount: { type: 'number', title: 'Runs' },
          errorCount: { type: 'number', title: 'Errors' },
          isRunning: { type: 'boolean', title: 'Running' }
        }
      }
    }
  }
}

const WorkflowScheduleSchemaResolver = async (
  form: Reactory.Forms.IReactoryForm, 
  args: any, 
  context: Reactory.Server.IReactoryContext, 
  info: any
): Promise<Reactory.Schema.AnySchema> => {
  const { i18n, user } = context;
  
  return schema;
}

export default WorkflowScheduleSchemaResolver;

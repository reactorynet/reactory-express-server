import Reactory from '@reactorynet/reactory-core';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  mutation: {
    // No create or update here: this list has no editor. Schedules are created
    // and edited in the Schedule tab of a workflow's details, which sends
    // createWorkflowSchedule and updateWorkflowSchedule.
    deleteSchedule: {
      name: 'deleteWorkflowSchedule',
      text: `mutation DeleteWorkflowSchedule($scheduleId: String!) {
        deleteWorkflowSchedule(scheduleId: $scheduleId) {
          success
          message
        }
      }`,
      variables: {
        'scheduleId': 'scheduleId'
      },
      resultMap: {
        'success': 'success',
        'message': 'message'
      }
    },

    startSchedule: {
      name: 'startSchedule',
      text: `mutation StartSchedule($scheduleId: String!) {
        startSchedule(scheduleId: $scheduleId) {
          success
          message
        }
      }`,
      variables: {
        'scheduleId': 'scheduleId'
      },
      resultMap: {
        'success': 'success',
        'message': 'message'
      }
    },

    stopSchedule: {
      name: 'stopSchedule',
      text: `mutation StopSchedule($scheduleId: String!) {
        stopSchedule(scheduleId: $scheduleId) {
          success
          message
        }
      }`,
      variables: {
        'scheduleId': 'scheduleId'
      },
      resultMap: {
        'success': 'success',
        'message': 'message'
      }
    }
  },
  
  queries: {
    workflowSchedules: {
      // The grid reads the result under this name: the root field.
      name: 'workflowSchedules',
      text: `query WorkflowSchedules($filter: WorkflowFilterInput, $pagination: PaginationInput) {
        workflowSchedules(filter: $filter, pagination: $pagination) {
          schedules {
            id
            name
            description
            enabled
            kind
            source
            workflow {
              id
              nameSpace
              name
              version
            }
            schedule {
              cron
              timezone
              enabled
            }
            lastRun
            nextRun
            runCount
            errorCount
            isRunning
          }
          pagination {
            page
            pages
            limit
            total
          }
        }
      }`,
      resultType: 'object',
      resultMap: {
        'pagination.page': 'paging.page',
        'pagination.total': 'paging.total',
        'pagination.limit': 'paging.pageSize',
        'schedules': 'data'
      }
    },

    workflowSchedule: {
      name: 'workflowSchedule',
      text: `query WorkflowSchedule($id: String!) {
        workflowSchedule(id: $id) {
          id
          name
          description
          enabled
          kind
          source
          workflow {
            id
            nameSpace
            name
            version
          }
          schedule {
            cron
            timezone
            enabled
          }
          lastRun
          nextRun
          runCount
          errorCount
          isRunning
        }
      }`,
      // workflowSchedule(id) answers a list.
      resultType: 'array',
      variables: {
        'scheduleId': 'id'
      }
    }
  }
}

export default graphql;

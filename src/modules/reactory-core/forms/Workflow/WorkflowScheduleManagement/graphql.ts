import Reactory from '@reactorynet/reactory-core';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  mutation: {
    // No create or update here: this list has no editor. Schedules are created
    // and edited in the Schedule tab of a workflow's details, which sends
    // createWorkflowSchedule and updateWorkflowSchedule.
    deleteSchedule: {
      name: 'DeleteWorkflowSchedule',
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
      name: 'StartSchedule',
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
      name: 'StopSchedule',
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
      name: 'WorkflowSchedules',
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
        'paging.page': 'pagination.page',
        'paging.total': 'pagination.total',
        'paging.pageSize': 'pagination.limit',
        'schedules': 'schedules'
      }
    },

    workflowSchedule: {
      name: 'WorkflowSchedule',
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
      resultType: 'object',
      variables: {
        'scheduleId': 'id'
      }
    }
  }
}

export default graphql;

import Reactory from '@reactorynet/reactory-core';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  queries: {
    workflowInstances: {
      // The grid reads the result under this name: the root field.
      name: 'workflowInstances',
      text: `query WorkflowInstances($filter: InstanceFilterInput, $pagination: PaginationInput) {
        workflowInstances(filter: $filter, pagination: $pagination) {
          instances {
            id
            name
            nameSpace
            version
            status
            progress
            startTime
            endTime
            duration
            createdBy {
              id
              fullName
              email
            }
            tags
            error {
              message
              code
              stack
            }
            steps {
              stepId
              name
              status
              startTime
              endTime
              duration
            }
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
        'instances': 'data'
      }
    },
    
    workflowInstance: {
      name: 'workflowInstance',
      text: `query WorkflowInstance($id: String!) {
        workflowInstance(id: $id) {
          id
          name
          nameSpace
          version
          status
          progress
          startTime
          endTime
          duration
          input
          output
          createdBy {
            id
            fullName
            email
          }
          tags
          error {
            message
            code
            stack
          }
          steps {
            stepId
            name
            status
            startTime
            endTime
            duration
          }
        }
      }`,
      resultType: 'object',
      variables: {
        'instanceId': 'id'
      }
    }
  },
  
  mutation: {
    pauseWorkflowInstance: {
      name: 'pauseWorkflowInstance',
      text: `mutation PauseWorkflowInstance($instanceId: String!) {
        pauseWorkflowInstance(instanceId: $instanceId) {
          success
          message
          data
        }
      }`,
      variables: {
        'instanceId': 'instanceId'
      },
      resultType: 'object',
      resultMap: {
        'success': 'success',
        'message': 'message'
      }
    },
    
    resumeWorkflowInstance: {
      name: 'resumeWorkflowInstance',
      text: `mutation ResumeWorkflowInstance($instanceId: String!) {
        resumeWorkflowInstance(instanceId: $instanceId) {
          success
          message
          data
        }
      }`,
      variables: {
        'instanceId': 'instanceId'
      },
      resultType: 'object',
      resultMap: {
        'success': 'success',
        'message': 'message'
      }
    },
    
    cancelWorkflowInstance: {
      name: 'cancelWorkflowInstance',
      text: `mutation CancelWorkflowInstance($instanceId: String!) {
        cancelWorkflowInstance(instanceId: $instanceId) {
          success
          message
          data
        }
      }`,
      variables: {
        'instanceId': 'instanceId'
      },
      resultType: 'object',
      resultMap: {
        'success': 'success',
        'message': 'message'
      }
    }
    // The server has no bulk pause, resume or cancel; each run is controlled on its own.
  }
};

export default graphql;

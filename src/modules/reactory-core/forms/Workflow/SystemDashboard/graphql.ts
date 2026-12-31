import Reactory from '@reactorynet/reactory-core';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: {
    name: 'workflowSystemStatus',
      text: `query WorkflowSystemDashboard {
        workflowSystemStatus {
          system {
            initialized
            status
            timestamp
          }
          lifecycle {
            activeInstances
            completedInstances
            failedInstances
            pausedInstances
            totalInstances
            averageExecutionTime
          }
          configuration {
            totalConfigurations
            activeConfigurations
            validationErrors
          }
          security {
            authenticatedRequests
            unauthorizedAttempts
            permissionDenials
          }
          errors {
            errorType
            count
            lastOccurrence
            workflowName
            message
          }
        }
      }`,
      resultType: 'object',
      resultMap: {
        'system': 'systemStatus.system',
        'lifecycle': 'systemStatus.lifecycle',
        'configuration': 'systemStatus.configuration',
        'security': 'systemStatus.security',        
        'errors': 'recentErrors'
      }
  },
  queries: {
    workflowSystemStatus: {
      name: 'workflowSystemStatus',
      text: `query WorkflowSystemDashboard {
        workflowSystemStatus {
          system {
            initialized
            status
            timestamp
          }
          lifecycle {
            activeInstances
            completedInstances
            failedInstances
            pausedInstances
            totalInstances
            averageExecutionTime
          }
          configuration {
            totalConfigurations
            activeConfigurations
            validationErrors
          }
          security {
            authenticatedRequests
            unauthorizedAttempts
            permissionDenials
          }
          errors {
            errorType
            count
            lastOccurrence
            workflowName
            message
          }
        }
      }`,
      resultType: 'object',
      resultMap: {
        'system': 'systemStatus.system',
        'lifecycle': 'systemStatus.lifecycle',
        'configuration': 'systemStatus.configuration',
        'security': 'systemStatus.security',        
        'errors': 'recentErrors'
      }
    }
  }
  // The server has no operation to pause or resume the workflow system or to
  // reload its configuration, so this dashboard offers none.
};

export default graphql;

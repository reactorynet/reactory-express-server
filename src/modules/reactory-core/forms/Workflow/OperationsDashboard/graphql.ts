import Reactory from '@reactorynet/reactory-core';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  // The form's data: metrics an operator may read (workflowMetrics is open to
  // ADMIN, WORKFLOW_ADMIN and WORKFLOW_OPERATOR). The audit log is left out:
  // the server answers it for ADMIN and WORKFLOW_ADMIN only, and this page is
  // offered to operators too.
  query: {
    name: 'workflowMetrics',
    text: `query WorkflowOperationsDashboard {
      workflowMetrics {
        lifecycle {
          activeInstances
          completedInstances
          failedInstances
          totalInstances
          averageExecutionTime
        }
        scheduler {
          activeSchedules
          executionsToday
          missedExecutions
          nextExecution
          lastExecution
          averageExecutionDelay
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
      'lifecycle': 'metrics.lifecycle',
      'scheduler': 'metrics.scheduler',
      'errors[].message': 'alerts[].message',
      'errors[].workflowName': 'alerts[].source',
      'errors[].lastOccurrence': 'alerts[].timestamp',
      'errors[].errorType': 'alerts[].severity'
    }
  },

  queries: {
    // The five workflows the top table shows, with their run statistics.
    topWorkflows: {
      name: 'workflows',
      text: `query WorkflowOperationsTopWorkflows {
        workflows(pagination: { page: 1, limit: 5 }, includeStatistics: true) {
          workflows {
            name
            nameSpace
            version
            statistics {
              totalExecutions
              successfulExecutions
              failedExecutions
              averageExecutionTime
            }
          }
        }
      }`,
      resultType: 'object',
      resultMap: {
        'workflows': 'data'
      }
    },

    workflowAlerts: {
      name: 'WorkflowAlerts',
      text: `query WorkflowAlerts {
        workflowSystemStatus {
          errors {
            errorType
            count
            lastOccurrence
            workflowName
            message
          }
          security {
            securityEvents {
              event
              timestamp
              userId
              severity
            }
          }
        }
      }`,
      resultType: 'object',
      resultMap: {
        'errors': 'data.errors',
        'securityEvents': 'data.securityEvents'
      }
    }
  }
  // The server has no operation to acknowledge or dismiss an alert, so the
  // alert list is read-only.
};

export default graphql;

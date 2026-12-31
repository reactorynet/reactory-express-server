const uiSchema: any = {
  'ui:options': {
    showSubmit: false,
    showRefresh: false,
    showHelp: true
  },
  'ui:field': 'GridLayout',
  'ui:grid-options': {
    container: 'Paper',
    containerProps: {
      elevation: 0,
      square: true,
      variant: 'outlined',
    },
    sx: {
      border: "none",
      padding: 0,
      marginTop: 0,
      marginBottom: 0,
      minHeight: "100%",
      display: "flex",
      flexDirection: "column",
    },
  },
  'ui:grid-layout': [
    { 
      metrics: { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 },
      sx: {
        backgroundColor: "#FFFFFF",
      }
    },
    {
      // No recent activity: its source, the audit log, is for ADMIN and
      // WORKFLOW_ADMIN only, and this page is offered to operators too.
      alerts: { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 },
      sx: {
        border: "none",
        padding: 8,
        marginTop: 8,
        marginBottom: 8,
        minHeight: "100%",
        display: "flex",
        flexDirection: "column",
      }
    },
    {
      topWorkflows: { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 }
    }
  ],
  metrics: {
    'ui:field': 'GridLayout',
    'ui:grid-options': {
      container: 'Paper',
      containerProps: {
        elevation: 0,
        square: true,
        variant: 'outlined',
      },      
    },
    'ui:grid-layout': [
      {
        // No performance card: workflowMetrics has no throughput or queue data.
        lifecycle: { xs: 12, sm: 6, md: 6, lg: 6, xl: 6 },
        scheduler: { xs: 12, sm: 6, md: 6, lg: 6, xl: 6 }
      }
    ],
    lifecycle: {
      'ui:widget': 'CardWidget',
      'ui:options': {
        title: 'Active Workflows',
        description: '${formData?.activeInstances || 0} instances running',
        displayValue: true,
        // The card receives its own field (metrics.lifecycle) as formData and
        // shows what `mapping` puts in `value`.
        mapping: { 'formData.activeInstances': { key: 'value', default: 0 } },
        headerOptions: {
          sx: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center'
          }
        },
        actions: [
          {
            label: 'View Active',
            icon: 'play_circle',
            onClick: 'event:lifecycle:viewActive'
          },
          {
            label: 'View Completed (${formData?.completedInstances || 0})',
            icon: 'check_circle',
            onClick: 'event:lifecycle:viewCompleted'
          },
          {
            label: 'View Failed (${formData?.failedInstances || 0})',
            icon: 'error',
            onClick: 'event:lifecycle:viewFailed',
            visible: '${formData?.failedInstances > 0}'
          }
        ]
      }
    },
    scheduler: {
      'ui:widget': 'CardWidget',
      'ui:options': {
        title: 'Active Schedules',
        description: '${formData?.executionsToday || 0} runs today',
        displayValue: true,
        mapping: { 'formData.activeSchedules': { key: 'value', default: 0 } },
        headerOptions: {
          sx: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center'
          }
        },
        actions: [
          {
            label: 'View Schedules',
            icon: 'schedule',
            onClick: 'event:scheduler:viewActive'
          },
          {
            label: 'View Missed (${formData?.missedExecutions || 0})',
            icon: 'warning',
            onClick: 'event:scheduler:viewMissed',
            visible: '${formData?.missedExecutions > 0}'
          },
          {
            label: 'Next: ${formData?.nextExecution ? reactory.utils.moment(formData.nextExecution).fromNow() : "N/A"}',
            icon: 'schedule_send',
            onClick: 'event:scheduler:viewNext'
          }
        ]
      }
    },
    performance: {
      'ui:widget': 'CardWidget',
      'ui:options': {
        title: 'Throughput',
        description: '${formData?.metrics?.performance?.errorRate || 0}% error rate',
        displayValue: true,
        value: '${formData?.metrics?.performance?.throughput || 0}/hr',
        headerOptions: {
          sx: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center'
          }
        },
        actions: [
          {
            label: 'View Performance',
            icon: 'speed',
            onClick: 'event:performance:viewMetrics'
          },
          {
            label: 'View Errors (${formData?.metrics?.performance?.errorRate || 0}%)',
            icon: 'error_outline',
            onClick: 'event:performance:viewErrors',
            visible: '${formData?.metrics?.performance?.errorRate > 5}'
          },
          {
            label: 'View Queue (${formData?.metrics?.performance?.queueDepth || 0})',
            icon: 'queue',
            onClick: 'event:performance:viewQueue',
            visible: '${formData?.metrics?.performance?.queueDepth > 0}'
          },
          {
            label: 'Resources (${formData?.metrics?.performance?.resourceUtilization || 0}%)',
            icon: 'memory',
            onClick: 'event:performance:viewResources'
          }
        ]
      }
    }
  },
  recentActivity: {
    'ui:widget': 'MaterialListWidget',
    'ui:options': {
      title: 'Recent Activity',
      dense: true,
      maxItems: 8,
      itemTemplate: {
        primary: '${item.event}',
        secondary: '${item.workflowName} - ${item.status}',
        timestamp: '${item.timestamp}',
        avatar: {
          icon: '${item.status === "COMPLETED" ? "check_circle" : item.status === "FAILED" ? "error" : item.status === "RUNNING" ? "play_circle" : "schedule"}',
          color: '${item.status === "COMPLETED" ? "success" : item.status === "FAILED" ? "error" : item.status === "RUNNING" ? "primary" : "default"}'
        }
      },
      actions: [
        {
          label: 'View All Activity',
          icon: 'list',
          onClick: 'event:activity:viewAll'
        },
        {
          label: 'Export Log', 
          icon: 'download',
          onClick: 'event:activity:export'
        }
      ],
      itemActions: [
        {
          label: 'View Details',
          icon: 'visibility',
          onClick: 'event:activity:viewDetails'
        }
      ]
    }
  },
  alerts: {
    'ui:widget': 'MaterialListWidget',
    'ui:options': {
      title: 'Active Alerts',
      dense: true,
      maxItems: 8,
      itemTemplate: {
        primary: '${item.message}',
        secondary: '${item.source} • ${reactory.utils.moment(item.timestamp).fromNow()}',
        avatar: {
          icon: '${item.severity === "critical" ? "error" : item.severity === "warning" ? "warning" : "info"}',
          color: '${item.severity === "critical" ? "error" : item.severity === "warning" ? "warning" : "info"}'
        },
        badge: {
          show: '${!item.acknowledged}',
          color: '${item.severity === "critical" ? "error" : item.severity === "warning" ? "warning" : "info"}',
          variant: 'dot'
        }
      },
      groupBy: 'severity',
      sortBy: 'timestamp',
      sortOrder: 'desc',
      // Alerts cannot be acknowledged or cleared: the server has no operation for it.
      itemActions: [
        {
          label: 'View Source',
          icon: 'open_in_new',
          onClick: 'event:alert:viewSource'
        }
      ]
    }
  },
  topWorkflows: {
    'ui:widget': 'MaterialTableWidget',
    'ui:options': {
      title: 'Workflows',
      columns: [
        {
          title: 'Workflow',
          field: 'name',
          component: 'core.LabelComponent@1.0.0',
          props: {
            uiSchema: {
              'ui:options': {
                variant: 'subtitle2',
                format: '${rowData.nameSpace}.${rowData.name}@${rowData.version}'
              }
            }
          }
        },
        {
          title: 'Executions',
          field: 'statistics.totalExecutions',
          component: 'core.LabelComponent@1.0.0',
          props: {
            uiSchema: {
              'ui:options': {
                variant: 'body2',
                format: '${rowData.statistics ? rowData.statistics.totalExecutions : 0}'
              }
            }
          }
        },
        {
          title: 'Failed',
          field: 'statistics.failedExecutions',
          component: 'core.LabelComponent@1.0.0',
          props: {
            uiSchema: {
              'ui:options': {
                variant: 'body2',
                format: '${rowData.statistics ? rowData.statistics.failedExecutions : 0}'
              }
            }
          }
        }
      ],
      remoteData: true,
      query: 'topWorkflows',
      resultMap: {
        'workflows': 'data'
      },
      pageSize: 5,
      showPaging: false,
      elevation: 1
    }
  }
};

export default uiSchema;

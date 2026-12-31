import Reactory from "@reactorynet/reactory-core";

const BaseUISchema: Reactory.Schema.IFormUISchema = {
  'ui:form': {
    componentType: "div",
    showSubmit: false,
    showRefresh: true,
    toolbarPosition: "top",
    toolbarStyle: {
      display: 'flex',
      justifyContent: 'flex-end'
    },
    showSchemaSelectorInToolbar: true,
    schemaSelector: {
      variant: 'icon-button',
    }
  },
  'ui:title': null,  
  'ui:field': 'GridLayout',
  'ui:grid-layout': [
    {
      schedules: { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 }
    }
  ],  
};

const MaterialTableUIOptions: Reactory.Client.Components.IMaterialTableWidgetOptions = {
  showLabel: false,
  // No add or delete buttons and no row actions: the components they called
  // (a schedule form, a schedule manager, a launcher, a details panel) are not
  // registered. Schedules are created, edited and deleted in the Schedule tab
  // of a workflow's details in the registry, and in the Workflow Commander.
  allowAdd: false,
  allowDelete: false,
  search: true,
  columns: [
    // Schedule ID - Copyable
    {
      title: 'Schedule ID',
      field: 'id',
      width: 150,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'body2',
            format: '${rowData.id.substring(0, 8)}...',
            copyToClipboard: true,
            copyValue: '${rowData.id}',
            style: {
              fontFamily: 'monospace',
              fontWeight: 600,
              color: '#1976d2'
            }
          }
        }
      },
      cellStyle: {
        fontFamily: 'monospace'
      }
    },
    
    // Enabled/Disabled Status Badge
    {
      title: 'Status',
      field: 'enabled',
      width: 120,
      component: 'StatusBadgeWidget',
      propsMap: {
        'rowData.enabled': 'value'
      },
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'filled',
            size: 'small',
            valueMap: {
              'true': 'ENABLED',
              'false': 'DISABLED'
            },
            colorMap: {
              'true': '#4caf50',
              'false': '#757575'
            },
            iconMap: {
              'true': 'check_circle',
              'false': 'cancel'
            }
          }
        }
      },
      defaultSort: 'desc'
    },
    
    // Schedule name
    {
      title: 'Name',
      field: 'name',
      width: 200,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'body2',
            format: '${rowData.name}'
          }
        }
      }
    },

    // Workflow id as the schedule names it
    {
      title: 'Workflow',
      field: 'workflow.id',
      width: 280,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'subtitle2',
            format: '${rowData.workflow ? rowData.workflow.id : ""}',
            style: {
              fontWeight: 600
            }
          }
        }
      }
    },
    
    // Cron Expression with visual indicator
    {
      title: 'Schedule',
      field: 'schedule.cron',
      width: 200,
      component: 'CronExpressionWidget',
      propsMap: {
        'rowData.schedule.cron': 'expression',
        'rowData.schedule.timezone': 'timezone'
      },
      props: {
        uiSchema: {
          'ui:options': {
            showDescription: true,
            showNextRun: false,
            style: {
              fontFamily: 'monospace',
              backgroundColor: '#f5f5f5',
              padding: '4px 8px',
              borderRadius: '4px'
            }
          }
        }
      }
    },
    
    // Timezone
    {
      title: 'Timezone',
      field: 'schedule.timezone',
      width: 120,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'body2',
            format: '${(rowData.schedule && rowData.schedule.timezone) || "UTC"}',
            icon: 'schedule'
          }
        }
      }
    },
    
    // Runs and errors
    {
      title: 'Runs',
      field: 'runCount',
      width: 150,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'body2',
            format: '${rowData.runCount || 0} runs, ${rowData.errorCount || 0} errors'
          }
        }
      },
      type: 'numeric'
    },

    // Last Execution - Relative Time
    {
      title: 'Last Run',
      field: 'lastRun',
      width: 150,
      component: 'RelativeTimeWidget',
      propsMap: {
        'rowData.lastRun': 'date'
      },
      props: {
        uiSchema: {
          'ui:options': {
            format: 'relative',
            tooltip: true,
            tooltipFormat: 'YYYY-MM-DD HH:mm:ss',
            emptyText: 'Never'
          }
        }
      },
      type: 'datetime'
    },
    
    // Next Execution - Countdown/Relative Time
    {
      title: 'Next Run',
      field: 'nextRun',
      width: 150,
      component: 'RelativeTimeWidget',
      propsMap: {
        'rowData.nextRun': 'date'
      },
      props: {
        uiSchema: {
          'ui:options': {
            format: 'relative',
            tooltip: true,
            tooltipFormat: 'YYYY-MM-DD HH:mm:ss',
            emptyText: 'N/A',
            futurePrefix: 'in ',
            autoRefresh: true,
            refreshInterval: 60000
          }
        }
      },
      type: 'datetime',
      defaultSort: 'asc'
    },
    
    // Kind: a platform schedule or someone's personal one
    {
      title: 'Kind',
      field: 'kind',
      width: 110,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'body2',
            format: '${rowData.kind || ""}'
          }
        }
      }
    },
  ],
  remoteData: true,
  query: 'workflowSchedules',
  
  // Base row styling
  rowStyle: {
    // Default row style
  },
  altRowStyle: {
    backgroundColor: '#fafafa'
  },
  selectedRowStyle: {
    backgroundColor: '#e3f2fd'
  },
  
  // Conditional row styling based on field values
  conditionalRowStyling: [
    {
      field: 'enabled',
      condition: 'false',
      style: {
        opacity: 0.6,
        backgroundColor: '#f5f5f5'
      }
    },
    {
      field: 'nextRun',
      condition: (value: any) => {
        if (!value) return false;
        const nextRun = new Date(value);
        const now = new Date();
        const hoursUntil = (nextRun.getTime() - now.getTime()) / (1000 * 60 * 60);
        return hoursUntil < 1 && hoursUntil > 0;
      },
      style: {
        backgroundColor: '#fff8e1',
        borderLeft: '4px solid #ff9800'
      }
    }
  ],
  
  options: {
    selection: true,
    search: true,
    searchFieldAlignment: 'left',
    grouping: true,
    filtering: true,
    exportButton: true,
    exportAllData: true,
    columnsButton: true,
    pageSize: 25,
    pageSizeOptions: [10, 25, 50, 100],
    emptyRowsWhenPaging: false,
    debounceInterval: 500,
    thirdSortClick: false,
    padding: 'default',
    
    // Detail panel settings
    detailPanelType: 'single',
    showDetailPanelIcon: true,
    detailPanelColumnAlignment: 'left',
  },
  
  // Header styling
  headerStyle: {
    backgroundColor: '#f5f5f5',
    fontWeight: 600,
    fontSize: '0.875rem',
    borderBottom: '2px solid #e0e0e0'
  },
  
  refreshEvents: [
    { name: "core.WorkflowScheduleCreatedEvent" },
    { name: "core.WorkflowScheduleUpdatedEvent" },
    { name: "core.WorkflowScheduleDeletedEvent" }
  ],
  
  detailPanelProps: {
    useCase: 'grid'
  },
  
  detailPanelPropsMap: {
    'props.rowData': 'schedule',    
  },
  
  resultMap: {
    'pagination.page': 'paging.page',
    'pagination.total': 'paging.total',
    'pagination.limit': 'paging.pageSize',
    'schedules': 'data'
  },
  
  // The names of WorkflowSchedules' variables: filter and pagination.
  variables: {
    'query.search': 'filter.searchString',
    'query.page': 'pagination.page',
    'query.pageSize': 'pagination.limit',
  }
}

export const GridUISchema: Reactory.Schema.IFormUISchema = {
  ...BaseUISchema,
  schedules: {
    'ui:title': null,
    'ui:widget': 'MaterialTableWidget',
    'ui:options': MaterialTableUIOptions
  }
}

// List View Alternative
const ListUIOptions: Reactory.Client.Components.IMaterialListWidgetOptions = {      
  primaryText: '${item.name} (${item.workflow ? item.workflow.id : ""})',
  secondaryText: 'Next run: ${item.nextRun ? reactory.utils.moment(item.nextRun).fromNow() : "not scheduled"}',
  showAvatar: false,
  showTitle: true,
  showLabel: false,    
  allowAdd: false,
  secondaryAction: {      
    action: 'mount',
    componentFqn: 'core.WorkflowScheduleStatusComponent@1.0.0',
    propsMap: {
      'item.enabled': 'enabled',
      'item': 'schedule'
    },
    props: {
      useCase: 'list'
    },
  },
  remoteData: true,
  query: 'workflowSchedules',
  options: {},
  resultMap: {
    'pagination.page': 'paging.page',
    'pagination.total': 'paging.total',
    'pagination.limit': 'paging.pageSize',
    'schedules': 'data'
  },
  variables: {
    'search': 'filter.searchString',
    'pagination.page': 'paging.page',
    'pagination.limit': 'paging.pageSize',
  },
  title: 'Workflow Schedules',
  titleClass: 'title',
  jss: {
    root: {
      display: 'flex',
      flexDirection: 'column',
    },
    title: {
      fontSize: '20px',
      fontWeight: 'bold',
      textAlign: 'center',
    },
    list: {
      minWidth: '70%',
      margin: 'auto',
      maxHeight: '80%',
      minHeight: '80%',
    }
  }
}

export const ListUiSchema: Reactory.Schema.IUISchema = {
  ...BaseUISchema,
  schedules: {
    'ui:widget': 'MaterialListWidget',
    'ui:title': null,
    'ui:options': ListUIOptions as Reactory.Schema.IUISchemaOptions,
  },
}

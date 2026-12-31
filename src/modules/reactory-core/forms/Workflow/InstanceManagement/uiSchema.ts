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
      instances: { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 }
    }
  ],  
};

const MaterialTableUIOptions: Reactory.Client.Components.IMaterialTableWidgetOptions = {
  showLabel: false,
  allowAdd: false,
  allowDelete: true,
  search: true,
  deleteButtonProps: {
    icon: 'delete',
    tooltip: 'Delete completed/failed instances',
    onClick: 'core.WorkflowInstanceManager@1.0.0/deleteInstance'
  },
  columns: [
    // Instance ID - Copyable
    {
      title: 'Instance ID',
      field: 'id',
      width: 180,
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
    
    // Status Badge with Color Coding
    {
      title: 'Status',
      field: 'status',
      width: 140,
      component: 'StatusBadgeWidget',
      propsMap: {
        'rowData.status': 'value'
      },
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'filled',
            size: 'small',
            colorMap: {
              'PENDING': '#9e9e9e',
              'RUNNING': '#2196f3',
              'COMPLETED': '#4caf50',
              'FAILED': '#f44336',
              'PAUSED': '#ff9800',
              'CANCELLED': '#757575'
            },
            iconMap: {
              'PENDING': 'schedule',
              'RUNNING': 'play_circle',
              'COMPLETED': 'check_circle',
              'FAILED': 'error',
              'PAUSED': 'pause_circle',
              'CANCELLED': 'cancel'
            },
            labelFormat: '${value}'
          }
        }
      },
      defaultSort: 'desc'
    },
    
    // Workflow Name - Full ID
    {
      title: 'Workflow',
      field: 'name',
      width: 280,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'subtitle2',
            format: '${rowData.nameSpace}.${rowData.name}@${rowData.version}',
            style: {
              fontWeight: 600
            }
          }
        }
      }
    },
    
    // Progress Bar
    {
      title: 'Progress',
      field: 'progress',
      width: 150,
      component: 'ProgressBarWidget',
      propsMap: {
        'rowData.progress': 'value',
        'rowData.status': 'status'
      },
      props: {
        uiSchema: {
          'ui:options': {
            showPercentage: true,
            variant: 'determinate',
            size: 'medium',
            colorByStatus: {
              'RUNNING': 'primary',
              'PAUSED': 'warning',
              'COMPLETED': 'success',
              'FAILED': 'error',
              'CANCELLED': 'default'
            }
          }
        }
      }
    },
    
    // Start Time - Relative Time
    {
      title: 'Started',
      field: 'startTime',
      width: 150,
      component: 'RelativeTimeWidget',
      propsMap: {
        'rowData.startTime': 'date'
      },
      props: {
        uiSchema: {
          'ui:options': {
            format: 'relative',
            tooltip: true,
            tooltipFormat: 'YYYY-MM-DD HH:mm:ss',
            autoRefresh: true,
            refreshInterval: 60000
          }
        }
      },
      type: 'datetime',
      defaultSort: 'desc'
    },
    
    // End Time
    {
      title: 'Ended',
      field: 'endTime',
      width: 150,
      component: 'RelativeTimeWidget',
      propsMap: {
        'rowData.endTime': 'date'
      },
      props: {
        uiSchema: {
          'ui:options': {
            format: 'relative',
            tooltip: true,
            tooltipFormat: 'YYYY-MM-DD HH:mm:ss',
            emptyText: 'Running...'
          }
        }
      },
      type: 'datetime'
    },
    
    // Duration
    {
      title: 'Duration',
      field: 'duration',
      width: 120,
      component: 'DurationWidget',
      propsMap: {
        'rowData.duration': 'milliseconds'
      },
      props: {
        uiSchema: {
          'ui:options': {
            format: 'humanized',
            emptyText: 'N/A'
          }
        }
      },
      type: 'numeric'
    },
    
    // Created By User
    {
      title: 'Created By',
      field: 'createdBy',
      width: 150,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'body2',
            format: '${(rowData.createdBy && (rowData.createdBy.fullName || rowData.createdBy.email)) || "System"}',
            icon: 'person'
          }
        }
      }
    },
    
    // Tags as Chips
    {
      title: 'Tags',
      field: 'tags',
      width: 180,
      component: 'ChipArrayWidget',
      propsMap: {
        'rowData.tags': 'values'
      },
      props: {
        uiSchema: {
          'ui:options': {
            size: 'small',
            variant: 'outlined',
            color: 'default',
            maxDisplay: 2
          }
        }
      }
    },
  ],
  remoteData: true,
  query: 'workflowInstances',
  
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
      field: 'status',
      condition: 'FAILED',
      style: {
        backgroundColor: '#ffebee',
        borderLeft: '4px solid #f44336'
      }
    },
    {
      field: 'status',
      condition: 'RUNNING',
      style: {
        backgroundColor: '#e3f2fd',
        borderLeft: '4px solid #2196f3'
      }
    },
    {
      field: 'status',
      condition: 'PAUSED',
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
    { name: "core.WorkflowInstanceUpdatedEvent" },
    { name: "core.WorkflowInstanceCompletedEvent" },
    { name: "core.WorkflowInstanceFailedEvent" }
  ],
  
  // No row actions: the components they called (an instance manager and an
  // instance details panel) are not registered, so none of them could run.
  // Runs are paused, resumed and cancelled from the Commander and from the
  // workflow details panel.

  detailPanelProps: {
    useCase: 'grid'
  },
  
  detailPanelPropsMap: {
    'props.rowData': 'instance',    
  },
  
  resultMap: {
    'pagination.page': 'paging.page',
    'pagination.total': 'paging.total',
    'pagination.limit': 'paging.pageSize',
    'instances': 'data'
  },
  
  // The names of WorkflowInstances' variables: filter (InstanceFilterInput,
  // which has no text search) and pagination.
  variables: {
    'query.page': 'pagination.page',
    'query.pageSize': 'pagination.limit',
    'filter.workflowName': 'filter.workflowName',
    'filter.nameSpace': 'filter.nameSpace',
    'filter.status': 'filter.status'
  }
}

export const GridUISchema: Reactory.Schema.IFormUISchema = {
  ...BaseUISchema,
  instances: {
    'ui:title': null,
    'ui:widget': 'MaterialTableWidget',
    'ui:options': MaterialTableUIOptions
  }
}

// List View Alternative
const ListUIOptions: Reactory.Client.Components.IMaterialListWidgetOptions = {      
  primaryText: '${item.name} (${item.status})',
  secondaryText: 'Started: ${reactory.utils.moment(item.startTime).fromNow()}',
  showAvatar: false,
  showTitle: true,
  showLabel: false,    
  allowAdd: false,
  secondaryAction: {      
    action: 'mount',
    componentFqn: 'core.WorkflowInstanceStatusComponent@1.0.0',
    propsMap: {
      'item.status': 'status',
      'item': 'instance'
    },
    props: {
      useCase: 'list'
    },
  },
  remoteData: true,
  query: 'workflowInstances',
  options: {},
  resultMap: {
    'pagination.page': 'paging.page',
    'pagination.total': 'paging.total',
    'pagination.limit': 'paging.pageSize',
    'instances': 'data'
  },
  variables: {
    // InstanceFilterInput has no text search.
    'paging.page': 'pagination.page',
    'paging.pageSize': 'pagination.limit',
  },
  title: 'Workflow Instances',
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
  instances: {
    'ui:widget': 'MaterialListWidget',
    'ui:title': null,
    'ui:options': ListUIOptions as Reactory.Schema.IUISchemaOptions,
  },
}

export default GridUISchema;

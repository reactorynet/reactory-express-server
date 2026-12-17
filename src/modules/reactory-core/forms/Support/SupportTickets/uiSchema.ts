import Reactory from "@reactorynet/reactory-core";
import { SUPPORT_TICKET_DETAILS_LINK_FORMAT } from '../shared/ticketReference';

const ListUIOptions: Reactory.Client.Components.IMaterialListWidgetOptions = {      
    primaryText: '${itemIndex + 1}. ${item.reference}',
    secondaryText: '${item.request}',
    showAvatar: false,
    showTitle: true,
    showLabel: false,    
    allowAdd: false,
    secondaryAction: {      
      action: 'mount',
      componentFqn: 'core.SupportTicketStatusComponent@1.0.0',
      propsMap: {
        'item.status': 'status',
        'item': 'ticket'
      },
      props: {
        useCase: 'list'
      },
    },
    remoteData: true,
    query: 'openTickets',
    options: {},
    resultMap: {
      'paging.page': 'paging.page',
      'paging.total': 'paging.totalCount',
      'paging.pageSize': 'paging.pageSize',
      'tickets': 'data'
    },
    variables: {
      'search': 'filter.searchString',
      'paging.page': 'paging.page',
      'paging.pageSize': 'paging.pageSize',
      // The list view has no toolbar/filter UI of its own. It therefore always
      // uses the route default: every non-closed ticket. MaterialListWidget
      // maps the form context (which carries the route's componentProps).
      'formContext.props.defaultFilter.statusNot': 'filter.statusNot',
      'formContext.props.defaultFilter.excludeClosed': 'filter.excludeClosed',
    },
    title: 'Support Tickets',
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

const ticketsListUISchema: Reactory.Schema.IUISchema = {
  'ui:widget': 'MaterialListWidget',
  'ui:title': null,
  'ui:options': ListUIOptions as Reactory.Schema.IUISchemaOptions,
};


const BaseUISchema: Reactory.Schema.IFormUISchema = {
  // `message` is a schema-level data field (a GraphQL result / error carrier —
  // see the `ReactoryUserQueryFailed { message }` fragment in ./graphql.ts), not
  // a form input. It is intentionally absent from `ui:grid-layout`, which the
  // engine treats as the render list; marking it hidden as well keeps it out of
  // the form even on engines/paths that enumerate the schema. It must stay in
  // the schema so result mapping and validation are unaffected.
  message: {
    'ui:hidden': true,
  },
  'ui:form': {
    componentType: "div",
    showSubmit: false,
    showRefresh: false,    
    toolbarPosition: "top",
    toolbarStyle: {
      display: 'flex',
      justifyContent: 'flex-end'
    },  
    showSchemaSelectorInToolbar: true,
    schemaSelector: {
      //buttonTitle: 'VIEW STYLE',
      //buttonVariant: 'icon-button',
      variant: 'icon-button',
    }
  },
  // @ts-ignore
  'ui:title': {
   jss: {
    paddingLeft: '24px',
   }
  },  
  'ui:field': 'GridLayout',
  'ui:grid-layout': [
    {
      tickets: { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 }
    }
  ],  
};

export const ListUiSchema: Reactory.Schema.IUISchema = {
  ...BaseUISchema,
  tickets: ticketsListUISchema,
}

const MaterialTableUIOptions: Reactory.Client.Components.IMaterialTableWidgetOptions = {
  showLabel: false,
  allowAdd: true,
  allowDelete: true,
  search: false, // We'll use our custom toolbar search instead
  addButtonProps: {
    icon: 'add',
    tooltip: 'reactory:support-ticket.ticket-grid.add-ticket-button.tooltip',
    onClick: 'core.SupportTicketWorkflow@1.0.0/addNew'
  },
  deleteButtonProps: {
    icon: 'delete',
    tooltip: 'reactory:support-ticket.ticket-grid.delete-ticket-button.tooltip',
    onClick: 'core.SupportTicketWorkflow@1.0.0/deleteTicket'
  },  
  columns: [
    // Reference — the ticket's shareable identity, and the only sensible link
    // target for a details page. References contain forward slashes
    // (PARTNER-HASH/YYYYMMDD/HASH); the details route captures them with a
    // splat, so the reference is interpolated verbatim (see
    // ../shared/ticketReference).
    {
      title: 'Ref',
      field: 'reference',
      width: 240,
      component: 'LinkFieldWidget',
      props: {
        uiSchema: {
          'ui:options': {
            component: 'link',
            format: SUPPORT_TICKET_DETAILS_LINK_FORMAT,
            title: '${rowData.reference}',
            icon: 'open_in_new',
            iconPosition: 'right',
            iconOptions: { fontSize: 'small' },
            showLabel: false,
            sx: {
              fontFamily: 'monospace',
              fontWeight: 600,
              fontSize: '0.8rem',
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
      width: 150,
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
              'new': '#9c27b0',
              'open': '#2196f3',
              'in-progress': '#ff9800',
              'pending': '#fbc02d',
              'resolved': '#4caf50',
              'closed': '#757575',
              'on-hold': '#fbc02d'
            },
            iconMap: {
              'new': 'fiber_new',
              'open': 'folder_open',
              'in-progress': 'pending',
              'pending': 'schedule',
              'resolved': 'check_circle',
              'closed': 'check_circle_outline',
              'on-hold': 'pause_circle'
            },
            labelFormat: '${value.replace(/_/g, " ").replace(/-/g, " ")}'
          }
        }
      }
    },
    
    // Priority Badge with Color Coding and Icons
    {
      title: 'Priority',
      field: 'priority',
      width: 130,
      component: 'StatusBadgeWidget',
      propsMap: {
        'rowData.priority': 'value'
      },
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'filled',
            size: 'small',
            colorMap: {
              'critical': '#d32f2f',
              'high': '#f57c00',
              'medium': '#1976d2',
              'low': '#757575'
            },
            iconMap: {
              'critical': 'local_fire_department',
              'high': 'arrow_upward',
              'medium': 'remove',
              'low': 'arrow_downward'
            },
            labelFormat: '${value.replace(/_/g, " ").replace(/-/g, " ")}'
          }
        }
      },
      defaultSort: 'desc'
    },
    
    // Request Title - Main Subject
    {
      title: 'Request',
      field: 'request',
      width: 300,
      component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'body2',
            format: '${rowData.request}',
            style: {
              fontWeight: 500
            }
          }
        }
      },
      cellStyle: {
        fontWeight: 500
      }
    },
    
    // Request Type
    {
      title: 'Type',
      field: 'requestType',
      width: 130,
      component: 'StatusBadgeWidget',
      propsMap: {
        'rowData.requestType': 'value'
      },
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'outlined',
            size: 'small',
            colorMap: {
              'bug': '#f44336',
              'feature': '#9c27b0',
              'question': '#2196f3',
              'support': '#4caf50',
              'other': '#757575'
            },
            iconMap: {
              'bug': 'bug_report',
              'feature': 'lightbulb',
              'question': 'help',
              'support': 'support_agent',
              'other': 'more_horiz'
            }
          }
        }
      }
    },
    
    // Logged By User with Avatar
    {
      title: 'Logged By',
      field: 'createdBy',
      width: 180,
      component: 'UserAvatarWidget',
      propsMap: {
        'rowData.createdBy': 'user'
      },
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'chip',
            size: 'small',
            showEmail: true
          }
        }
      }
    },
    
    // Assigned To User with Avatar
    {
      title: 'Assigned To',
      field: 'assignedTo',
      width: 180,
      component: 'UserAvatarWidget',
      propsMap: {
        'rowData.assignedTo': 'user'
      },
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'chip',
            size: 'small',
            showEmail: true,
            unassignedText: 'Unassigned',
            unassignedIcon: 'person_add_disabled',
            editable: true,            
            dialogTitle: 'Assign Ticket To',
            showFilters: true,
            userListQuery: 'users',
            // Selecting a user assigns immediately (no confirmation step).
            // Resolved by UserAvatar as a declarative "componentFqn/method" handler.
            onClick: 'core.SupportTicketWorkflow@1.0.0/assignTicket',
          }
        }
      }
    },
    
    // Created Date - Relative Time
    {
      title: 'Created',
      field: 'createdDate',
      width: 150,
      component: 'RelativeTimeWidget',
      propsMap: {
        'rowData.createdDate': 'date'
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
    
    // Last Updated Date - Relative Time
    {
      title: 'Updated',
      field: 'updatedDate',
      width: 150,
      component: 'RelativeTimeWidget',
      propsMap: {
        'rowData.updatedDate': 'date'
      },
      props: {
        uiSchema: {
          'ui:options': {
            format: 'relative',
            tooltip: true,
            tooltipFormat: 'YYYY-MM-DD HH:mm:ss'
          }
        }
      },
      type: 'datetime'
    },
    
    // Comments Count Badge
    {
      title: 'Comments',
      field: 'comments',
      width: 100,
      align: 'center',
      component: 'CountBadgeWidget',
      propsMap: {
        'rowData.comments': 'formData'
      },
      props: {
        uiSchema: {
          'ui:options': {
            icon: 'comment',
            showZero: true,
            color: 'primary',
            singularLabel: 'comment',
            pluralLabel: 'comments'
          }
        }
      }
    },
    
    // Attachments Count Badge
    {
      title: 'Files',
      field: 'documents',
      width: 100,
      align: 'center',
      component: 'CountBadgeWidget',
      propsMap: {
        'rowData.documents': 'formData'
      },
      props: {
        uiSchema: {
          'ui:options': {
            icon: 'attach_file',
            showZero: true,
            color: 'default',
            singularLabel: 'file',
            pluralLabel: 'files'
          }
        }
      }
    },
  ],
  remoteData: true,
  query: 'openTickets',
  // Base row styling (static objects only - no functions)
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
      field: 'priority',
      condition: 'critical',
      style: {
        backgroundColor: '#ffebee',
        borderLeft: '4px solid #d32f2f'
      }
    },
    {
      field: 'priority',
      condition: 'high',
      style: {
        backgroundColor: '#fff8e1',
        borderLeft: '4px solid #f57c00'
      }
    },
    {
      field: 'isOverdue',
      condition: 'true',
      style: {
        backgroundColor: '#fce4ec',
        borderLeft: '4px solid #e91e63'
      }
    }
  ],
  
  options: {
    selection: true,
    search: true,
    searchFieldAlignment: 'left',
    grouping: true,
    filtering: false, // Can enable later with advanced filters
    exportButton: true,
    exportAllData: true,
    columnsButton: true, // Show/hide columns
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
    fontWeight: 600,
    fontSize: '0.875rem',    
  },
  // Refresh the grid when a ticket is deleted or updated (e.g. reassigned from the
  // "Assigned To" column picker) so the row reflects the new value without a reload.
  // The grid re-runs its query whenever the Support feature publishes a change.
  // Bind ONLY the canonical event: the feature mirrors every change to the legacy names for
  // external subscribers, so binding those here as well fired the refresh twice per change.
  refreshEvents: [
    { name: "core.SupportTicketChanged" },
  ],
  actions: [
    {
      key: 'delete',
      icon: 'delete',
      title: 'Delete',
      confirmation: {
        key: 'confirm',
        acceptTitle: 'DELETE ${rowData.reference}',
        cancelTitle: 'CANCEL',
        content: '${reactory.i18n.t("forms:confirm.delete.supportticket")} ${rowData.reference}',
        title: 'Delete ${rowData.reference}?',
      },
      event: {
        name: 'deleteTicket',
        via: 'component',
        component: 'core.SupportTicketWorkflow@1.0.0',
        paramsMap: {
          'rowData': 'tickets[0]'
        }
      }
    },
    {
      key: 'deleteSelected',
      icon: 'delete',
      title: 'Delete ${selected.length} tickets',
      isFreeAction: true,
      confirmation: {
        key: 'confirm',
        acceptTitle: 'DELETE ${selected.length} TICKETS',
        cancelTitle: 'CANCEL',
        content: 'forms:confirm.deleteticketsaction.dialog.content',
        title: 'forms:confirm.deleteticketsaction.dialog.title',
      },
      event: {
        name: 'deleteTicket',
        via: 'component',
        component: 'core.SupportTicketWorkflow@1.0.0',
        paramsMap: {
          'selected': 'tickets'
        }
      }
    }
  ],
  componentMap: {
    DetailsPanel: "core.SupportTicketDetailPanel@1.0.0",
    Toolbar: "core.SupportTicketsToolbar@1.0.0"
  },
  detailPanelProps: {
    useCase: 'grid'
  },
  detailPanelPropsMap: {
    'props.rowData': 'ticket',    
  },
  resultMap: {
    'paging.page': 'paging.page',
    'paging.total': 'paging.total',
    'paging.pageSize': 'paing.pageSize',
    'tickets': 'data'
  },
  variables: {
    'query.search': 'filter.searchString',
    'query.page': 'paging.page',
    'query.pageSize': 'paging.pageSize',
    'query.status': 'filter.status',
    // Defaults for the user-facing "My Open Tickets" route. The grid's
    // uiOptions.variables takes precedence over the query-definition map, so
    // the same defaults have to be present here. `formContext.props` carries
    // the route's componentProps; `props` is the query definition's own
    // declarative default. Either source makes the first request non-closed.
    'props.defaultFilter.statusNot': 'filter.statusNot',
    'props.defaultFilter.excludeClosed': 'filter.excludeClosed',
    'formContext.props.defaultFilter.statusNot': 'filter.statusNot',
    'formContext.props.defaultFilter.excludeClosed': 'filter.excludeClosed',
    'query.priority': 'filter.priority',
    'query.requestType': 'filter.requestType',
    'query.assignedTo': 'filter.assignedTo',
    'query.tags': 'filter.tags',
    'query.showOverdueOnly': 'filter.showOverdueOnly',
    'query.unassignedOnly': 'filter.unassignedOnly',
    'query.startDate': 'filter.startDate',
    'query.endDate': 'filter.endDate',
    'query.dateFields': 'filter.dateFields',
    'query.reference': 'filter.reference',
  }
}

export const GridUISchema: Reactory.Schema.IFormUISchema = {
  ...BaseUISchema,
  tickets: {
    'ui:title': null,
    'ui:widget': 'MaterialTableWidget',
    'ui:options': MaterialTableUIOptions
  }
};
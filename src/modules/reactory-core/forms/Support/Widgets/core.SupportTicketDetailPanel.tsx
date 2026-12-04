import Reactory from '@reactorynet/reactory-core';
interface DetailPanelDependencies {
  React: Reactory.React,
  Material: Reactory.Client.Web.IMaterialModule,
  StatusBadge: any,
  UserAvatar: any,
  RelativeTime: any,
  CountBadge: any,
  SupportTicketOverview: any,
  SupportTicketComments: any,
  SupportTicketAttachments: any,
  SupportTicketActivity: any,
  SupportTicketRelated: any,
}

interface DetailPanelProps {
  reactory: Reactory.Client.IReactoryApi,
  ticket?: Reactory.Models.IReactorySupportTicket,
  formData?: Reactory.Models.IReactorySupportTicket,
  useCase?: string,
  rowData?: any,
}

/**
 * SupportTicketDetailPanel Component
 * 
 * Enhanced detail panel with tabbed interface for comprehensive ticket information display.
 * 
 * Features:
 * - Header with ticket reference, status, priority
 * - Tabbed interface (Overview, Comments, Attachments, Activity, Related)
 * - Action buttons for quick operations
 * - Integration with new generic widgets
 * 
 * @example
 * // In MaterialTable detailPanel configuration
 * {
 *   componentMap: {
 *     DetailsPanel: "core.SupportTicketDetailPanel@1.0.0"
 *   }
 * }
 */
/**
 * Remembers the selected tab per ticket for the session.
 *
 * A data refresh (e.g. the grid re-querying after a change event) remounts the expanded
 * detail panel, which would otherwise reset the user back to the first tab mid-task - for
 * example right after they post a comment. Keying the state by ticket id means a remount
 * restores the tab the user was actually looking at.
 */
const lastActiveTabByTicket: { [ticketId: string]: number } = {};

// FQN widgets can be mounted directly by SchemaField without applying the
// object field's ui:props-map. Accept its formData as well as the grid's ticket.
// Keep loading outside the stateful panel so data arrival/removal cannot change
// hook order, and key the child so navigation does not retain another ticket's state.
const SupportTicketDetailPanel = (props: DetailPanelProps) => {
  const React = props.reactory.getComponent<Reactory.React>('react.React');
  const ticket = props.ticket ?? props.formData;
  if (!ticket?.id) {
    return <div>No ticket data available</div>;
  }
  return <LoadedSupportTicketDetailPanel {...props} ticket={ticket} key={ticket.id} />;
};

const LoadedSupportTicketDetailPanel = (
  props: DetailPanelProps & { ticket: Reactory.Models.IReactorySupportTicket }
) => {
  const { reactory, ticket: initialTicket } = props;

  const {
    React,
    Material,
    StatusBadge,
    SupportTicketOverview,
    SupportTicketComments,
    SupportTicketAttachments,
    SupportTicketActivity,
    SupportTicketRelated,
  } = reactory.getComponents<DetailPanelDependencies>([
    'react.React',
    'material-ui.Material',
    'core.StatusBadge',
    'core.UserAvatar',
    'core.RelativeTime',
    'core.CountBadge',
    'core.SupportTicketOverview',
    'core.SupportTicketComments',
    'core.SupportTicketAttachments',
    'core.SupportTicketActivity',
    'core.SupportTicketRelated',
  ]);

  const [ticket, setTicket] = React.useState(initialTicket);

  React.useEffect(() => {
    setTicket(initialTicket);
  }, [initialTicket]);

  const { MaterialCore } = Material;
  const {
    Box,
    Tabs,
    Tab,
    Typography,
    Icon,
    Badge,
  } = MaterialCore;

  const [activeTab, setActiveTab] = React.useState<number>(
    () => lastActiveTabByTicket[ticket.id] ?? 0
  );

  // Live comment count for the Comments tab badge. Seeded from the ticket and kept
  // in sync by the comments widget, which owns the fetched comment list -- adding a
  // comment did not refetch the ticket and so the badge previously went stale.
  const [commentCount, setCommentCount] = React.useState<number>(ticket.comments?.length || 0);

  // Live related tickets count for the Related tab badge.
  const [relatedCount, setRelatedCount] = React.useState<number>(0);

  // Refresh token: bumped whenever the Support feature publishes a change for this ticket.
  // Included in the active tab's key so a tab that owns its own data fetching (Comments,
  // Related, Attachments, Activity) re-mounts and re-fetches instead of showing stale data.
  const [refreshToken, setRefreshToken] = React.useState<number>(0);

  React.useEffect(() => {
    const handleTicketChanged = (event: any) => {
      // Ignore changes for other tickets; accept events with no ticketId (broadcasts).
      if (event && event.ticketId && event.ticketId !== ticket.id) return;
      if (event && event.ticket) {
        setTicket((prev: any) => ({ ...prev, ...event.ticket }));
      }
      setRefreshToken((token) => token + 1);
    };

    reactory.on('core.SupportTicketChanged', handleTicketChanged);
    return () => {
      reactory.off('core.SupportTicketChanged', handleTicketChanged);
    };
  }, [ticket.id, reactory]);

  React.useEffect(() => {
    setCommentCount(ticket.comments?.length || 0);
  }, [ticket.id]);

  React.useEffect(() => {
    if (!ticket?.id) return;
    reactory.graphqlQuery<{ getCommentsByContext: { paging: { total: number } } }, any>(`
      query GetRelatedTicketCount($context: String!, $contextId: String!) {
        getCommentsByContext(context: $context, contextId: $contextId, paging: { page: 1, pageSize: 1 }) {
          paging {
            total
          }
        }
      }
    `, {
      context: 'ReactorySupportTicketRelated',
      contextId: ticket.id,
    }).then((res: any) => {
      if (res?.data?.getCommentsByContext?.paging?.total !== undefined) {
        setRelatedCount(res.data.getCommentsByContext.paging.total);
      }
    }).catch(() => {});
  }, [ticket?.id, reactory, refreshToken]);

  const handleTabChange = (event: any, newValue: number) => {
    lastActiveTabByTicket[ticket.id] = newValue;
    setActiveTab(newValue);
  };

  // Tab configuration
  const tabs = [
    {
      id: 'overview',
      label: 'Overview',
      icon: 'info',
      component: SupportTicketOverview,
      badge: 0,
    },
    {
      id: 'comments',
      label: 'Comments',
      icon: 'comment',
      badge: commentCount,
      component: SupportTicketComments,
    },
    {
      id: 'attachments',
      label: 'Attachments',
      icon: 'attach_file',
      badge: ticket.documents?.length || 0,
      component: SupportTicketAttachments,
    },
    {
      id: 'activity',
      label: 'Activity',
      icon: 'timeline',
      badge: 0,
      component: SupportTicketActivity,
    },
    {
      id: 'related',
      label: 'Related',
      icon: 'link',
      badge: relatedCount,
      component: SupportTicketRelated,
    },
  ];

  const ActiveTabComponent = tabs[activeTab]?.component;

  return (
    <Box sx={{ width: '100%', bgcolor: 'background.paper' }}>
      {/* Header Section */}
      <Box 
        sx={{ 
          p: 2, 
          display: 'flex', 
          alignItems: 'center', 
          justifyContent: 'space-between',
          borderBottom: 1,
          borderColor: 'divider',        
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          {/* Reference */}
          <Typography 
            variant="h6" 
            sx={{ 
              fontFamily: 'monospace',
              fontWeight: 600,
              color: 'primary.main'
            }}
          >
            #{ticket.reference}
          </Typography>

          {/* Status Badge */}
          {StatusBadge && (
            <StatusBadge
              value={ticket.status}
              uiSchema={{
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
                  }
                }
              }}
            />
          )}

          {/* Priority Badge */}
          {StatusBadge && ticket.priority && (
            <StatusBadge
              value={ticket.priority}
              uiSchema={{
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
                  }
                }
              }}
            />
          )}
        </Box>
      </Box>

      {/* Tabs Section */}
      <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
        <Tabs 
          value={activeTab} 
          onChange={handleTabChange}
          variant="scrollable"
          scrollButtons="auto"
        >
          {tabs.map((tab, index) => (
            <Tab
              key={tab.id}
              icon={
                tab.badge && tab.badge > 0 ? (
                  <Badge badgeContent={tab.badge} color="primary">
                    <Icon>{tab.icon}</Icon>
                  </Badge>
                ) : (
                  <Icon>{tab.icon}</Icon>
                )
              }
              label={tab.label}
              iconPosition="start"
              sx={{ 
                minHeight: 56,
                textTransform: 'none',
                fontSize: '0.875rem'
              }}
            />
          ))}
        </Tabs>
      </Box>

      {/* Tab Content */}
      <Box sx={{ p: 0 }}>
        {ActiveTabComponent && (
          <ActiveTabComponent 
            key={`${ticket.id}:${refreshToken}`}
            ticket={ticket} 
            reactory={reactory}
            onCommentCountChange={setCommentCount}
            onRelatedCountChange={setRelatedCount}
          />
        )}
      </Box>
    </Box>
  );
};

const Definition: any = {
  name: 'SupportTicketDetailPanel',
  nameSpace: 'core',
  version: '1.0.0',
  component: SupportTicketDetailPanel,
  roles: ['USER']
}

//@ts-ignore
if (window?.reactory?.api) {
  //@ts-ignore
  window.reactory.api.registerComponent(
    Definition.nameSpace,
    Definition.name,
    Definition.version,
    SupportTicketDetailPanel,
    ['Support Ticket'],
    Definition.roles,
    true,
    [],
    'widget'
  );
  //@ts-ignore
  window.reactory.api.amq.raiseReactoryPluginEvent('loaded', { 
    componentFqn: `${Definition.nameSpace}.${Definition.name}@${Definition.version}`, 
    component: SupportTicketDetailPanel 
  });
}

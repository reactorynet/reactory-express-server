import Reactory from '@reactorynet/reactory-core';
import { canonicalSupportTicketStatus } from '../../shared/ticketStatus';

interface QuickFilterDefinition {
  id: string;
  label: string;
  icon?: string;
  color?: 'primary' | 'secondary' | 'success' | 'error' | 'warning' | 'info' | 'default';
  filter: {
    field: string;
    value: any;
    operator: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'not-in' | 'is-null' | 'is-not-null' | 'contains';
    additionalFilters?: Array<{
      field: string;
      value: any;
      operator: string;
    }>;
  };
  badge?: string | number;
}

interface AdvancedFilterField {
  id: string;
  label: string;
  field: string;
  type: 'select' | 'multi-select' | 'date-range' | 'text' | 'number' | 'boolean';
  options?: Array<{ label: string; value: any }>;
  placeholder?: string;
}

interface SupportTicketsToolbarDependencies {
  React: Reactory.React;
  ReactRouterDom: any;
  Material: Reactory.Client.Web.IMaterialModule;
  QuickFilters: any;
  AdvancedFilterPanel: any;
  BulkStatusChangeAction: any;
  BulkAssignAction: any;
  BulkTagAction: any;
  BulkDeleteAction: any;
  ExportAction: any;
}

interface SupportTicketsToolbarProps {
  reactory: Reactory.Client.IReactoryApi;
  data: {
    data?: Partial<Reactory.Models.IReactorySupportTicket>[];
    paging: {
      hasNext: boolean;
      hasPrevious: boolean;
      page: number;
      pageSize: number;
      total: number;
      totalPages: number;
    };
    selected?: Partial<Reactory.Models.IReactorySupportTicket>[] | null;    
  };
  queryVariables?: {
    filter?: {
      searchString?: string;
      [key: string]: any;
    };
    paging?: {
      page: number;
      pageSize: number;
    };
  };
  onDataChange?: (filteredData: any[]) => void;
  onPagingChange?: (paging: {
    page: number;
    pageSize: number;
  }) => void;
  onSelectedChange?: (selected: Partial<Reactory.Models.IReactorySupportTicket>[] | null) => void;
  onQueryChange?: (queryName: string, variables: any) => void;
  searchText?: string;
  onSearchChange?: (text: string) => void;
  onFilterChange?: (filters: any[]) => void;
  onSortChange?: (sort: {
    field: string;
    direction: 'asc' | 'desc';
  }) => void;
  onGroupChange?: (group: {
    field: string;
    direction: 'asc' | 'desc';
  }) => void;
}

/**
 * "Open" in the quick-filter chip is the product's explicit active-work set.
 * The route's *default* is broader: every non-closed status (see
 * `shared/ticketStatus`), which is why the default list can contain pending,
 * on-hold, blocked and resolved tickets that this chip does not count.
 *
 * Both spellings of `in_progress` are emitted because persistence has used
 * kebab-case and snake_case; the service expands either form via
 * `enumVariants`. The badge counts the same canonical set the chip filters so
 * the number always matches the rows a click returns.
 */
const OPEN_STATUS_VALUES = ['new', 'open', 'in-progress', 'in_progress'];
const OPEN_STATUS_CANONICAL = new Set(OPEN_STATUS_VALUES.map(canonicalSupportTicketStatus));

/**
 * Custom toolbar for Support Tickets with Quick Filters, Search, Advanced Filters, and Bulk Actions
 */
const SupportTicketsToolbar = (props: SupportTicketsToolbarProps) => {
  const {
    reactory,
    data,
    onDataChange,
    searchText = '',
    onSearchChange,
    onQueryChange,
    queryVariables,
  } = props;

  // Get dependencies from registry
  const {
    React,
    ReactRouterDom,
    Material,
    QuickFilters,
    AdvancedFilterPanel,
    BulkStatusChangeAction,
    BulkAssignAction,
    BulkTagAction,
    BulkDeleteAction,
    ExportAction,
  } = reactory.getComponents<SupportTicketsToolbarDependencies>([
    'react.React',
    'react-router.ReactRouterDom',
    'material-ui.Material',
    'core.QuickFilters',
    'core.AdvancedFilterPanel',
    'core.BulkStatusChangeAction',
    'core.BulkAssignAction',
    'core.BulkTagAction',
    'core.BulkDeleteAction',
    'core.ExportAction',
  ]);

  // ✅ All React hooks must be called unconditionally before any conditional returns
  const location = ReactRouterDom.useLocation();
  const navigate = ReactRouterDom.useNavigate();

  const [advancedPanelOpen, setAdvancedPanelOpen] = React.useState(false);
  const [activeBulkAction, setActiveBulkAction] = React.useState<'status' | 'assign' | 'tag' | 'delete' | 'export' | null>(null);

  // searchInput for typing; committed value drives query + URL
  const [searchInput, setSearchInput] = React.useState(() => {
    const params = new URLSearchParams(location.search);
    return params.get('search') || queryVariables?.filter?.searchString || searchText || '';
  });

  // The toolbar owns the quick-filter selection so it survives re-renders of the
  // QuickFilters child (which happens whenever the grid data changes and `counts` is
  // recomputed). Previously the selection lived only inside the child hook, so a re-render
  // lost it and every click re-applied the same filter instead of toggling it off.
  const [activeQuickFilters, setActiveQuickFilters] = React.useState<string[]>([]);

  const currentUser = reactory.getUser();
  const userId = currentUser?.loggedIn?.user?.id;

  // Count tickets for badges
  const counts = React.useMemo(() => {
    return {
      myTickets: data?.data?.filter((t: Partial<Reactory.Models.IReactorySupportTicket>) => t.assignedTo?.id === userId).length || 0,
      unassigned: data?.data?.filter((t: Partial<Reactory.Models.IReactorySupportTicket>) => !t.assignedTo).length || 0,
      open: data?.data?.filter(t => OPEN_STATUS_CANONICAL.has(canonicalSupportTicketStatus(t.status))).length || 0,
      urgent: data?.data?.filter((t: Partial<Reactory.Models.IReactorySupportTicket>) => ['critical', 'high'].includes(t.priority || '')).length || 0,
      overdue: data?.data?.filter((t: Partial<Reactory.Models.IReactorySupportTicket>) => t.isOverdue).length || 0,
      resolvedToday: data?.data?.filter((t: Partial<Reactory.Models.IReactorySupportTicket>) => {
        if (t.status !== 'resolved') return false;
        const today = new Date().setHours(0, 0, 0, 0);
        const updated = t.updatedDate ? new Date(t.updatedDate).setHours(0, 0, 0, 0) : 0;
        return updated === today;
      }).length || 0,
    };
  }, [data, userId]);

  // Quick Filter Definitions
  const quickFilters: QuickFilterDefinition[] = React.useMemo(() => [
    {
      id: 'my-tickets',
      label: 'My Tickets',
      icon: 'person',
      color: 'primary',
      filter: {
        field: 'assignedTo.id',
        value: userId,
        operator: 'eq',
      },
      badge: counts.myTickets,
    },
    {
      id: 'unassigned',
      label: 'Unassigned',
      icon: 'person_add_disabled',
      color: 'default',
      filter: {
        field: 'assignedTo',
        value: null,
        operator: 'is-null',
      },
      badge: counts.unassigned,
    },
    {
      id: 'open',
      label: 'Open',
      icon: 'folder_open',
      color: 'info',
      filter: {
        field: 'status',
        value: OPEN_STATUS_VALUES,
        operator: 'in',
      },
      badge: counts.open,
    },
    {
      id: 'urgent',
      label: 'Urgent',
      icon: 'priority_high',
      color: 'error',
      filter: {
        field: 'priority',
        value: ['critical', 'high'],
        operator: 'in',
      },
      badge: counts.urgent,
    },
    {
      id: 'overdue',
      label: 'Overdue',
      icon: 'schedule',
      color: 'warning',
      filter: {
        field: 'isOverdue',
        value: true,
        operator: 'eq',
      },
      badge: counts.overdue,
    },
    {
      id: 'resolved-today',
      label: 'Resolved Today',
      icon: 'check_circle',
      color: 'success',
      filter: {
        field: 'status',
        value: 'resolved',
        operator: 'eq',
        additionalFilters: [
          {
            field: 'updatedDate',
            value: new Date().setHours(0, 0, 0, 0),
            operator: 'gte',
          },
        ],
      },
      badge: counts.resolvedToday,
    },
  ], [counts, userId]);

  // Advanced Filter Field Definitions
  const advancedFilterFields: AdvancedFilterField[] = React.useMemo(() => [
    {
      id: 'status',
      label: 'Status',
      field: 'status',
      type: 'multi-select',
      options: [
        { label: 'New', value: 'new' },
        { label: 'Open', value: 'open' },
        { label: 'In Progress', value: 'in-progress' },
        { label: 'Resolved', value: 'resolved' },
        { label: 'Closed', value: 'closed' },
        { label: 'On Hold', value: 'on-hold' },
        { label: 'Pending', value: 'pending' },
        { label: 'Blocked', value: 'blocked' },
      ],
    },
    {
      id: 'priority',
      label: 'Priority',
      field: 'priority',
      type: 'multi-select',
      options: [
        { label: 'Critical', value: 'critical' },
        { label: 'High', value: 'high' },
        { label: 'Medium', value: 'medium' },
        { label: 'Low', value: 'low' },
      ],
    },
    {
      id: 'requestType',
      label: 'Request Type',
      field: 'requestType',
      type: 'multi-select',
      options: [
        { label: 'Bug', value: 'bug' },
        { label: 'Feature Request', value: 'feature' },
        { label: 'Question', value: 'question' },
        { label: 'Support', value: 'support' },
        { label: 'Other', value: 'other' },
      ],
    },
    {
      id: 'search',
      label: 'Search in Title',
      field: 'request',
      type: 'text',
      placeholder: 'Type to search in ticket title...',
    },
    {
      id: 'reference',
      label: 'Reference Number',
      field: 'reference',
      type: 'text',
      placeholder: 'e.g., TKT-1234',
    },
    {
      id: 'overdue',
      label: 'Show Overdue Only',
      field: 'isOverdue',
      type: 'boolean',
    },
  ], []);

  // URL <-> search + filters helpers (search + filters/tags sync to query string)
  const parseUrlToSearchAndFilters = React.useCallback(() => {
    const params = new URLSearchParams(location.search);
    const searchTerm = params.get('search') || '';
    let filterObj: any = {};
    const filtersParam = params.get('filters');
    if (filtersParam) {
      try { filterObj = JSON.parse(decodeURIComponent(filtersParam)); } catch (e) { /* ignore */ }
    }
    // Support flat params for common ticket filters
    ['status', 'priority', 'requestType', 'showOverdueOnly', 'unassignedOnly', 'assignedTo', 'reference'].forEach((k) => {
      if (params.has(k)) {
        const v = params.get(k);
        if (v === 'true') filterObj[k] = true;
        else if (v === 'false') filterObj[k] = false;
        else if (v && v.includes(',')) filterObj[k] = v.split(',').map((s: string) => s.trim());
        else if (v) filterObj[k] = v;
      }
    });
    return { search: searchTerm, filter: filterObj };
  }, [location.search]);

  const syncUrlFromSearchAndFilters = React.useCallback((searchTerm: string, filterObj: any) => {
    const params = new URLSearchParams(location.search);
    if (searchTerm && searchTerm.trim()) {
      params.set('search', searchTerm.trim());
    } else {
      params.delete('search');
    }
    // `statusNot`/`excludeClosed` are route-default markers, not user selections.
    // Keep them out of the URL so the default view stays a clean /support/open
    // and the URL remains a faithful record of what the user explicitly chose.
    const {
      searchString: _ignore,
      statusNot: _statusNot,
      excludeClosed: _excludeClosed,
      ...restFilters
    } = filterObj || {};
    if (Object.keys(restFilters).length > 0) {
      params.set('filters', encodeURIComponent(JSON.stringify(restFilters)));
    } else {
      params.delete('filters');
    }
    const qs = params.toString();
    const newPath = `${location.pathname}${qs ? `?${qs}` : ''}${location.hash || ''}`;
    navigate(newPath, { replace: true });
  }, [location.pathname, location.search, location.hash, navigate]);

  // Sync from URL on location change (supports direct links + back/forward)
  React.useEffect(() => {
    const { search: urlSearch, filter: urlFilter } = parseUrlToSearchAndFilters();
    if (urlSearch !== searchInput) {
      setSearchInput(urlSearch);
    }
    if (onQueryChange) {
      const currentSearch = queryVariables?.filter?.searchString || '';
      const currentFilter = queryVariables?.filter || {};
      
      // Compare the *persisted* filter state. `searchString` is stored under the
      // separate `search` URL key, and `statusNot`/`excludeClosed` are route
      // defaults that are deliberately never written to the URL, so none of
      // them may participate in this comparison. Leaving the default marker in
      // `currentFilter` while it is absent from `urlFilter` made every render
      // look like a filter change and re-ran the query forever. Use the union of
      // keys so removing the last user filter (back from `?filters=...` to a
      // clean URL) is detected, not just added/changed values.
      let hasFilterDiff = false;
      const ignoredFilterKeys = new Set(['searchString', 'statusNot', 'excludeClosed']);
      const urlPersistedFilter: any = { ...(urlFilter || {}) };
      const currentPersistedFilter: any = { ...(currentFilter || {}) };
      ignoredFilterKeys.forEach((key) => {
        delete urlPersistedFilter[key];
        delete currentPersistedFilter[key];
      });
      const filterKeys = new Set([
        ...Object.keys(urlPersistedFilter),
        ...Object.keys(currentPersistedFilter),
      ]);
      for (const k of filterKeys) {
        if (JSON.stringify(urlPersistedFilter[k]) !== JSON.stringify(currentPersistedFilter[k])) {
          hasFilterDiff = true;
          break;
        }
      }

      const needsUpdate = urlSearch !== currentSearch || hasFilterDiff;
      if (needsUpdate) {
        // Rebuild from the URL, not from the previous query state. Spreading
        // `queryVariables.filter` here re-introduced filters the user had just
        // removed (e.g. going back from `?filters={status:closed}` to a clean
        // URL kept `status: ['closed']`), which also made this effect fire on
        // every render. The URL is the source of truth; the non-closed default
        // is re-applied only when the URL carries no explicit status.
        const nextFilter: any = {
          ...urlFilter,
          searchString: urlSearch,
        };
        if (!(Array.isArray(nextFilter.status) && nextFilter.status.length > 0)) {
          nextFilter.excludeClosed = true;
        }
        onQueryChange('supportTickets', {
          ...queryVariables,
          filter: nextFilter,
          paging: { ...queryVariables?.paging, page: 1 }
        });
      }
    }
  }, [location.search]);

  // Handle search input change (just update local state - typing does NOT trigger query)
  const handleSearchInputChange = React.useCallback((event: any) => {
    setSearchInput(event.target.value);
  }, []);

  // Execute search (only when button clicked or Enter pressed) + URL sync
  const handleSearch = React.useCallback(() => {
    if (onSearchChange) {
      onSearchChange(searchInput);
    }

    if (onQueryChange) {
      const nextFilter = {
        ...queryVariables?.filter,
        searchString: searchInput
      };
      onQueryChange('supportTickets', {
        ...queryVariables,
        filter: nextFilter,
        paging: {
          ...queryVariables?.paging,
          page: 1
        }
      });
      syncUrlFromSearchAndFilters(searchInput, nextFilter);
    }
  }, [searchInput, queryVariables, onQueryChange, onSearchChange, syncUrlFromSearchAndFilters]);

  // Clear search + URL sync
  const handleClearSearch = React.useCallback(() => {
    setSearchInput('');
    if (onSearchChange) {
      onSearchChange('');
    }
    if (onQueryChange) {
      const nextFilter = { ...queryVariables?.filter, searchString: '' };
      onQueryChange('supportTickets', {
        ...queryVariables,
        filter: nextFilter,
        paging: { ...queryVariables?.paging, page: 1 }
      });
      syncUrlFromSearchAndFilters('', nextFilter);
    }
  }, [queryVariables, onQueryChange, onSearchChange, syncUrlFromSearchAndFilters]);

  // Handle search on Enter key
  const handleKeyPress = React.useCallback((event: any) => {
    if (event.key === 'Enter') {
      handleSearch();
    }
  }, [handleSearch]);

  const handleQuickFilterChange = React.useCallback((activeFilters: string[]) => {
    if (!onQueryChange) return;

    // Build filter object based on active quick filters
    const filterUpdates: any = {
      ...queryVariables?.filter,
      searchString: searchInput // Preserve search
    };

    // Clear every quick-filter field before applying the new selection. This list must
    // stay in step with the keys the switch below sets, otherwise a previously applied
    // filter is silently retained (e.g. Unassigned followed by Open).
    delete filterUpdates['assignedTo.id'];
    delete filterUpdates.assignedTo;
    delete filterUpdates.unassignedOnly;
    delete filterUpdates.status;
    delete filterUpdates.priority;
    delete filterUpdates.showOverdueOnly;
    delete filterUpdates.isOverdue;
    delete filterUpdates.resolvedToday;
    delete filterUpdates.startDate;
    delete filterUpdates.endDate;
    delete filterUpdates.dateFields;

    // The route default is "every status except closed". A non-status quick
    // filter (My Tickets / Unassigned / Urgent / Overdue) must not re-include
    // closed rows, and clearing a chip must return to that same default rather
    // than to "all statuses". The query definition also carries this default,
    // but it is repeated here so the URL never needs to encode it.
    delete filterUpdates.statusNot;
    filterUpdates.excludeClosed = true;

    if (activeFilters.length === 0) {
      // No filters - reset to base state
      onQueryChange('supportTickets', {
        ...queryVariables,
        filter: filterUpdates,
        paging: {
          ...queryVariables?.paging,
          page: 1
        }
      });
      syncUrlFromSearchAndFilters(searchInput, filterUpdates);
      return;
    }

    // Apply first active quick filter (single select mode)
    const firstFilter = activeFilters[0];

    // Only send values the server filter actually understands
    // (ReactorySupportTicketFilter): assignedTo:[String], unassignedOnly, status:[String],
    // priority:[String], showOverdueOnly, startDate/endDate/dateFields.
    // Previously: "My Tickets" sent `assignedTo.id` (not a filter field), "Unassigned" sent
    // `assignedTo: null` (skipped by the server), "Overdue" sent `isOverdue` (never mapped)
    // and "Resolved Today" sent `status` as a string instead of an array - so four of the
    // six quick filters returned the fully unfiltered list.
    switch (firstFilter) {
      case 'my-tickets':
        filterUpdates.assignedTo = userId ? [userId] : [];
        filterUpdates.excludeClosed = true;
        break;
      case 'unassigned':
        filterUpdates.unassignedOnly = true;
        filterUpdates.excludeClosed = true;
        break;
      case 'open':
        filterUpdates.status = OPEN_STATUS_VALUES;
        break;
      case 'urgent':
        filterUpdates.priority = ['critical', 'high'];
        filterUpdates.excludeClosed = true;
        break;
      case 'overdue':
        filterUpdates.showOverdueOnly = true;
        filterUpdates.excludeClosed = true;
        break;
      case 'resolved-today':
        filterUpdates.status = ['resolved'];
        filterUpdates.startDate = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
        filterUpdates.dateFields = ['updatedDate'];
        break;
    }

    // Update query with new filters + URL sync
    onQueryChange('supportTickets', {
      ...queryVariables,
      filter: filterUpdates,
      paging: {
        ...queryVariables?.paging,
        page: 1
      }
    });
    syncUrlFromSearchAndFilters(searchInput, filterUpdates);
  }, [queryVariables, onQueryChange, searchInput, userId, syncUrlFromSearchAndFilters]);

  const handleAdvancedFilterChange = React.useCallback((filters: any[]) => {
    if (!onQueryChange) return;

    const filterUpdates: any = {
      ...queryVariables?.filter,
      searchString: searchInput // Preserve search
    };

    // Rebuild the panel-owned fields from the applied set. The default
    // non-closed predicate belongs to the query definition/resolver, so it must
    // never be persisted as a user-selected filter in the URL.
    delete filterUpdates.status;
    delete filterUpdates.statusNot;
    delete filterUpdates.excludeClosed;

    if (filters.length === 0) {
      // Clear advanced filters -> route default (non-closed).
      filterUpdates.excludeClosed = true;
      onQueryChange('supportTickets', {
        ...queryVariables,
        filter: filterUpdates,
        paging: {
          ...queryVariables?.paging,
          page: 1
        }
      });
      syncUrlFromSearchAndFilters(searchInput, filterUpdates);
      return;
    }

    // Convert advanced filters to query variables
    filters.forEach(filter => {
      switch (filter.field) {
        case 'status':
          // An explicit selection is authoritative; the service ignores
          // excludeClosed whenever `status` is present, so Closed is reachable.
          filterUpdates.status = Array.isArray(filter.value) ? filter.value : [filter.value];
          break;
        case 'priority':
          filterUpdates.priority = Array.isArray(filter.value) ? filter.value : [filter.value];
          break;
        case 'requestType':
          filterUpdates.requestType = Array.isArray(filter.value) ? filter.value : [filter.value];
          break;
        case 'request':
          filterUpdates.searchString = filter.value;
          break;
        case 'reference':
          filterUpdates.reference = filter.value;
          break;
        case 'isOverdue':
          filterUpdates.showOverdueOnly = filter.value;
          break;
      }
    });

    // Update query with new filters + URL sync
    onQueryChange('supportTickets', {
      ...queryVariables,
      filter: filterUpdates,
      paging: {
        ...queryVariables?.paging,
        page: 1
      }
    });
    syncUrlFromSearchAndFilters(searchInput, filterUpdates);
  }, [queryVariables, onQueryChange, searchInput, syncUrlFromSearchAndFilters]);

  // Bulk action handlers
  const handleBulkActionComplete = (actionType: string) => {
    setActiveBulkAction(null);
    // Refresh data (would typically refetch from server)
    if (onDataChange) {
      // For now, just close the dialog
      // In production, you'd refetch the data here
    }
  };

  const handleBulkActionCancel = () => {
    setActiveBulkAction(null);
  };

  const handleExport = () => {
    setActiveBulkAction('export');
  };

  // Guard: all hooks have been called above. Now safe to bail out if dependencies are missing.
  if (!QuickFilters || !AdvancedFilterPanel || !Material) {
    return (
      <div style={{ padding: '16px' }}>Loading filters...</div>
    );
  }

  const { MaterialCore, MaterialIcons } = Material;
  const { Box, Button, Icon, Toolbar, Badge, Divider, ButtonGroup, Tooltip, TextField, InputAdornment, IconButton } = MaterialCore;
  const { Search: SearchIcon, Clear: ClearIcon } = MaterialIcons || {};

  // Derived values (not state)
  const selectedTickets = data.selected || [];
  const hasSelection = selectedTickets.length > 0;

  return (
    <>
      <Toolbar
        sx={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'stretch',
          gap: 2,
          p: 2,          
        }}
      >
        {/* Search Bar and Actions Row */}
        <Box sx={{ display: 'flex', gap: 2, alignItems: 'center' }}>
          <TextField
            fullWidth
            size="small"
            placeholder="Search tickets by reference, title, or assignee..."
            value={searchInput}
            onChange={handleSearchInputChange}
            onKeyPress={handleKeyPress}
            slotProps={{
              input: {
                startAdornment: SearchIcon && (
                  <InputAdornment position="start">
                    <SearchIcon />
                  </InputAdornment>
                ),
                endAdornment: searchInput && ClearIcon && (
                  <InputAdornment position="end">
                    <IconButton size="small" onClick={handleClearSearch}>
                      <ClearIcon />
                    </IconButton>
                  </InputAdornment>
                )
              }
            }}
          />
          <Button
            variant="contained"
            onClick={handleSearch}
            startIcon={SearchIcon && <SearchIcon />}
            sx={{ minWidth: 120 }}
          >
            Search
          </Button>
          <Tooltip title="Advanced Filters">
            <Button
              variant="outlined"
              startIcon={<Icon>filter_list</Icon>}
              onClick={() => setAdvancedPanelOpen(true)}
              sx={{ minWidth: 'auto', whiteSpace: 'nowrap' }}
            >
              Filters
            </Button>
          </Tooltip>
          <Tooltip title="Export Data">
            <Button
              variant="outlined"
              startIcon={<Icon>file_download</Icon>}
              onClick={handleExport}
              sx={{ minWidth: 'auto', whiteSpace: 'nowrap' }}
            >
              Export
            </Button>
          </Tooltip>
          <Tooltip title="Add a new support ticket">
            <Button
              variant="contained"
              color="primary"
              startIcon={<Icon>add</Icon>}
              onClick={() => navigate('/support/request')}
              sx={{ minWidth: 'auto', whiteSpace: 'nowrap' }}
            >
              Add Ticket
            </Button>
          </Tooltip>
        </Box>
        {/* Quick Filters Row */}
        <QuickFilters
          filters={quickFilters}
          activeFilters={activeQuickFilters}
          onFilterChange={(filters: string[]) => {
            setActiveQuickFilters(filters || []);
            handleQuickFilterChange(filters || []);
          }}
          variant="buttons"
          multiSelect={false}
        />

        {/* Bulk Actions Row (shown when items are selected) */}
        {hasSelection && (
          <>
            <Divider />
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <Badge badgeContent={selectedTickets.length} color="primary" max={999}>
                <Icon>check_box</Icon>
              </Badge>
              <Box sx={{ fontSize: '0.875rem', color: 'text.secondary' }}>
                {selectedTickets.length} ticket{selectedTickets.length > 1 ? 's' : ''} selected
              </Box>
              <Divider orientation="vertical" flexItem sx={{ mx: 1 }} />
              <ButtonGroup variant="outlined" size="small">
                <Tooltip title="Change Status">
                  <Button
                    startIcon={<Icon>edit</Icon>}
                    onClick={() => setActiveBulkAction('status')}
                  >
                    Status
                  </Button>
                </Tooltip>
                <Tooltip title="Assign to User">
                  <Button
                    startIcon={<Icon>person_add</Icon>}
                    onClick={() => setActiveBulkAction('assign')}
                  >
                    Assign
                  </Button>
                </Tooltip>
                <Tooltip title="Manage Tags">
                  <Button
                    startIcon={<Icon>label</Icon>}
                    onClick={() => setActiveBulkAction('tag')}
                  >
                    Tags
                  </Button>
                </Tooltip>
                <Tooltip title="Delete Selected">
                  <Button
                    startIcon={<Icon>delete</Icon>}
                    onClick={() => setActiveBulkAction('delete')}
                    color="error"
                  >
                    Delete
                  </Button>
                </Tooltip>
              </ButtonGroup>
            </Box>
          </>
        )}
      </Toolbar>

      {/* Advanced Filter Panel */}
      <AdvancedFilterPanel
        open={advancedPanelOpen}
        onClose={() => setAdvancedPanelOpen(false)}
        fields={advancedFilterFields}
        onFilterChange={handleAdvancedFilterChange}
        showPresets
        storageKey="core.SupportTicketsManagement"
        initialFilters={(() => {
          const { searchString: _s, ...activeFields } = (queryVariables?.filter || {}) as any;
          return Object.entries(activeFields)
            .filter(([field, v]) => v !== undefined && v !== null
              && field !== 'statusNot' && field !== 'excludeClosed')
            .map(([field, value]) => ({ field, value, operator: 'eq' }));
        })()}
      />

      {/* Bulk Action Modals */}
      {activeBulkAction === 'status' && BulkStatusChangeAction && (
        <BulkStatusChangeAction
          reactory={reactory}
          selectedTickets={selectedTickets}
          onComplete={() => handleBulkActionComplete('status')}
          onCancel={handleBulkActionCancel}
        />
      )}

      {activeBulkAction === 'assign' && BulkAssignAction && (
        <BulkAssignAction
          reactory={reactory}
          selectedTickets={selectedTickets}
          onComplete={() => handleBulkActionComplete('assign')}
          onCancel={handleBulkActionCancel}
        />
      )}

      {activeBulkAction === 'tag' && BulkTagAction && (
        <BulkTagAction
          reactory={reactory}
          selectedTickets={selectedTickets}
          onComplete={() => handleBulkActionComplete('tag')}
          onCancel={handleBulkActionCancel}
        />
      )}

      {activeBulkAction === 'delete' && BulkDeleteAction && (
        <BulkDeleteAction
          reactory={reactory}
          selectedTickets={selectedTickets}
          onComplete={() => handleBulkActionComplete('delete')}
          onCancel={handleBulkActionCancel}
        />
      )}

      {activeBulkAction === 'export' && ExportAction && (
        <ExportAction
          reactory={reactory}
          tickets={data?.data || []}
          onComplete={() => handleBulkActionComplete('export')}
          onCancel={handleBulkActionCancel}
        />
      )}
    </>
  );
};

const Definition: any = {
  name: 'SupportTicketsToolbar',
  nameSpace: 'core',
  version: '1.0.0',
  component: SupportTicketsToolbar,
  roles: ['USER']
}

//@ts-ignore
if (window?.reactory?.api) {
  //@ts-ignore
  window.reactory.api.registerComponent(
    Definition.nameSpace,
    Definition.name,
    Definition.version,
    SupportTicketsToolbar,
    ['Support Tickets', 'Toolbar'],
    Definition.roles,
    true,
    [],
    'widget'
  );
  //@ts-ignore
  window.reactory.api.amq.raiseReactoryPluginEvent('loaded', { 
    componentFqn: `${Definition.nameSpace}.${Definition.name}@${Definition.version}`, 
    component: SupportTicketsToolbar 
  });
}

export default SupportTicketsToolbar;

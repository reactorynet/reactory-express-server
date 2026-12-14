import Reactory from '@reactorynet/reactory-core';
import { SUPPORT_TICKET_NON_CLOSED_FILTER } from '../shared/ticketStatus';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  mutation: {
    new: {
      name: 'ReactoryCreateSupportTicket',
      text: `mutation ReactoryCreateSupportTicket($request: String, description: String, requestType: String) {
        ReactoryCreateSupportTicket(request: $request, description: $description) {
          id
          request
          description
          status
          reference
        }
      }`,
      variables: {
        'formData.request': 'request',
        'formData.description': 'description'
      },
      resultMap: {
        'id': 'id',
        'request': 'request',
        'description': 'description',
        'status': 'status',
        'reference': 'reference'
      }
    },

    edit: {
      name: 'ReactoryUpdateSupportTicket',
      text: `mutation ReactoryUpdateSupportTicket($ticket_id: String, $request: String, $requestType: String, $description: String, $status: String, $priority: String) {
        ReactoryUpdateSupportTicket(
          ticket_id: $ticket_id
          updates: {
            request: $request
            requestType: $requestType
            description: $description
            status: $status
            priority: $priority
          }
        ) {
          id
          request
          description
          status
          reference
          comments {
            id
            text
            who {
              id
              firstName
              lastName
              email
              avatar              
            }
            when
            upvotes
            downvotes
            favorites            
          }
        }
      }`,
      variables: {
        'formData.id': 'ticket_id',
        'formData.request': 'request',
        'formData.requestType': 'requestType',
        'formData.description': 'description',
        'formData.status': 'status',
        'formData.priority': 'priority',
      },
      resultMap: {
        'id': 'id',
        'request': 'request',
        'description': 'description',
        'status': 'status',
        'reference': 'reference'
      }
    }
  },
  
  queries: {
    openTickets: {
      name: 'ReactorySupportTickets',
      // The caller's own tickets. ReactorySupportTickets is the support-staff
      // list of every ticket in the tenant; aliased so the result key is unchanged.
      text: `query ReactoryMySupportTickets($filter: ReactorySupportTicketFilter, $paging: PagingRequest) {
        ReactorySupportTickets: ReactoryMySupportTickets(filter: $filter, paging: $paging) {
          paging {
            page
            pageSize
            hasNext
            total
          }
          tickets {
            id
            request
            description
            reference
            status
            requestType
            priority
            createdDate
            updatedDate
            createdBy {
              id
              firstName
              lastName
              avatar
              email
            }
            assignedTo {
              id
              firstName
              lastName
              avatar
              email
            }
            comments {
              id
              text
              when
              who {
                id
                firstName
                lastName
                avatar
                email
              }
            }
            documents {
              id
              filename
              alias
              size
              link
              mimetype
            }
            tags
            slaDeadline
            isOverdue
          }
        }
      }`,
      variables: {
        'query.search': 'filter.searchString',
        'query.page': 'paging.page',
        'query.pageSize': 'paging.pageSize',
        'query.status': 'filter.status',
        // Default semantics for the user-facing list: exclude closed unless the
        // caller (grid toolbar / list widget) supplied an explicit status.
        // The service treats `status` as authoritative, so the explicit
        // selection always wins over these defaults.
        'props.defaultFilter.statusNot': 'filter.statusNot',
        'props.defaultFilter.excludeClosed': 'filter.excludeClosed',
        'formContext.props.defaultFilter.statusNot': 'filter.statusNot',
        'formContext.props.defaultFilter.excludeClosed': 'filter.excludeClosed',
        'query.priority': 'filter.priority',
        'query.requestType': 'filter.requestType',
        'query.assignedTo': 'filter.assignedTo',
        'query.tags': 'filter.tags',
        'query.showOverdueOnly': 'filter.showOverdueOnly',
        'query.reference': 'filter.reference',
      },
      resultType: 'object',
      props: {
        defaultFilter: SUPPORT_TICKET_NON_CLOSED_FILTER,
      },
      resultMap: {
        'paging': 'paging',
        'tickets': 'data'
      }
    },
    users: {
      name: 'ReactoryUsers',
      text: `query ReactoryUsers($filter: ReactoryUserFilterInput, $paging: PagingRequest) {
        ReactoryUsers(filter: $filter, paging: $paging) {
          ... on PagedUserResults {
            paging {
              page
              pageSize
              hasNext
              total
            }
            users {
              id
              firstName
              lastName
              email
              avatar
              roles
              createdAt
              updatedAt
            }
          }
          ... on ReactoryUserQueryFailed {
            message
            code
          }
        }
      }`,
      resultType: 'object',
      resultMap: {
        'paging': 'paging',
        'users': 'data'
      }
    }
  }
}

export default graphql;
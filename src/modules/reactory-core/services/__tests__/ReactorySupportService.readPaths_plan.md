# Paged support-list status defaults — REACTORY-1631523692/20261214/2904376996

## Problem

`ReactoryMySupportTickets` passed the caller's filter straight through, so an
empty status filter produced a query with no status predicate. `/support/open`
therefore listed every ticket the caller owned, including `closed` ones.

## Contract to pin down with tests

1. `pagedRequest({ excludeClosed: true })` and `{ statusNot: ['closed'] }` build
   `{ status: { $nin: ['closed'] } }`.
2. An explicit status selection, including `['closed']`, wins over the default.
3. The count query and the page query carry the same predicate, so
   `paging.total` is the non-closed count.
4. A staff/no-flag query has no status predicate, keeping `/support/admin` as the
   "every ticket" view.

## Test strategy

The model module is mocked exactly like the other support service suites; the
query mock records the predicates passed to `ReactorySupportTicketModel.find`,
which is the observable contract of the service. Cases cover the default,
the exclusion predicate, explicit override, count/page parity, and the
no-default staff case.

## Form/route regression coverage

- `SupportTicketForms.test.ts`: the user query uses the my-tickets resolver and
  the my-tickets resolver alone; the user query definition declares
  `excludeClosed: true` in its default props; the staff form has no default
  filter; the query text selects `ReactoryMySupportTickets`.
- Shared `ticketStatus` helper: non-closed means "not closed", including unknown
  future statuses.

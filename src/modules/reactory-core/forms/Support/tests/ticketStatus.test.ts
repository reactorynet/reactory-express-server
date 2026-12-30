import {
  SUPPORT_TICKET_NON_CLOSED_FILTER,
  isClosedSupportTicketStatus,
  isNonClosedSupportTicketStatus,
} from '../shared/ticketStatus';

/**
 * REACTORY-1631523692 — "open" means every status except `closed`.
 *
 * The route default must not be an allow-list: a status added later (or a
 * spelling variant such as `in_progress` / `in-progress`) stays visible until
 * it is explicitly closed.
 */
describe('support ticket status semantics', () => {
  it('exposes the non-closed default filter', () => {
    expect(SUPPORT_TICKET_NON_CLOSED_FILTER).toEqual({ excludeClosed: true });
  });

  it.each(['new', 'open', 'in-progress', 'in_progress', 'pending', 'on-hold', 'on_hold', 'blocked', 'resolved'])(
    'treats %s as open',
    (status) => {
      expect(isNonClosedSupportTicketStatus(status)).toBe(true);
      expect(isClosedSupportTicketStatus(status)).toBe(false);
    },
  );

  it.each(['closed', 'CLOSED', ' closed '])('treats %s as closed', (status) => {
    expect(isClosedSupportTicketStatus(status)).toBe(true);
    expect(isNonClosedSupportTicketStatus(status)).toBe(false);
  });

  it('does not hide an unknown future status', () => {
    expect(isNonClosedSupportTicketStatus('awaiting-customer')).toBe(true);
  });
});

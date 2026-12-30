/**
 * Canonical support-ticket status vocabulary shared by the support forms.
 *
 * Persistence stores snake_case (`in_progress`, `on_hold`) while older UI
 * definitions used kebab-case (`in-progress`, `on-hold`). The service's
 * `enumVariants` expands either form when it builds a query, so UI code should
 * compare through these helpers instead of matching a single spelling.
 *
 * Product semantics: "open" means *every status except `closed`*. New statuses
 * are therefore open by default without having to be added to an allow-list.
 */
export const SUPPORT_TICKET_CLOSED_STATUS = 'closed';

/**
 * Declarative default filter for the user-facing "My Open Tickets" surface.
 * It is expressed as "not closed" rather than an allow-list so future
 * non-closed statuses remain visible, and it is ignored whenever the caller
 * supplies an explicit status filter (including `closed`).
 */
export const SUPPORT_TICKET_NON_CLOSED_FILTER = Object.freeze({
  excludeClosed: true,
});

/** Canonical comparison form for a persisted status value. */
export const canonicalSupportTicketStatus = (status: unknown): string =>
  String(status ?? '')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');

/** True only for the status that closes a ticket. */
export const isClosedSupportTicketStatus = (status: unknown): boolean =>
  canonicalSupportTicketStatus(status) === SUPPORT_TICKET_CLOSED_STATUS;

/**
 * True for every non-closed status (including statuses added in future).
 * A missing status is not "closed", so it remains visible in an open view.
 */
export const isNonClosedSupportTicketStatus = (status: unknown): boolean =>
  !isClosedSupportTicketStatus(status);
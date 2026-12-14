import SupportResolver from '../SupportResolver';

/**
 * REACTORY-1631523692 — `/support/open` must default to non-closed tickets.
 *
 * `ReactoryMySupportTickets` is the only user-owned list path. The resolver
 * declares the default (`excludeClosed`) only when the caller has not supplied
 * a status predicate, and the service treats an explicit status as
 * authoritative. The staff `ReactorySupportTickets` resolver is intentionally
 * untouched and is covered by the service-level "no flag => no predicate" test.
 */

const pagedRequest = jest.fn(async () => ({ paging: { total: 0 }, tickets: [] }));

jest.mock('@reactory/server-modules/reactory-core/models/Comment', () => ({
  __esModule: true,
  default: { find: jest.fn() },
}));

jest.mock('@reactory/server-modules/reactory-core/models', () => ({
  __esModule: true,
  CoreFile: { find: jest.fn() },
}));

const context = (): any => ({
  user: { _id: '6a2eb10367e09292a1367fee' },
  getService: jest.fn(() => ({ pagedRequest })),
  hasRole: jest.fn(() => true),
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
});

describe('SupportResolver.myTickets — non-closed default', () => {
  let resolver: any;

  beforeEach(() => {
    jest.clearAllMocks();
    resolver = new SupportResolver();
  });

  it('adds the non-closed default when no status filter is supplied', async () => {
    const paging = { page: 1, pageSize: 10 };

    await resolver.myTickets(null, { filter: {}, paging }, context());

    expect(pagedRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        createdBy: '6a2eb10367e09292a1367fee',
        excludeClosed: true,
      }),
      paging,
    );
  });

  it('does not add the default when the caller explicitly filters status', async () => {
    const paging = { page: 1, pageSize: 10 };

    await resolver.myTickets(null, { filter: { status: ['closed'] }, paging }, context());

    const sent = (pagedRequest.mock.calls[0] as any[])[0];
    expect(sent.status).toEqual(['closed']);
    expect(sent.excludeClosed).toBeUndefined();
  });

  it('does not add the default when the caller supplies statusNot', async () => {
    const paging = { page: 1, pageSize: 10 };

    await resolver.myTickets(null, { filter: { statusNot: ['closed'] }, paging }, context());

    const sent = (pagedRequest.mock.calls[0] as any[])[0];
    expect(sent.statusNot).toEqual(['closed']);
    expect(sent.excludeClosed).toBeUndefined();
  });

  it('preserves non-status filters while adding the default', async () => {
    const paging = { page: 1, pageSize: 10 };

    await resolver.myTickets(null, { filter: { priority: ['high'] }, paging }, context());

    expect(pagedRequest).toHaveBeenCalledWith(
      expect.objectContaining({ priority: ['high'], excludeClosed: true }),
      paging,
    );
  });
});
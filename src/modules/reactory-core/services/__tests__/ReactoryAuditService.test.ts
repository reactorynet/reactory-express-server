jest.mock('@reactory/server-core/logging', () => ({
  debug: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));

const mockRepo: any = {
  create: jest.fn(),
  save: jest.fn(),
  createQueryBuilder: jest.fn(() => ({
    delete: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected: 0 }),
  })),
  find: jest.fn(),
};

jest.mock('@reactory/server-modules/reactory-core/models', () => ({
  PostgresDataSource: {
    getRepository: jest.fn(() => mockRepo),
  },
  default: {},
}));

import ReactoryAuditService, { IAuditLogParams, IAuditQueryFilter, IComplianceReportParams } from '../ReactoryAuditService';
import { Repository } from 'typeorm';
import AuditModel from '@reactory/server-modules/reactory-core/models/Audit';

const mockContext = {
  log: jest.fn(),
  error: jest.fn(),
  user: { _id: 'u1' },
  req: { ip: '127.0.0.1', headers: { 'user-agent': 'test' } },
  partner: { _id: 'p1' },
  sessionId: 's1',
  colors: { green: (s: string) => s },
} as any;

describe('ReactoryAuditService', () => {
  let service: ReactoryAuditService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ReactoryAuditService({}, mockContext);
  });

  it('logs audit event with redaction and signature', async () => {
    const params: IAuditLogParams = { action: 'update', source: 'test', before: { password: 'secret' }, after: { token: 'abc' } };
    mockRepo.create.mockReturnValue({ id: '1' });
    mockRepo.save.mockResolvedValue({ id: '1' });
    const res = await service.logAuditEvent(params);
    expect(mockRepo.create).toHaveBeenCalled();
    expect(res.id).toBe('1');
  });

  it('queries with filters and pagination', async () => {
    const qb = { andWhere: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), take: jest.fn().mockReturnThis(), getManyAndCount: jest.fn().mockResolvedValue([[], 0]) };
    mockRepo.createQueryBuilder.mockReturnValue(qb);
    const filter: IAuditQueryFilter = { action: ['create'], startDate: new Date(), limit: 10 };
    const res = await service.queryAuditLogs(filter);
    expect(res.total).toBe(0);
    expect(qb.orderBy).toHaveBeenCalledWith('audit.createdAt', 'DESC');
  });

  describe('sorting', () => {
    const makeQueryBuilder = () => {
      const qb: any = {
        andWhere: jest.fn().mockReturnThis(),
        // Mirror TypeORM's SelectQueryBuilder.addOrderBy, which throws unless
        // the direction is exactly ASC or DESC.
        orderBy: jest.fn((column: string, direction: string) => {
          if (direction !== 'ASC' && direction !== 'DESC') {
            throw new Error(
              'SelectQueryBuilder.addOrderBy "order" can accept only "ASC" and "DESC" values.',
            );
          }
          return qb;
        }),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      };
      return qb;
    };

    it.each(['desc', 'DESC', 'Desc'])('normalises a %s sort direction for TypeORM', async (sortOrder) => {
      const qb = makeQueryBuilder();
      mockRepo.createQueryBuilder.mockReturnValue(qb);

      // The GraphQL input types sortOrder as String, so lowercase reaches the
      // service at runtime even though the interface says ASC | DESC.
      await service.queryAuditLogs({ sortBy: 'createdAt', sortOrder: sortOrder as any });

      expect(qb.orderBy).toHaveBeenCalledWith('audit.createdAt', 'DESC');
    });

    it('normalises a lowercase asc sort direction', async () => {
      const qb = makeQueryBuilder();
      mockRepo.createQueryBuilder.mockReturnValue(qb);

      await service.queryAuditLogs({ sortBy: 'action', sortOrder: 'asc' as any });

      expect(qb.orderBy).toHaveBeenCalledWith('audit.action', 'ASC');
    });

    it('falls back to createdAt for an unknown sortBy instead of interpolating it', async () => {
      const qb = makeQueryBuilder();
      mockRepo.createQueryBuilder.mockReturnValue(qb);

      await service.queryAuditLogs({ sortBy: 'createdAt; DROP TABLE reactory_audit' });

      expect(qb.orderBy).toHaveBeenCalledWith('audit.createdAt', 'DESC');
      expect(qb.orderBy).not.toHaveBeenCalledWith(
        'audit.createdAt; DROP TABLE reactory_audit',
        expect.anything(),
      );
    });

    it('does not throw for an invalid sortOrder and falls back to DESC', async () => {
      const qb = makeQueryBuilder();
      mockRepo.createQueryBuilder.mockReturnValue(qb);

      await expect(service.queryAuditLogs({ sortBy: 'action', sortOrder: 'sideways' as any })).resolves.toMatchObject({ total: 0 });
      expect(qb.orderBy).toHaveBeenCalledWith('audit.action', 'DESC');
    });
  });

  it('generates compliance report', async () => {
    jest.spyOn(service as any, 'queryAuditLogs').mockResolvedValue({ logs: [], total: 0 });
    const params: IComplianceReportParams = { startDate: new Date(), endDate: new Date() };
    const report = await service.generateComplianceReport(params);
    expect(report.statistics).toBeDefined();
  });

  it('purges old logs across tenants when the context has no tenant (retention job)', async () => {
    mockRepo.delete = jest.fn().mockResolvedValue({ affected: 5 });
    const res = await service.purgeOldAuditLogs(30);
    expect(res).toBe(5);
    expect(mockRepo.delete).toHaveBeenCalledWith({ createdAt: expect.anything() });
  });

  it('stamps the request tenant on audit rows, and none for system events', async () => {
    mockRepo.create.mockImplementation((v: any) => v);
    mockRepo.save.mockImplementation(async (v: any) => v);
    const tenantService = new ReactoryAuditService({}, { ...mockContext, partner: { _id: 'p1', key: 'tenant-a' } });
    const tenantRow: any = await tenantService.logAuditEvent({ action: 'x', source: 's' } as any);
    expect(tenantRow.clientKey).toBe('tenant-a');
    const systemRow: any = await service.logAuditEvent({ action: 'x', source: 's' } as any);
    expect(systemRow.clientKey).toBeNull();
  });

  it('lets a system event name the client it belongs to, but never overrides a request\'s own (WP-62)', async () => {
    mockRepo.create.mockImplementation((v: any) => v);
    mockRepo.save.mockImplementation(async (v: any) => v);
    const systemRow: any = await service.logAuditEvent({ action: 'x', source: 's', clientKey: 'tenant-b' } as any);
    expect(systemRow.clientKey).toBe('tenant-b');
    const tenantService = new ReactoryAuditService({}, { ...mockContext, partner: { _id: 'p1', key: 'tenant-a' } });
    const tenantRow: any = await tenantService.logAuditEvent({ action: 'x', source: 's', clientKey: 'tenant-b' } as any);
    expect(tenantRow.clientKey).toBe('tenant-a');
  });

  it('scopes purge and reads to the request tenant when there is one', async () => {
    const tenantRepo = { delete: jest.fn().mockResolvedValue({ affected: 2 }), find: jest.fn().mockResolvedValue([]) };
    const tenancy = require('@reactory/server-core/database/tenant/TenantRepository');
    const spy = jest.spyOn(tenancy, 'getTenantRepository').mockReturnValue(tenantRepo);
    const tenantService = new ReactoryAuditService({}, { ...mockContext, partner: { _id: 'p1', key: 'tenant-a' } });
    await expect(tenantService.purgeOldAuditLogs(30)).resolves.toBe(2);
    await tenantService.getResourceAuditTrail('Thing', '1');
    expect(tenantRepo.delete).toHaveBeenCalled();
    expect(tenantRepo.find).toHaveBeenCalled();
    expect(mockRepo.delete).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

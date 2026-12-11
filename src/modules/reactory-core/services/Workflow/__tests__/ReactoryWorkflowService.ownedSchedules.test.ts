/**
 * WP-41: personal schedules through ReactoryWorkflowService, on the in-memory
 * schedule model. The same scenarios run against MongoDB in
 * `ReactoryWorkflowService.ownedSchedules.mongo.test.ts`.
 */
jest.mock('node-cron', () => require('../../../workflow/Scheduler/__tests__/support/fakes').fakeCron);

jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import { createInMemoryWorkflowScheduleModel, InMemoryWorkflowScheduleModel } from '../../../workflow/Scheduler/__tests__/support/inMemoryScheduleModels';
import { describeOwnedSchedules } from './support/ownedScheduleScenarios';

let model: InMemoryWorkflowScheduleModel = createInMemoryWorkflowScheduleModel();

describeOwnedSchedules('personal schedules (in-memory schedule model)', {
  model: () => model,
  reset: async () => {
    model = createInMemoryWorkflowScheduleModel();
  },
  all: async () => model.all(),
});

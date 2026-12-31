/**
 * WP-34: promotion of a user-owned workflow to the trusted tier through
 * ReactoryWorkflowService, on the in-memory definition model. The same
 * scenarios run against MongoDB in `ReactoryWorkflowService.userPromotion.mongo.test.ts`.
 */
jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import {
  createInMemoryWorkflowDefinitionModel,
  InMemoryWorkflowDefinitionModel,
} from '../../../workflow/definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import { describeUserPromotion } from './support/userPromotionScenarios';

let model: InMemoryWorkflowDefinitionModel = createInMemoryWorkflowDefinitionModel();

describeUserPromotion('promotion to the trusted tier (in-memory definition model)', {
  model: () => model,
  reset: async () => {
    model = createInMemoryWorkflowDefinitionModel();
  },
  all: async () => model.all(),
});

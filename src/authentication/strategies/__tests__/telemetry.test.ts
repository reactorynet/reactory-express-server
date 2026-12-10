/**
 * Authentication metrics must not carry a per-user label: each distinct value is a new series in the metrics backend.
 */
const mockInstrument = () => ({ add: jest.fn(), record: jest.fn() });
const instruments: Record<string, ReturnType<typeof mockInstrument>> = {};

jest.mock(
  '@reactory/server-modules/reactory-telemetry/prometheus/meter',
  () => {
    const create = (name: string) => {
      instruments[name] = mockInstrument();
      return instruments[name];
    };
    return {
      __esModule: true,
      default: { createCounter: create, createHistogram: create, createUpDownCounter: create },
    };
  },
  { virtual: true }
);
jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import AuthTelemetry from '../telemetry';

const recordedAttributes = () =>
  Object.values(instruments).flatMap((instrument) =>
    [...instrument.add.mock.calls, ...instrument.record.mock.calls].map((call) => call[1])
  );

describe('AuthTelemetry labels', () => {
  beforeEach(() => {
    Object.values(instruments).forEach((instrument) => {
      instrument.add.mockClear();
      instrument.record.mockClear();
    });
  });

  it('records a sign-in without the user id', () => {
    AuthTelemetry.recordSuccess('okta', 'reactory', 0.2, '507f1f77bcf86cd799439011');

    expect(instruments.auth_success_total.add).toHaveBeenCalledWith(1, { provider: 'okta', client: 'reactory' });
    for (const attributes of recordedAttributes()) {
      expect(attributes).not.toHaveProperty('user_id');
    }
  });

  it('records a token without the user id', () => {
    AuthTelemetry.recordTokenGeneration('507f1f77bcf86cd799439011', 'local');

    expect(instruments.auth_jwt_tokens_generated_total.add).toHaveBeenCalledWith(1, { provider: 'local' });
  });
});

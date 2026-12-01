import type Reactory from '@reactorynet/reactory-core';

/**
 * Runtime values of the calendar enums declared in `Reactory.Models`.
 *
 * `@reactorynet/reactory-core` ships these enums in its type definitions only;
 * the package's runtime exports have no `Models`. Reading
 * `Models.ReactoryCalendarEntryStatus.CANCELLED` after
 * `import { Models } from '@reactorynet/reactory-core'` therefore gave
 * `undefined.CANCELLED` (a TypeError) under Node, and under Bun the import
 * itself fails at module link time ("Export named 'Models' not found"), so the
 * server cannot start. Same pattern as `CalendarVisibility` in visibility.ts:
 * use these constants for values and keep the Reactory types for annotations.
 */
export const CalendarEntryStatus = {
  DRAFT: 'draft',
  CONFIRMED: 'confirmed',
  CANCELLED: 'cancelled',
  COMPLETED: 'completed',
} as const as unknown as typeof Reactory.Models.ReactoryCalendarEntryStatus;

export const CalendarEntryPriority = {
  LOW: 'low',
  NORMAL: 'normal',
  HIGH: 'high',
  URGENT: 'urgent',
} as const as unknown as typeof Reactory.Models.ReactoryCalendarEntryPriority;

export const CalendarTriggerEventType = {
  CREATED: 'created',
  UPDATED: 'updated',
  DELETED: 'deleted',
  STARTING: 'starting',
  PARTICIPANT_RESPONSE: 'participant_response',
} as const as unknown as typeof Reactory.Models.ReactoryCalendarTriggerEventType;

export const CalendarWorkflowTriggerType = {
  ON_CREATE: 'on_create',
  ON_UPDATE: 'on_update',
  ON_DELETE: 'on_delete',
  TIME_BASED: 'time_based',
  PARTICIPANT_RESPONSE: 'participant_response',
} as const as unknown as typeof Reactory.Models.ReactoryCalendarWorkflowTriggerType;

export const CalendarServiceTriggerType = {
  ON_CREATE: 'on_create',
  ON_UPDATE: 'on_update',
  ON_DELETE: 'on_delete',
  TIME_BASED: 'time_based',
  PARTICIPANT_RESPONSE: 'participant_response',
} as const as unknown as typeof Reactory.Models.ReactoryCalendarServiceTriggerType;

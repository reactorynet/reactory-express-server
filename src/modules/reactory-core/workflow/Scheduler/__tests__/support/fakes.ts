/**
 * Test doubles for the scheduler scenarios: a cron that never ticks on its own,
 * an in-memory file store, a workflow runner, and a clock.
 *
 * Use the cron through jest.mock in the test file:
 *
 *   jest.mock('node-cron', () => require('./support/fakes').fakeCron);
 */
import type { IScheduleConfig } from '../../Scheduler';
import type { IFileScheduleStore, IStoredSchedule } from '../../ScheduleStore';
import { isDatabaseScheduleId } from '../../ScheduleStore';

export interface FakeCronTask {
  expression: string;
  timezone?: string;
  started: boolean;
  destroyed: boolean;
  start(): void;
  stop(): void;
  destroy(): void;
  /** Run the task's callback, as a cron tick would. */
  fire(): Promise<void>;
}

const tasks: FakeCronTask[] = [];

/** A cron replacement: tasks only run when a test fires them. */
export const fakeCron = {
  schedule: (expression: string, callback: () => Promise<void> | void, options?: { timezone?: string }): FakeCronTask => {
    const task: FakeCronTask = {
      expression,
      timezone: options?.timezone,
      started: false,
      destroyed: false,
      start() {
        task.started = true;
      },
      stop() {
        task.started = false;
      },
      destroy() {
        task.destroyed = true;
      },
      fire: async () => {
        await callback();
      },
    };
    tasks.push(task);
    return task;
  },
  // The real validator: the scenarios rely on bad expressions being refused.
  validate: (expression: string): boolean => jest.requireActual('node-cron').validate(expression),
};

/** Whether a task is scheduled and would fire. */
export const isLive = (task: FakeCronTask | null | undefined): boolean =>
  !!task && task.started && !task.destroyed;

/** An in-memory file store. `files` stands for the folder's content. */
export class FakeFileScheduleStore implements IFileScheduleStore {
  readonly source = 'file' as const;

  files = new Map<string, IScheduleConfig>();

  private onChange: (() => void) | null = null;

  owns(scheduleId: string): boolean {
    return !isDatabaseScheduleId(scheduleId);
  }

  async prepare(): Promise<void> {
    return undefined;
  }

  watch(onChange: () => void): () => void {
    this.onChange = onChange;
    return () => {
      this.onChange = null;
    };
  }

  /** As if a file in the folder changed. */
  touch(): void {
    if (this.onChange) this.onChange();
  }

  async loadAll(): Promise<IStoredSchedule[]> {
    return [...this.files.values()]
      .filter((config) => this.isValid(config) && !isDatabaseScheduleId(config.id))
      .map((config) => ({ source: 'file' as const, config: JSON.parse(JSON.stringify(config)) }));
  }

  save(config: IScheduleConfig): void {
    this.files.set(config.id, JSON.parse(JSON.stringify(config)));
  }

  delete(scheduleId: string): void {
    this.files.delete(scheduleId);
  }

  isValid(config: any): config is IScheduleConfig {
    return !!(config && config.id && config.name && config.workflow?.id && config.schedule?.cron);
  }

  async recordRunStarted(): Promise<null> {
    return null;
  }

  async recordRunFinished(): Promise<void> {
    return undefined;
  }
}

export interface RegisteredWorkflow {
  nameSpace: string;
  name: string;
  version: string;
}

const newest = (a: string, b: string): number => {
  const parse = (value: string) => value.split('.').map((part) => parseInt(part, 10) || 0);
  const [left, right] = [parse(a), parse(b)];
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

/** The two runner methods the scheduler uses. */
export const createFakeRunner = (registered: RegisteredWorkflow[] = []) => {
  let next = 0;
  const workflows: RegisteredWorkflow[] = [...registered];
  const getWorkflowByName = (nameSpace: string, name: string, version?: string): RegisteredWorkflow | undefined => {
    const matches = workflows.filter((workflow) => workflow.nameSpace === nameSpace && workflow.name === name);
    if (version) return matches.find((workflow) => workflow.version === version);
    let latest: RegisteredWorkflow | undefined;
    for (const candidate of matches) {
      if (!latest || newest(candidate.version, latest.version) > 0) latest = candidate;
    }
    return latest;
  };
  return {
    context: {},
    registered: workflows,
    startWorkflow: jest.fn(async (..._args: any[]): Promise<any> => {
      next += 1;
      return `instance-${next}`;
    }),
    getWorkflowByName: jest.fn(getWorkflowByName),
  };
};

/** A clock tests move by hand. */
export const createClock = (start = new Date('2026-12-01T08:00:30.000Z')) => {
  let current = start.getTime();
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
    set: (date: Date) => {
      current = date.getTime();
    },
  };
};

/**
 * Platform schedules, one YAML file each.
 *
 * This is the scheduler's original file handling, moved out of `Scheduler.ts`
 * without changing what it does: every `*-schedule.yaml` (or `.yml`) in the
 * folder is a schedule, the folder is watched, and the scheduler reloads every
 * file schedule when any YAML file in it changes. Counters stay in memory.
 *
 * The one addition: a file schedule may not use an id that starts with `db:`,
 * the prefix of database schedule ids.
 */
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import logger from '../../../../logging';
import type { IScheduleConfig } from './Scheduler';
import {
  IFileScheduleStore,
  IScheduleCounters,
  IStoredSchedule,
  isDatabaseScheduleId,
  DATABASE_SCHEDULE_ID_PREFIX,
} from './ScheduleStore';

export class FileScheduleStore implements IFileScheduleStore {
  readonly source = 'file' as const;

  constructor(readonly directory: string) {}

  owns(scheduleId: string): boolean {
    return !isDatabaseScheduleId(scheduleId);
  }

  async prepare(): Promise<void> {
    try {
      if (!fs.existsSync(this.directory)) {
        fs.mkdirSync(this.directory, { recursive: true });
        logger.debug(`Created schedule directory: ${this.directory}`);
      }
    } catch (error) {
      logger.error(`Failed to create schedule directory: ${this.directory}`, error);
      throw error;
    }
  }

  watch(onChange: () => void): () => void {
    let watcher: fs.FSWatcher | null = null;
    try {
      // add a watch on the schedule directory for new files or file changes
      watcher = fs.watch(this.directory, (eventType, filename) => {
        if (filename && (filename.endsWith('.yaml') || filename.endsWith('.yml'))) {
          logger.info(`Schedule file event: ${eventType} on ${filename}`);
          onChange();
        }
      });

      watcher.on('error', (error) => {
        logger.error('Schedule directory watcher error', error);
      });
    } catch (error) {
      logger.error('Failed to setup schedule directory watcher', error);
    }
    return () => {
      if (watcher) {
        watcher.close();
        watcher = null;
      }
    };
  }

  async loadAll(): Promise<IStoredSchedule[]> {
    const loaded: IStoredSchedule[] = [];
    const files = await this.getScheduleFiles();
    for (const file of files) {
      try {
        const config = await this.loadScheduleFromFile(file);
        if (config) {
          loaded.push({ source: 'file', config });
        }
      } catch (error) {
        logger.error(`Failed to load schedule from file: ${file}`, error);
        // Continue loading other files
      }
    }
    return loaded;
  }

  isValid(config: any): config is IScheduleConfig {
    return !!(
      config &&
      config.id &&
      config.name &&
      config.workflow &&
      config.workflow.id &&
      config.schedule &&
      config.schedule.cron
    );
  }

  save(config: IScheduleConfig): void {
    const fileName = this.getScheduleFileName(config.id);
    const filePath = path.join(this.directory, fileName);
    const yamlContent = yaml.dump(config, { indent: 2, lineWidth: 120, noRefs: true });
    fs.writeFileSync(filePath, yamlContent, 'utf8');
    logger.info(`Saved schedule config to file: ${filePath}`);
  }

  delete(scheduleId: string): void {
    const fileName = this.getScheduleFileName(scheduleId);
    const filePath = path.join(this.directory, fileName);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      logger.info(`Deleted schedule file: ${filePath}`);
    } else {
      logger.warn(`Schedule file not found for deletion: ${filePath}`);
    }
  }

  /** File schedules keep their counters in the scheduler's memory. */
  async recordRunStarted(): Promise<IScheduleCounters | null> {
    return null;
  }

  async recordRunFinished(): Promise<void> {
    return undefined;
  }

  /**
   * Get all schedule YAML files
   */
  private async getScheduleFiles(): Promise<string[]> {
    try {
      if (!fs.existsSync(this.directory)) {
        return [];
      }

      const files = fs.readdirSync(this.directory);
      return files
        .filter((file) => file.endsWith('-schedule.yaml') || file.endsWith('-schedule.yml'))
        .map((file) => path.join(this.directory, file));
    } catch (error) {
      logger.error('Failed to read schedule directory', error);
      return [];
    }
  }

  /**
   * Load a single schedule configuration from file
   */
  private async loadScheduleFromFile(filePath: string): Promise<IScheduleConfig | null> {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const config = yaml.load(content) as IScheduleConfig;

      // Validate the configuration
      if (!this.isValid(config)) {
        logger.warn(`Invalid schedule configuration in file: ${filePath}`);
        return null;
      }

      if (isDatabaseScheduleId(config.id)) {
        logger.warn(
          `Schedule file ${filePath} uses the id '${config.id}'; ids starting with '${DATABASE_SCHEDULE_ID_PREFIX}' ` +
            'are reserved for database schedules. The file is ignored.',
        );
        return null;
      }

      return config;
    } catch (error) {
      logger.error(`Failed to load schedule from file: ${filePath}`, error);
      return null;
    }
  }

  /**
   * Generate a sanitized filename for a schedule config
   */
  private getScheduleFileName(scheduleId: string): string {
    const sanitized = scheduleId.replace(/[^a-zA-Z0-9_.-]/g, '-').toLowerCase();
    return sanitized.endsWith('schedule') ? `${sanitized}.yaml` : `${sanitized}-schedule.yaml`;
  }
}

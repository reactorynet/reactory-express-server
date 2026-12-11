/**
 * WP-40: the file store on a real folder. It holds the scheduler's original
 * file handling; `Scheduler.test.ts` covers the same paths through the
 * scheduler with a mocked file system.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FileScheduleStore } from '../FileScheduleStore';
import type { IScheduleConfig } from '../Scheduler';

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const config = (id: string): IScheduleConfig => ({
  id,
  name: `Schedule ${id}`,
  workflow: { id: 'core.Cleanup@1.0.0', version: '1.0.0', nameSpace: 'core' },
  schedule: { cron: '0 * * * *', timezone: 'UTC', enabled: true },
  properties: { keep: 7 },
});

describe('FileScheduleStore', () => {
  let directory: string;
  let store: FileScheduleStore;

  beforeEach(() => {
    directory = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reactory-schedules-')), 'schedules');
    store = new FileScheduleStore(directory);
  });

  afterEach(() => {
    // `rmSync` is newer than this repository's Node typings.
    (fs as any).rmSync(path.dirname(directory), { recursive: true, force: true });
  });

  it('creates the folder, saves, loads and deletes schedule files', async () => {
    await store.prepare();
    expect(fs.existsSync(directory)).toBe(true);
    expect(await store.loadAll()).toEqual([]);

    store.save(config('Nightly Cleanup'));
    expect(fs.readdirSync(directory)).toEqual(['nightly-cleanup-schedule.yaml']);
    store.save(config('weekly-schedule'));
    expect(fs.readdirSync(directory).sort()).toEqual(['nightly-cleanup-schedule.yaml', 'weekly-schedule.yaml']);

    const loaded = await store.loadAll();
    expect(loaded.map((stored) => stored.source)).toEqual(['file', 'file']);
    expect(loaded.map((stored) => stored.config.id).sort()).toEqual(['Nightly Cleanup', 'weekly-schedule']);
    expect(loaded[0].config.properties).toEqual({ keep: 7 });

    store.delete('Nightly Cleanup');
    expect(fs.readdirSync(directory)).toEqual(['weekly-schedule.yaml']);
    store.delete('missing');
  });

  it('loads only *-schedule.yaml / .yml files with a valid configuration', async () => {
    await store.prepare();
    fs.writeFileSync(path.join(directory, 'notes.yaml'), 'id: notes\n');
    fs.writeFileSync(path.join(directory, 'broken-schedule.yaml'), 'id: broken\nname: Broken\n');
    fs.writeFileSync(path.join(directory, 'bad-yaml-schedule.yml'), 'id: [\n');
    fs.writeFileSync(
      path.join(directory, 'ok-schedule.yml'),
      'id: ok\nname: OK\nworkflow:\n  id: core.Cleanup@1.0.0\nschedule:\n  cron: "0 * * * *"\n',
    );
    expect((await store.loadAll()).map((stored) => stored.config.id)).toEqual(['ok']);
  });

  it('ignores a file that uses a database schedule id', async () => {
    await store.prepare();
    store.save(config('db:64b000000000000000000001'));
    expect(await store.loadAll()).toEqual([]);
    expect(store.owns('db:64b000000000000000000001')).toBe(false);
    expect(store.owns('nightly-cleanup')).toBe(true);
  });

  it('keeps counters in memory: it records nothing', async () => {
    await expect(store.recordRunStarted()).resolves.toBeNull();
    await expect(store.recordRunFinished()).resolves.toBeUndefined();
  });

  it('reports changes to YAML files in the folder until told to stop', async () => {
    await store.prepare();
    const changed = jest.fn();
    const stop = store.watch(changed);
    const seen = new Promise<void>((resolve) => {
      changed.mockImplementation(() => resolve());
    });
    fs.writeFileSync(path.join(directory, 'new-schedule.yaml'), 'id: new\n');
    await seen;
    expect(changed).toHaveBeenCalled();
    stop();
    stop();
  });
});

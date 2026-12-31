/**
 * How the access matrix runs its rows (WP-62): each row's time limit, and
 * that a row which overruns cannot change the result of the row after it.
 */
jest.mock('node-cron', () => require('../../../workflow/Scheduler/__tests__/support/fakes').fakeCron);
jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { PRINCIPALS, type IAccessMatrixWorld, type PrincipalName } from './support/accessMatrixWorld';
import { expectedCells, GRAPHQL_ROWS, NEVER, type IMatrixRow } from './support/accessMatrixTable';
import { openGraphQLDoor, type IDoorOutcome } from './support/accessMatrixDoors';
import {
  CALL_BUDGET_MS,
  currentWorld,
  rowTimeLimit,
  rowWorldBuilds,
  RowFinished,
  runRow,
  settleRow,
  SPARE_WORLD_BUILDS,
  WORLD_BUILD_BUDGET_MS,
  type Opener,
} from './support/accessMatrixRows';

const deferred = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

/** The row the checks use: reading the owner's private workflow, which needs the switch on. */
const READ_PRIVATE = GRAPHQL_ROWS.find((row) => row.door === 'userWorkflow' && row.resource === 'privateWorkflow') as IMatrixRow;

/** Opens READ_PRIVATE through the service, as the matrix does. */
const readPrivate: Opener = (world, principal, row) => openGraphQLDoor(world, principal, row.door, row.resource, async (_operation, args) => {
  if (!world.userOf(principal)) throw new Error('Not signed in');
  return world.serviceFor(principal).getUserWorkflow(args.nameSpace, args.name);
});

/** An opener whose first call waits until released; it counts its calls. */
const heldOpener = () => {
  const held = deferred();
  const reached = deferred();
  const calls: PrincipalName[] = [];
  const open: Opener = async (world, principal, row) => {
    calls.push(principal);
    if (calls.length === 1) {
      reached.resolve();
      await held.promise;
    }
    return readPrivate(world, principal, row);
  };
  return { open, calls, reached: reached.promise, release: held.resolve };
};

afterEach(settleRow, 30_000);

describe('time limits', () => {
  it('give a row a world build for each cell that may change something, plus spares, and a call per principal', () => {
    const row: IMatrixRow = { door: 'x', resource: 'none', cells: 'D A A D D D D D D A D A' };
    expect(rowWorldBuilds(row, true)).toBe(1 + 4 + SPARE_WORLD_BUILDS);
    expect(rowTimeLimit(row, true)).toBe((1 + 4 + SPARE_WORLD_BUILDS) * WORLD_BUILD_BUDGET_MS + PRINCIPALS.length * CALL_BUDGET_MS);
  });

  it('count the cells as the switch leaves them', () => {
    const row: IMatrixRow = { door: 'x', resource: 'privateWorkflow', cells: 'D A A A A A A A A A A A' };
    expect(expectedCells(row, false)).toBe(NEVER);
    expect(rowWorldBuilds(row, false)).toBe(1 + SPARE_WORLD_BUILDS);
    expect(rowWorldBuilds(row, true)).toBe(1 + 11 + SPARE_WORLD_BUILDS);
  });
});

describe('a row that overruns', () => {
  it('is finished after it fails: it opens no further cells and leaves no current world', async () => {
    const first = heldOpener();
    const overrun = runRow(READ_PRIVATE, true, first.open);
    await first.reached;
    // What the runner does after the row: finish it and wait for it to stop.
    const settled = settleRow();
    first.release();
    await settled;
    await expect(overrun).rejects.toBeInstanceOf(RowFinished);
    expect(first.calls).toEqual(['anon']);
    expect(currentWorld()).toBeNull();

    expect(await runRow(READ_PRIVATE, true, readPrivate)).toBe(READ_PRIVATE.cells);
  }, 60_000);

  it('cannot clear the lookups of the next row when it stops late', async () => {
    const first = heldOpener();
    const overrun = runRow(READ_PRIVATE, true, first.open);
    await first.reached;

    // The next row starts while the first is still held (the runner gave up
    // waiting for it), and the first stops in the middle of the next row.
    const second = heldOpener();
    const next = runRow(READ_PRIVATE, true, second.open);
    await second.reached;
    const nextWorld = currentWorld() as IAccessMatrixWorld;
    first.release();
    await expect(overrun).rejects.toBeInstanceOf(RowFinished);
    expect(first.calls).toEqual(['anon']);
    expect(currentWorld()).toBe(nextWorld);

    second.release();
    // The owner, the workflow administrator and the platform role still read
    // it: the switch lookup the next row installed is still in place.
    expect(await next).toBe(READ_PRIVATE.cells);
  }, 60_000);

  it('never becomes the current world again', async () => {
    let worlds = 0;
    const changing: Opener = async (world, principal, row): Promise<IDoorOutcome> => {
      if (principal === 'anon') worlds += 1;
      const outcome = await readPrivate(world, principal, row);
      return { ...outcome, changed: true };
    };
    const first = heldOpener();
    const overrun = runRow(READ_PRIVATE, true, async (world, principal, row) => {
      await first.open(world, principal, row);
      return { allowed: false, changed: true };
    });
    await first.reached;
    const settled = settleRow();
    first.release();
    await settled;
    await expect(overrun).rejects.toBeInstanceOf(RowFinished);

    expect(await runRow(READ_PRIVATE, true, changing)).toBe(READ_PRIVATE.cells);
    expect(worlds).toBe(1);
    expect(currentWorld()).toBeNull();
  }, 120_000);
});

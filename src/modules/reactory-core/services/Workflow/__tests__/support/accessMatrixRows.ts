/**
 * Running the access matrix's rows (WP-62), shared by the service suite
 * (`accessMatrix.test.ts`) and the resolver suite
 * (`resolvers/Workflow/__tests__/WorkflowResolver.accessMatrix.test.ts`).
 *
 * A row opens one door for every principal. It builds a world, and builds it
 * again after each cell whose call changed something, so the next principal
 * meets the world as seeded. A world installs process-wide lookups (sharing,
 * identity, schedule owners, the user-owned workflows switch) that the
 * services read, and the suites point `WorkflowRunner.getInstance` at the
 * current world.
 *
 * Rows are kept apart:
 *
 * - Each row has a time limit sized to the work it does (`rowTimeLimit`): a
 *   world build, one call per principal, and a world build for each cell that
 *   may change something.
 * - A row that overruns its limit fails, and is then stopped: after every row
 *   the runner marks it as finished and waits for it to settle
 *   (`settleRow`) before the next row starts. A finished row opens no further
 *   cells, builds no further worlds and never becomes the current world.
 * - A world resets the lookups it installed only while they are still its own
 *   (see `createAccessMatrixWorld`), so a row that settles late cannot clear
 *   the lookups of the row after it.
 */
import { createAccessMatrixWorld, PRINCIPALS, type IAccessMatrixWorld, type PrincipalName } from './accessMatrixWorld';
import { cellDifferences, cellsByPrincipal, expectedCells, undecidedCount, type IMatrixRow } from './accessMatrixTable';
import type { IDoorOutcome } from './accessMatrixDoors';

export type Opener = (world: IAccessMatrixWorld, principal: PrincipalName, row: IMatrixRow) => Promise<IDoorOutcome>;

/**
 * Budgets for one world build and one call, on a slow runner with coverage
 * on. On a developer machine with coverage a world build takes about 0.4 s
 * and a row without changes about 0.4 s in all; the slowest row
 * (`createWorkflowSchedule` on the shared workflow, seven world builds) takes
 * about 3 s, and took up to 5.5 s on the CI runner. These budgets give that
 * row 24 s.
 */
export const WORLD_BUILD_BUDGET_MS = 2_000;
export const CALL_BUDGET_MS = 500;
/** Spare world builds, for a call that changes something where its cell denies. */
export const SPARE_WORLD_BUILDS = 2;
/** How long the runner waits for an overrun row to stop before the next row. */
export const SETTLE_LIMIT_MS = 30_000;

/** Scales every row's limit; only for checking that an overrun row fails alone. */
const scale = (): number => {
  const value = Number(process.env.MATRIX_TIME_LIMIT_SCALE);
  return Number.isFinite(value) && value > 0 ? value : 1;
};

/** World builds a row may need: the first, one per cell that may change something, and spares. */
export function rowWorldBuilds(row: IMatrixRow, userWorkflowsOn: boolean): number {
  const cells = cellsByPrincipal(expectedCells(row, userWorkflowsOn));
  const mayChange = PRINCIPALS.filter((principal) => cells[principal] !== 'D').length;
  return 1 + mayChange + SPARE_WORLD_BUILDS;
}

/** The time limit of a row, in milliseconds. */
export function rowTimeLimit(row: IMatrixRow, userWorkflowsOn: boolean): number {
  const limit = rowWorldBuilds(row, userWorkflowsOn) * WORLD_BUILD_BUDGET_MS + PRINCIPALS.length * CALL_BUDGET_MS;
  return Math.round(limit * scale());
}

/** Thrown inside a row that was finished from outside (it overran); never a cell result. */
export class RowFinished extends Error {
  constructor() {
    super('The row was finished before it completed');
    this.name = 'RowFinished';
  }
}

let generation = 0;
let world: IAccessMatrixWorld | null = null;
let running: Promise<unknown> | null = null;

/** The world of the row that is running now, or null. */
export const currentWorld = (): IAccessMatrixWorld | null => world;

/**
 * Every cell of a row, `A` or `D` per principal in the order of `PRINCIPALS`.
 * Starting a row finishes any row still running.
 */
export function runRow(row: IMatrixRow, userWorkflowsOn: boolean, open: Opener): Promise<string> {
  generation += 1;
  const mine = generation;
  const isCurrent = () => mine === generation;
  const go = async (): Promise<string> => {
    let own: IAccessMatrixWorld | null = null;
    const release = async () => {
      const done = own;
      own = null;
      if (!done) return;
      if (world === done) world = null;
      await done.stop();
    };
    const build = async (): Promise<IAccessMatrixWorld> => {
      if (!isCurrent()) throw new RowFinished();
      const built = await createAccessMatrixWorld({ isCurrent });
      own = built;
      if (!isCurrent()) throw new RowFinished();
      built.setUserWorkflows(userWorkflowsOn);
      world = built;
      return built;
    };
    const actual: string[] = [];
    try {
      let current = await build();
      for (const principal of PRINCIPALS) {
        const outcome = await open(current, principal, row);
        if (!isCurrent()) throw new RowFinished();
        actual.push(outcome.allowed ? 'A' : 'D');
        if (outcome.changed) {
          await release();
          current = await build();
        }
      }
      return actual.join(' ');
    } finally {
      await release();
    }
  };
  const result = go();
  running = result;
  return result;
}

/**
 * Finishes the row that is running, if any, and waits for it to stop. Run
 * after every row; a row that completed has nothing left to do.
 */
export async function settleRow(): Promise<void> {
  generation += 1;
  const row = running;
  running = null;
  if (row) await row.catch((): void => undefined);
  world = null;
}

/** The rows of one door table, with the switch on and off, each with its own time limit. */
export function describeRows(title: string, matrixRows: IMatrixRow[], open: Opener): void {
  describe(title, () => {
    afterEach(settleRow, SETTLE_LIMIT_MS);
    describe.each([['on', true], ['off', false]])('user-owned workflows %s', (_label, on) => {
      for (const row of matrixRows) {
        // MATRIX_SHOW_FINDINGS=1 runs known-finding rows as ordinary tests, to see their cells.
        const test = row.knownFinding && !process.env.MATRIX_SHOW_FINDINGS ? it.failing : it;
        test(`${row.door} on ${row.resource}${row.knownFinding ? ' (known finding)' : ''}`, async () => {
          const expected = expectedCells(row, on as boolean);
          const actual = await runRow(row, on as boolean, open);
          expect(cellDifferences(expected, actual)).toEqual([]);
        }, rowTimeLimit(row, on as boolean));
        if (row.undecided) {
          it.skip(`${row.door} on ${row.resource}: ${undecidedCount(row.cells)} cells not checked, rule under decision (${row.undecided})`, (): void => undefined);
        }
      }
    });
  });
}

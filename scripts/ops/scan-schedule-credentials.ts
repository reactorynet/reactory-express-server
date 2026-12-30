/**
 * Report schedule properties that look like credentials.
 *
 * Run through `bin/scan-schedule-credentials.sh`; see "Secrets in schedules"
 * in docs/USER_WORKFLOWS_ROLLOUT.md. It reads the platform schedule files in
 * `<APP_DATA_ROOT>/workflows/schedules` (`*-schedule.yaml`, `*-schedule.yml`)
 * and prints, for each property that looks like a credential, the file, the
 * schedule id, the property path and the reason. It never prints a value and
 * writes nothing.
 *
 *   bin/scan-schedule-credentials.sh                     # the server's folder
 *   bin/scan-schedule-credentials.sh --dir=/path/to/schedules
 *   bin/scan-schedule-credentials.sh --json
 *
 * Exit codes: 0 nothing found, 1 findings (or a file could not be read),
 * 2 the folder does not exist or a bad argument.
 */
import fs from 'fs';
import path from 'path';
// Relative imports only: this runs under plain ts-node, where the
// @reactory/server-core alias is not registered.
import { scanScheduleDirectory, scheduleDirectoryFor } from '../../src/modules/reactory-core/workflow/Scheduler/scheduleCredentialScan';

interface Options {
  directory: string | null;
  json: boolean;
}

const printUsage = () => {
  process.stdout.write(
    [
      'Usage: bin/scan-schedule-credentials.sh [--dir=<folder>] [--json] [--env-file=<file>]',
      '',
      '  --dir=<folder>  Schedule folder (default: $APP_DATA_ROOT/workflows/schedules, or ./data/workflows/schedules).',
      '  --json          Print the result as JSON.',
      '  --env-file=<f>  Environment file to read APP_DATA_ROOT from (default: ./.env when present).',
      '',
      'Prints the file, schedule id, property path and reason of each finding. Never prints a value; writes nothing.',
      '',
    ].join('\n'),
  );
};

const parseArgs = (argv: string[]): Options => {
  const options: Options = { directory: null, json: false };
  argv.forEach((arg) => {
    if (arg === '--json') options.json = true;
    else if (arg.startsWith('--dir=')) options.directory = arg.slice('--dir='.length);
    else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unrecognised argument: ${arg}`);
    }
  });
  return options;
};

const main = (): number => {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    printUsage();
    return 2;
  }

  // The same folder the server's file schedule store reads.
  const directory = path.resolve(options.directory || scheduleDirectoryFor(process.env.APP_DATA_ROOT || './data'));
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    process.stderr.write(`Schedule folder not found: ${directory}\n`);
    return 2;
  }

  const result = scanScheduleDirectory(directory);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`Scanned ${result.filesScanned} schedule file(s) in ${directory}.\n`);
    result.findings.forEach((finding) => {
      process.stdout.write(
        `${path.basename(finding.file)}\tschedule ${finding.scheduleId ?? '(no id)'}\t${finding.path}\t${finding.reason}\n`,
      );
    });
    result.problems.forEach((problem) => {
      process.stdout.write(`${path.basename(problem.file)}\t(not scanned: ${problem.error})\n`);
    });
    process.stdout.write(
      result.findings.length === 0 && result.problems.length === 0
        ? 'No property looks like a credential.\n'
        : `${result.findings.length} propert${result.findings.length === 1 ? 'y looks' : 'ies look'} like a credential. ` +
          'Move each value to the keychain of the user the schedule runs as and replace it with {"$secret": "NAME"}.\n',
    );
  }
  return result.findings.length > 0 || result.problems.length > 0 ? 1 : 0;
};

process.exitCode = main();

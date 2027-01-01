/**
 * Module alias specifiers in the workflow code.
 *
 * The server's sources name other server files through two aliases,
 * `@reactory/server-core` and `@reactory/server-modules`. The build's module
 * alias plugin (`module-resolver` in `babel.config.js`) rewrites them to real
 * paths, and it rewrites literal specifiers only: the string in an `import`, a
 * `require('...')` or an `import('...')`. Under this test runner a module
 * mapper resolves the aliases at run time as well, so a specifier the build
 * leaves alone still loads here and fails only on a server started from the
 * build.
 *
 * This suite therefore runs the build's own transform over the workflow
 * sources and requires that no alias is left in the output.
 */
import fs from 'fs';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires, import/no-extraneous-dependencies
const babel = require('@babel/core');

const SERVER_ROOT = path.resolve(__dirname, '../../../../..');
const BABEL_CONFIG = path.join(SERVER_ROOT, 'babel.config.js');

/** Folders whose code runs inside workflow steps, the runner and the workflow service. */
const SCANNED_FOLDERS = [
  'src/modules/reactory-core/workflow',
  'src/modules/reactory-core/services/Workflow',
];

/** A quoted string that still starts with one of the two aliases. */
const ALIAS_LITERAL = /['"`]@reactory\/server-(?:core|modules)[^'"`]*['"`]/g;

const isSource = (name: string): boolean =>
  /\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !/\.d\.ts$/.test(name);

function sourcesUnder(folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full);
      } else if (isSource(entry.name)) {
        found.push(full);
      }
    });
  };
  walk(path.join(SERVER_ROOT, folder));
  return found;
}

/** The aliased specifiers left in `code` after the build's transform, without their quotes. */
function aliasesLeftAfterBuild(code: string, filename: string): string[] {
  const output = babel.transformSync(code, {
    filename,
    cwd: SERVER_ROOT,
    configFile: BABEL_CONFIG,
    babelrc: false,
    comments: false,
    sourceMaps: false,
  });
  const quoted: string[] = output?.code?.match(ALIAS_LITERAL) ?? [];
  return Array.from(new Set(quoted.map((literal) => literal.slice(1, -1))));
}

describe('module alias specifiers in the workflow code', () => {
  let warn: jest.SpyInstance;

  beforeAll(() => {
    // The transform reports type-only exports it cannot classify; not the subject here.
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterAll(() => {
    warn.mockRestore();
  });

  const anyWorkflowFile = path.join(SERVER_ROOT, SCANNED_FOLDERS[0], 'example.ts');

  it('the build rewrites an alias in a literal require', () => {
    const code = "export const load = () => require('@reactory/server-modules/reactory-core/models/User');";
    expect(aliasesLeftAfterBuild(code, anyWorkflowFile)).toEqual([]);
  });

  it('the build leaves an alias that reaches require through a variable', () => {
    const code = [
      'const load = (specifier: string) => require(specifier);',
      "export const user = () => load('@reactory/server-modules/reactory-core/models/User');",
    ].join('\n');
    expect(aliasesLeftAfterBuild(code, anyWorkflowFile)).toEqual([
      '@reactory/server-modules/reactory-core/models/User',
    ]);
  });

  it('no workflow source keeps an alias after the build', () => {
    const files = SCANNED_FOLDERS.flatMap(sourcesUnder);
    // Guards against a scan that silently finds nothing.
    expect(files.length).toBeGreaterThan(100);
    expect(files.map((file) => path.relative(SERVER_ROOT, file))).toContain(
      'src/modules/reactory-core/workflow/YamlFlow/execution/WorkflowIdentity.ts',
    );

    const left = files
      .map((file) => ({
        file: path.relative(SERVER_ROOT, file),
        aliases: aliasesLeftAfterBuild(fs.readFileSync(file, 'utf8'), file),
      }))
      .filter((entry) => entry.aliases.length > 0);

    expect(left).toEqual([]);
  });
});

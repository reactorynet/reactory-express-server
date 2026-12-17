import fs from 'fs';
import os from 'os';
import path from 'path';
import ReactoryModuleCompilerService from '../ReactoryModuleCompilerService';

/**
 * A clean checkout of the data repository has `plugins/__runtime__` without
 * node_modules. The compiler was only installed when the folder itself was
 * missing, so in CI no module compiled, each got a failure stub, and the build
 * reported "96/96 modules compiled successfully".
 *
 * `yarn` and `build.sh` are small scripts here; no package is downloaded.
 */
describe('ReactoryModuleCompilerService in a clean checkout', () => {
  const saved = { ...process.env };
  let root: string;
  let runtime: string;
  let service: ReactoryModuleCompilerService;

  const script = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  };
  const yarn = (body: string) => script(path.join(root, 'bin', 'yarn'), `echo "$@" >> "${root}/yarn.log"\n${body}`);
  const yarnCalls = () => (fs.existsSync(`${root}/yarn.log`) ? fs.readFileSync(`${root}/yarn.log`, 'utf8').trim().split('\n') : []);
  const INSTALL = 'mkdir -p node_modules/rollup && echo "{}" > node_modules/rollup/package.json';
  const compile = (name: string, src = 'export default 1;') =>
    service.compileModule({ id: `test.${name}@1.0.0`, src, compiler: 'rollup', fileType: 'tsx', compilerOptions: {} } as any);
  const onDisk = (name: string) => fs.readFileSync(path.join(runtime, 'lib', `test.${name}@1.0.0.min.js`), 'utf8');

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'reactory-compiler-'));
    runtime = path.join(root, 'plugins', '__runtime__');
    process.env.NODE_ENV = 'development';
    process.env.APP_DATA_ROOT = root;
    process.env.NVM_DIR = path.join(root, 'no-nvm');
    process.env.PATH = `${path.join(root, 'bin')}:${saved.PATH}`;
    fs.mkdirSync(path.join(runtime, 'lib'), { recursive: true });
    // Like the real one: needs rollup, and writes the file the config names.
    script(path.join(runtime, 'build.sh'), [
      'test -f node_modules/rollup/package.json || exit 1',
      'if grep -rq BROKEN "src/${1#rollup.}" 2>/dev/null || grep -q BROKEN "src/$(basename "${1#rollup.}" .js)/entry.tsx"; then echo "Unexpected token" >&2; exit 1; fi',
      'echo "compiled" > "$(sed -n \'s/.*file: "\\(.*\\)".*/\\1/p\' "$1" | head -1)"',
    ].join('\n'));
    service = new ReactoryModuleCompilerService({} as any, { log: jest.fn() } as any);
  });

  afterEach(() => {
    process.env = { ...saved };
    (fs as any).rmSync(root, { recursive: true, force: true });
  });

  it('installs the compiler once, also for concurrent compiles', async () => {
    yarn(`sleep 0.2\n${INSTALL}`);
    const [one, two] = await Promise.all([compile('One'), compile('Two')]);

    expect(yarnCalls()).toEqual(['install --mode=skip-build']);
    expect(onDisk('One').trim()).toBe('compiled');
    expect(onDisk('Two').trim()).toBe('compiled');
    expect([one.uri, two.uri].join()).not.toContain('error=true');
  });

  it('does not install when rollup is there', async () => {
    yarn('exit 1');
    fs.mkdirSync(path.join(runtime, 'node_modules', 'rollup'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'node_modules', 'rollup', 'package.json'), '{}');

    expect((await compile('One')).uri).not.toContain('error=true');
    expect(yarnCalls()).toEqual([]);
  });

  it('reports a failure, and tries again later, when the compiler cannot be installed', async () => {
    yarn('echo "no network" >&2; exit 1');
    expect((await compile('One')).uri).toContain('error=true');
    expect(onDisk('One')).toContain('no network');

    // The source was never the problem, so it is not remembered as broken.
    fs.mkdirSync(path.join(runtime, 'node_modules', 'rollup'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'node_modules', 'rollup', 'package.json'), '{}');
    expect((await compile('One')).uri).not.toContain('error=true');
    expect(onDisk('One').trim()).toBe('compiled');
  });

  it('never runs the nvm directory or the module id as shell code', async () => {
    const nvm = path.join(root, 'nvm" ; touch from-nvm ; $(touch from-nvm2) "');
    script(path.join(nvm, 'nvm.sh'), 'nvm() { echo "$@" >> "$NVM_DIR/used"; }');
    process.env.NVM_DIR = nvm;
    yarn(INSTALL);

    const { uri } = await compile('One; touch from-id; $(touch from-id2)');

    expect(uri).not.toContain('error=true');
    expect(fs.readFileSync(path.join(nvm, 'used'), 'utf8')).toBe('use\nuse\n');
    expect(fs.readdirSync(runtime).filter((file) => file.startsWith('from-'))).toEqual([]);
  });

  it('reports a module that does not compile as failed, until its source changes', async () => {
    yarn(INSTALL);
    expect((await compile('One', 'BROKEN')).uri).toContain('error=true');
    expect((await compile('One', 'BROKEN')).uri).toContain('error=true');
    expect((await compile('One', 'export default 2;')).uri).not.toContain('error=true');
  });
});

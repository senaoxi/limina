import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  environment,
  execute,
  fixture,
  terminalEntry,
  verdictWorkspace,
} from '../helpers/daemon-workspace';
import { runLimina } from '../helpers/run-limina';

function outputWorkspace() {
  const workspace = fixture();
  const { file, run } = workspace;
  function project(
    directory: string,
    source: string,
    outDirectory: unknown = 'dist',
  ) {
    mkdirSync(file(directory, 'src'), { recursive: true });
    writeFileSync(file(directory, 'src', 'index.ts'), source);
    writeFileSync(
      file(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          target: 'ES2022',
          types: [],
          lib: ['es5'],
          strict: true,
        },
        include: ['src/**/*.ts'],
        liminaOptions: { outputs: { rootDir: 'src', outDir: outDirectory } },
      }),
    );
  }
  async function build(...target: string[]) {
    const before = await workspace.status();
    await run('build', ...target);
    const after = await workspace.status();
    expect(after).toMatchObject({
      running: true,
      requests: before.running ? before.requests + 1 : 1,
      ...(before.running && { pid: before.pid }),
    });
  }
  return { ...workspace, project, build };
}

it.each(['default', 'direct'])(
  'keeps compiler diagnostics outside the live build tree (%s)',
  async (mode) => {
    const { root, file, project } = outputWorkspace();
    project('.', 'export const value: number = "invalid";\n');
    const result = await runLimina({
      args: ['build', '--verbose'],
      cwd: root,
      entry: terminalEntry(file('terminal.mjs')),
      env: {
        ...environment,
        CI: '0',
        CODEX_CI: '0',
        TERM: 'xterm-256color',
        ...(mode === 'direct' && { LIMINA_CHECKER_HOST: 'off' }),
      },
      fixtureName: 'interactive-build',
    });
    expect(result.code, result.stderr).toBe(1);
    const sections = result.stdout.split('Limina build summary');
    expect(sections).toHaveLength(2);
    const [tree, summary] = sections;
    expect(tree).toContain('┌  limina build');
    expect(tree).toContain('verify build inputs');
    expect(tree).toMatch(/└ {2}limina build failed.*TS2322/su);
    expect(tree).not.toContain('publish build declarations');
    const checkerLine = summary
      ?.split(/\r?\n/u)
      .find((line) => line.includes('✕ tsc: tsconfig.json'));
    expect(checkerLine).toContain('1 issue');
    expect(checkerLine).toHaveLength(80);
    expect(summary).toContain('Standalone issue invocation:');
  },
);

it('keeps conflicting checker owners readable in the build failure report', async () => {
  const { root, file, project } = outputWorkspace();
  for (const name of ['a', 'b']) project(name, 'export const value = 1;\n');
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      files: [],
      references: [{ path: './a' }, { path: './b' }],
    }),
  );
  writeFileSync(
    file('limina.config.mjs'),
    `export default { regions: { checkers: {
      tsc: { include: ['a/tsconfig.json'] },
      tsgo: { include: ['b/tsconfig.json'] },
    } } };`,
  );
  const result = await runLimina({
    args: ['build'],
    cwd: root,
    env: environment,
    fixtureName: 'mixed-build-owners',
  });
  expect(result.code, result.stderr + result.stdout).toBe(1);
  expect(result.stderr).toContain('a/tsconfig.json (tsc)');
  expect(result.stderr).toContain('b/tsconfig.json (tsgo)');
  expect(result.stdout).toContain('LIMINA_CHECKER_TARGET_SELECTION_FAILED');
  expect(result.stdout).toMatch(/requires a single checker.*tsc, tsgo/u);
  expect(result.stdout).not.toContain('check build prerequisites');
  for (const name of ['a', 'b'])
    expect(existsSync(file(name, 'dist'))).toBe(false);
});

it('rechecks the dependency API and restores missing JavaScript in one build session', async () => {
  const { build, file, project, status } = outputWorkspace();
  project('.', 'export { value } from "../lib/src/index.js";\n');
  project('lib', 'export const value: number = 1;\n');
  const manual = file('lib', 'src', 'manual.d.ts');
  writeFileSync(manual, 'export type Tag = "before";\n');
  await build();
  const before = await status();
  const declaration = file('lib', 'dist', 'index.d.ts');
  expect(readFileSync(declaration, 'utf8')).toContain('value: number');
  expect(readFileSync(file('lib', 'dist', 'manual.d.ts'), 'utf8')).toBe(
    readFileSync(manual, 'utf8'),
  );
  writeFileSync(
    file('lib', 'src', 'index.ts'),
    'export const value: string = "changed";\n',
  );
  await build('tsconfig.json');
  expect(readFileSync(declaration, 'utf8')).toContain('value: string');
  const javascript = file('lib', 'dist', 'index.js');
  unlinkSync(javascript);
  await build();
  expect(readFileSync(javascript, 'utf8')).toContain('changed');
  expect(await status()).toMatchObject({
    pid: before.pid,
    requests: before.requests + 2,
  });
  expect(readFileSync(file('calls'), 'utf8')).toBe('build\nbuild\nbuild\n');
});

it('keeps target outputs independent of invalid siblings, other targets and full preparation', async () => {
  const { root, build, file, project, run, status } = outputWorkspace();
  project('.', 'export const main = 1;\n');
  const sibling = 'export const sibling = 2;\n';
  project('other', sibling, 42);
  await build();
  const before = await status();
  const targets = file(
    '.limina',
    'tsconfig',
    'checkers',
    'tsc',
    'outputs',
    'targets',
  );
  const [scope] = readdirSync(targets);
  const manifest = path.join(targets, scope, 'build-manifest.json');
  const first = readFileSync(manifest, 'utf8');
  expect(Object.keys(JSON.parse(first).configToOutputBuild)).toEqual([
    'tsconfig.json',
  ]);
  expect(existsSync(file('.limina', 'manifest.json'))).toBe(false);
  await execute(root, ['build', 'other'], 1);
  await execute(root, ['graph', 'prepare'], 1);
  expect(existsSync(file('other', 'dist'))).toBe(false);
  project('other', sibling);
  await build('other');
  expect(readdirSync(targets)).toHaveLength(2);
  expect(readFileSync(file('other', 'dist', 'index.js'), 'utf8')).toContain(
    'sibling',
  );
  await run('graph', 'prepare');
  expect(readFileSync(manifest, 'utf8')).toBe(first);
  const fullManifest = file('.limina', 'manifest.json');
  const full = readFileSync(fullManifest, 'utf8');
  await build();
  expect(readFileSync(fullManifest, 'utf8')).toBe(full);
  expect((await status()).pid).toBe(before.pid);
  project('other', sibling, '..');
  const unsafe = await runLimina({
    cwd: root,
    args: ['build'],
    env: environment,
    fixtureName: 'unsafe-output-root',
  });
  expect(unsafe.code).toBe(1);
  expect(unsafe.stdout + unsafe.stderr).toContain(
    'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
  );
});

it('recognizes its own declaration created through a linked workspace export', async () => {
  const { file, root } = verdictWorkspace(['app', 'lib']);
  const app = file('packages', 'app');
  const library = file('packages', 'lib');
  const libraryManifest = path.join(library, 'package.json');
  const appManifest = path.join(app, 'package.json');
  const read = (name: string) => JSON.parse(readFileSync(name, 'utf8'));
  writeFileSync(
    libraryManifest,
    JSON.stringify({
      ...read(libraryManifest),
      exports: {
        '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      },
    }),
  );
  writeFileSync(
    appManifest,
    JSON.stringify({
      ...read(appManifest),
      dependencies: { '@verdict/lib': '*' },
    }),
  );
  mkdirSync(path.join(app, 'node_modules', '@verdict'), { recursive: true });
  symlinkSync(
    library,
    path.join(app, 'node_modules', '@verdict', 'lib'),
    'junction',
  );
  for (const directory of [app, library]) {
    const config = path.join(directory, 'tsconfig.json');
    writeFileSync(
      config,
      JSON.stringify({
        ...read(config),
        liminaOptions: {
          outputs: { rootDir: 'src' },
          ...(directory === app && {
            implicitRefs: [
              {
                path: '../lib/tsconfig.json',
                reason: 'The package exports its built declaration.',
              },
            ],
          }),
        },
      }),
    );
  }
  writeFileSync(
    path.join(app, 'src', 'index.ts'),
    'import { value_lib } from "@verdict/lib"; export const result: number = value_lib;',
  );
  const arguments_ = ['build', 'packages/app'];
  const emitted = path.join(library, 'dist', 'index.d.ts');
  const first = await execute(root, arguments_);
  expect(first).toContain('[pass] prepare output graph');
  expect(first).toContain('Limina build summary');
  expect(first).toContain('✓ tsc: packages/app/tsconfig.json');
  expect(readFileSync(emitted, 'utf8')).toContain('value_lib: number');
  unlinkSync(emitted);
  await execute(root, arguments_);
  expect(readFileSync(emitted, 'utf8')).toContain('value_lib: number');
  writeFileSync(
    path.join(library, 'src', 'index.ts'),
    'export const value_lib: string = "changed";',
  );
  const failed = await runLimina({
    cwd: root,
    args: arguments_,
    env: environment,
    fixtureName: 'linked-output',
  });
  expect(failed.code).toBe(1);
  expect(failed.stdout + failed.stderr).toContain('TS2322');
  expect(failed.stdout).toMatch(
    /Limina build summary.*✕ tsc: packages\/app\/tsconfig\.json.*Standalone issue invocation:/su,
  );
  expect(failed.stderr).toContain('limina build packages/app/tsconfig.json');
  expect(failed.stderr).not.toContain('limina checker build');
});

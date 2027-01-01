import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { removeTemporaryDirectory } from '../../src/__tests__/helpers/fixture-files';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';
import { endpoint } from '../../src/daemon/endpoint';
import { profileMetric, readAnalysisProfile } from './analysis-profile';
import { liminaBinPath, runLimina } from './run-limina';

export const environment = {
  CI: 'true',
  FORCE_COLOR: '0',
  LIMINA_DAEMON: 'true',
  NODE_OPTIONS: '',
};

export const interactiveEnvironment = {
  ...environment,
  CI: '0',
  CODEX_CI: '0',
  LIMINA_DAEMON: undefined,
  TERM: 'xterm-256color',
};

export function terminalEntry(terminal: string) {
  writeFileSync(
    terminal,
    `import { pathToFileURL } from 'node:url';
     Object.defineProperty(process.stdout, 'isTTY', { value: true });
     Object.defineProperty(process.stdout, 'columns', { value: 80 });
     Object.defineProperty(process.stdout, 'rows', { value: 24 });
     process.argv.splice(1, 1);
     await import(pathToFileURL(process.argv[1]).href);`,
  );
  return { executable: process.execPath, args: [terminal, liminaBinPath] };
}

export async function execute(cwd: string, arguments_: string[], code = 0) {
  const result = await runLimina({
    cwd,
    args: arguments_,
    env: environment,
    fixtureName: 'daemon',
  });
  expect(result.code, result.stderr + result.stdout).toBe(code);
  return result.stdout;
}

const typescriptDirectory = path.dirname(
  createRequire(import.meta.url).resolve('typescript/package.json'),
);

function createWorkspace(prefix: string) {
  const temporary = mkdtempSync(path.join(tmpdir(), prefix));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  onTestFinished(async () => {
    try {
      await execute(root, ['daemon', 'stop']);
    } finally {
      rmSync(`${endpoint(root).file}.exit`, { force: true });
      await removeTemporaryDirectory(root);
    }
  });

  mkdirSync(file('node_modules'));
  symlinkSync(
    typescriptDirectory,
    file('node_modules', 'typescript'),
    'junction',
  );
  writeFileSync(
    file('package-lock.json'),
    '{"lockfileVersion":3,"packages":{"":{}}}',
  );
  return { root, file };
}

export function fixture() {
  const { root, file } = createWorkspace('limina-session-');
  mkdirSync(file('src'));
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 12;');
  writeFileSync(
    file('package.json'),
    JSON.stringify({
      name: 'session',
      private: true,
      type: 'module',
      packageManager: 'npm@11.6.1',
    }),
  );
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        strict: true,
      },
      include: ['src/**/*.ts'],
    }),
  );
  writeFileSync(
    file('limina.config.mjs'),
    "import {appendFileSync} from 'node:fs'; export default ({command})=>{appendFileSync('calls',command+'\\n');return {}};",
  );
  const run = (...arguments_: string[]) => execute(root, arguments_);
  const status = async () =>
    JSON.parse(await run('daemon', 'status', '--json'));
  return { root, file, run, status };
}

export function verdictWorkspace(names = ['pkg-a', 'pkg-b']) {
  const { root, file } = createWorkspace('limina-verdict-');
  writeFileSync(
    file('package.json'),
    JSON.stringify({
      name: 'verdict-workspace',
      private: true,
      type: 'module',
      workspaces: ['packages/*'],
      packageManager: 'npm@11.6.1',
    }),
  );
  writeFileSync(file('limina.config.mjs'), 'export default () => ({});\n');

  for (const name of names) {
    mkdirSync(file('packages', name, 'src'), { recursive: true });
    writeFileSync(
      file('packages', name, 'src', 'local.ts'),
      'export const local = 1;\n',
    );
    writeFileSync(
      file('packages', name, 'src', 'reader.ts'),
      "export { local } from './local.js';\n",
    );
    writeFileSync(
      file('packages', name, 'package.json'),
      JSON.stringify({
        name: `@verdict/${name}`,
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
    );
    writeFileSync(
      file('packages', name, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          types: [],
          lib: ['es5'],
          module: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      }),
    );
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      `export const value_${name.replace('-', '_')}: number = 1;\n`,
    );
  }

  return { root, file };
}

export function governanceRun(
  { root, file }: ReturnType<typeof verdictWorkspace>,
  isDaemonEnabled: boolean,
) {
  return async (
    label: string,
    domain: 'proof' | 'source',
    issue?: string | { code: string; locations?: unknown },
  ) => {
    const output = file('.limina', 'profiles', label);
    const result = await runLimina({
      cwd: root,
      args: [domain, 'check', '--profile-output', output],
      env: {
        ...environment,
        LIMINA_DAEMON: String(isDaemonEnabled),
        LIMINA_DAEMON_PREWARM: 'false',
      },
      fixtureName: 'governance-incremental',
    });
    const text = result.stderr + result.stdout;
    expect(result.code, text).toBe(issue ? 1 : 0);
    if (typeof issue === 'string') expect(text).toContain(issue);
    if (typeof issue === 'object') {
      const invocation = /Standalone issue invocation: ([a-f0-9-]+)/u.exec(
        text,
      )?.[1];
      expect(invocation, text).toBeDefined();
      const report = JSON.parse(
        await execute(root, [
          'check',
          '--issues',
          '--invocation',
          invocation!,
          '--format',
          'json',
        ]),
      );
      expect(report.issues).toMatchObject([issue]);
    }
    const profile = await readAnalysisProfile(output);
    if (domain === 'proof') expect(profile.graphs).toEqual([]);
    return (metric: string) =>
      profileMetric(profile, `governance.${domain}.${metric}`);
  };
}

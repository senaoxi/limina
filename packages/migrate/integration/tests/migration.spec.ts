import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';

it('published CLI rejects hiding outputs, persists isolation, prepares the real graph, and reruns without config changes', async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-migration-cli-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  const locate = createFixturePathResolver(rootDirectory);
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  const source = (outDirectory: string) =>
    json({
      compilerOptions: { outDir: outDirectory, rootDir: './src' },
      files: ['./src/index.ts'],
    });
  const files = {
    'package.json': json({
      name: 'migration-cli',
      private: true,
      type: 'module',
    }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    '.gitignore': '.limina/\n',
    'limina.config.mjs': 'const config = {}; export default config;\n',
    'packages/app/package.json': json({ name: '@fixture/app', private: true }),
    'packages/app/bad/tsconfig.json': '{ invalid',
    'packages/app/tool/tsconfig.json': source('.'),
    'packages/app/tool/src/index.ts': 'export const tool = 1;',
    'packages/app/producer/tsconfig.json': source('../generated'),
    'packages/app/producer/src/index.ts': 'export const producer = 1;',
    'packages/app/generated/tsconfig.json': json({
      files: [],
      references: [{ path: './tsconfig.lib.json' }],
    }),
    'packages/app/generated/tsconfig.lib.json': json({ files: ['index.ts'] }),
    'packages/app/generated/index.ts': 'export const member = 1;',
    'packages/app/client/tsconfig.json': json({
      files: ['index.ts'],
      references: [{ path: '../generated' }],
    }),
    'packages/app/client/index.ts': 'export {};',
  };
  const git = (arguments_: string[]) =>
    promisify(execFile)('git', arguments_, { cwd: rootDirectory });
  const commit = async () => {
    await git(['add', '.']);
    await git([
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--no-gpg-sign',
      '-m',
      'fixture',
    ]);
  };
  const cli = async (arguments_: string[]) => {
    const entry = fileURLToPath(
      new URL(
        arguments_[0] === 'migration'
          ? '../../dist/bin/limina-migrate.js'
          : '../../../limina/dist/bin/limina.js',
        import.meta.url,
      ),
    );
    const result = await promisify(execFile)(
      process.execPath,
      [
        entry,
        ...(arguments_[0] === 'migration'
          ? [...arguments_.slice(1), '--yes']
          : arguments_),
      ],
      {
        cwd: rootDirectory,
        env: { ...process.env, CI: 'true', FORCE_COLOR: '0' },
      },
    );
    return { ...result, code: 0 };
  };
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(locate(file)), { recursive: true });
      await writeFile(locate(file), content);
    }
    await git(['init']);
    await commit();
    const preview = await cli(['migration', '--dry-run']);
    expect(preview.stdout).toContain(
      'regions.checkers.auto.exclude += "packages/app/bad/tsconfig.json"',
    );
    expect((await git(['status', '--porcelain'])).stdout).toBe('');
    const migration = await cli(['migration']);
    expect(migration.code, migration.stdout + migration.stderr).toBe(0);
    expect(migration.stdout).toContain(
      [
        'Write Plan Summary (planned)',
        '  create: 0; update: 6; total planned files: 6',
        '  unchanged: 0; blocked: 0; isolated unchanged: 1',
        '  auxiliary audit (Applied only):',
      ].join('\n'),
    );
    expect(migration.stdout).toContain('isolated configs: 1');
    expect(migration.stdout).toContain('audit:');
    const client = JSON.parse(
      await readFile(locate('packages/app/client/tsconfig.json'), 'utf8'),
    );
    expect(client.references).toBeUndefined();
    expect(client.liminaOptions).toBeUndefined();
    for (const producer of ['tool', 'producer']) {
      const configText = await readFile(
        locate(`packages/app/${producer}/tsconfig.json`),
        'utf8',
      );
      expect(JSON.parse(configText).liminaOptions).toBeUndefined();
    }
    const graph = await cli(['graph', 'prepare']);
    expect(graph.code, graph.stdout + graph.stderr).toBe(0);
    const manifest = JSON.parse(
      await readFile(locate('.limina/manifest.json'), 'utf8'),
    ) as {
      version: number;
      ownership: { configs: { role: string; config: string }[] };
    };
    expect(manifest.version).toBe(7);
    expect(
      manifest.ownership.configs
        .filter((config) => config.role === 'type')
        .map((config) => config.config)
        .sort((left, right) => Number(left > right) - Number(left < right)),
    ).toEqual([
      'packages/app/client/tsconfig.json',
      'packages/app/generated/tsconfig.lib.json',
      'packages/app/producer/tsconfig.json',
      'packages/app/tool/tsconfig.json',
    ]);
    const configPaths = Object.keys(files).filter(
      (file) => file.endsWith('.json') || file === 'limina.config.mjs',
    );
    const before = await Promise.all(
      configPaths.map((file) => readFile(locate(file), 'utf8')),
    );
    await commit();
    const second = await cli(['migration']);
    expect(second.code, second.stdout + second.stderr).toBe(0);
    expect(
      await Promise.all(
        configPaths.map((file) => readFile(locate(file), 'utf8')),
      ),
    ).toEqual(before);
    expect((await git(['diff', '--name-only'])).stdout).toBe('');
  } finally {
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

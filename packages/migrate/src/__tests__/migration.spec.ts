import { parse } from 'jsonc-parser';
import type { ResolvedLiminaConfig } from 'limina/internal/config/runner';
import { loadConfig } from 'limina/internal/config/runner';
import { LiminaFlowReporter } from 'limina/internal/flow';
import { execFile } from 'node:child_process';
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createMigrationCli } from '../cli';
import { runMigration } from '../migration/command';
import { useBundledVerifyProcess } from './helpers/bundled-verify-process';
import {
  createFixturePathResolver,
  toPortablePaths,
  toPortableRelativePath,
} from './helpers/path';

useBundledVerifyProcess('migration-spec');

type MigrationFixture = Awaited<ReturnType<typeof createFixture>>;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const execFileAsync = promisify(execFile);
const nestedPackageSchemaPath =
  '../../node_modules/limina/schemas/tsconfig-schema.json';
const rootSchemaPath = './node_modules/limina/schemas/tsconfig-schema.json';
const defaultSource = 'export const value = 1;\n';

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function standardTsconfig(): string {
  return json({
    compilerOptions: { outDir: './dist', rootDir: './src', target: 'ES2023' },
    include: ['src/**/*.ts'],
  });
}

function solutionTsconfig(
  references: string[],
  extra: Record<string, unknown> = {},
): string {
  return json({
    ...extra,
    files: [],
    references: references.map((referencePath) => ({ path: referencePath })),
  });
}

function compositeCompilerOptions(
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  return {
    composite: true,
    declaration: true,
    declarationMap: true,
    emitDeclarationOnly: true,
    incremental: true,
    noEmit: false,
    rootDir: './src',
    strict: true,
    target: 'ES2022',
    ...overrides,
  };
}

function singlePackageFiles(): Record<string, string> {
  return {
    'packages/pkg/src/index.ts': defaultSource,
    'packages/pkg/tsconfig.json': standardTsconfig(),
  };
}

function appSolutionFiles(
  solutionExtra: Record<string, unknown>,
  libraryExtra: Record<string, unknown> = {},
  sourceEntry: readonly [string, string] = [
    'packages/app/src/index.ts',
    defaultSource,
  ],
): Record<string, string> {
  return {
    [sourceEntry[0]]: sourceEntry[1],
    'packages/app/tsconfig.json': solutionTsconfig(
      ['./tsconfig.lib.json'],
      solutionExtra,
    ),
    'packages/app/tsconfig.lib.json': json({
      ...libraryExtra,
      include: ['src/**/*.ts'],
    }),
  };
}

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

async function writeFiles(
  baseDirectory: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [relativePath, text] of Object.entries(files)) {
    await writeText(path.join(baseDirectory, relativePath), text);
  }
}

async function readJson<T>(filePath: string): Promise<T> {
  return JSON.parse(await readFile(filePath, 'utf8')) as T;
}

function statBigInt(filePath: string) {
  return stat(filePath, { bigint: true });
}

async function removeFixtureDirectory(rootDirectory: string): Promise<void> {
  await rm(rootDirectory, {
    force: true,
    maxRetries: 5,
    recursive: true,
    retryDelay: 50,
  });
}

async function createFixture(files: Record<string, string> = {}) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-migration-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  cleanups.push(() => removeFixtureDirectory(rootDirectory));

  await writeFiles(rootDirectory, {
    'limina.config.mjs': 'export default {};\n',
    'package.json': json({ name: 'root', private: true, type: 'module' }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    ...files,
  });

  return {
    path: createFixturePathResolver(rootDirectory),
    readJson: <T = Record<string, unknown>>(relativePath: string) =>
      readJson<T>(path.join(rootDirectory, relativePath)),
    readText: (relativePath: string) =>
      readFile(path.join(rootDirectory, relativePath), 'utf8'),
    rootDir: rootDirectory,
  };
}

async function commitFixture(rootDirectory: string): Promise<void> {
  await execFileAsync('git', ['init'], { cwd: rootDirectory });
  await execFileAsync('git', ['add', '.'], { cwd: rootDirectory });
  await execFileAsync(
    'git',
    [
      '-c',
      'user.name=Limina Test',
      '-c',
      'user.email=limina@example.com',
      'commit',
      '--no-gpg-sign',
      '-m',
      'initial',
    ],
    { cwd: rootDirectory },
  );
}

async function collectMigrationTransactionDirectories(
  rootDirectory: string,
): Promise<string[]> {
  const output: string[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryPath = path.join(directory, entry.name);
      if (entry.name.startsWith('.limina-migration-')) {
        output.push(entryPath);
      }
      await visit(entryPath);
    }
  }
  await visit(rootDirectory);
  return output.sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
}

async function createResolvedConfig(
  rootDirectory: string,
  regions: NonNullable<ResolvedLiminaConfig['regions']>,
): Promise<ResolvedLiminaConfig> {
  return {
    ...(await loadConfig({ command: 'migration', cwd: rootDirectory })),
    regions,
  };
}

function createTscConfig(
  rootDirectory: string,
  include: string[],
): Promise<ResolvedLiminaConfig> {
  return createResolvedConfig(rootDirectory, {
    checkers: { tsc: { include } },
  });
}

async function createCommittedFixture(
  files: Record<string, string>,
  regions: NonNullable<ResolvedLiminaConfig['regions']>,
) {
  const fixture = await createFixture(files);
  const config = await createResolvedConfig(fixture.rootDir, regions);
  await commitFixture(fixture.rootDir);
  return { config, fixture };
}

function createCommittedTscFixture(
  files: Record<string, string>,
  include: string[],
) {
  return createCommittedFixture(files, { checkers: { tsc: { include } } });
}

async function createHardlinkFixture(count: number) {
  const files: Record<string, string> = {};
  for (let index = 0; index < count; index += 1) {
    files[`packages/pkg-${index}/package.json`] = json({
      name: `@example/pkg-${index}`,
      private: true,
      type: 'module',
    });
    files[`packages/pkg-${index}/src/index.ts`] = 'export {};\n';
    files[`packages/pkg-${index}/tsconfig.json`] = standardTsconfig();
  }

  const fixture = await createFixture(files);
  const targets: string[] = [];
  const aliases: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const targetPath = fixture.path(
      'packages',
      `pkg-${index}`,
      'tsconfig.json',
    );
    const aliasPath = fixture.path('aliases', `pkg-${index}.json`);
    await mkdir(path.dirname(aliasPath), { recursive: true });
    await link(targetPath, aliasPath);
    targets.push(targetPath);
    aliases.push(aliasPath);
  }
  await commitFixture(fixture.rootDir);
  const config = await createTscConfig(
    fixture.rootDir,
    targets.map((targetPath) => path.relative(fixture.rootDir, targetPath)),
  );

  return { aliases, config, rootDir: fixture.rootDir, targets };
}

async function createMultipleWorktreeFixture(
  options: { externalTsconfig?: string } = {},
) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-migration-worktrees-'),
  );
  const parentDirectory = await realpath(temporaryDirectory);
  cleanups.push(() => removeFixtureDirectory(parentDirectory));

  const rootDirectory = path.join(parentDirectory, 'root');
  const externalRootDirectory = path.join(parentDirectory, 'external');
  const rootConfigPath = path.join(rootDirectory, 'tsconfig.json');
  const externalConfigPath = path.join(externalRootDirectory, 'tsconfig.json');
  const tsconfig = standardTsconfig();

  await writeFiles(rootDirectory, {
    'limina.config.mjs': 'export default {};\n',
    'package.json': json({
      name: '@example/root',
      private: true,
      type: 'module',
    }),
    'pnpm-workspace.yaml': 'packages:\n  - ../external\n',
    'src/index.ts': 'export {};\n',
    'tsconfig.json': tsconfig,
  });
  await writeFiles(externalRootDirectory, {
    'package.json': json({ name: '@example/external', version: '1.0.0' }),
    'src/index.ts': 'export {};\n',
    'tsconfig.json': options.externalTsconfig ?? tsconfig,
  });
  await commitFixture(rootDirectory);
  await commitFixture(externalRootDirectory);

  return {
    config: await createTscConfig(rootDirectory, [
      'tsconfig.json',
      '../external/tsconfig.json',
    ]),
    externalConfigPath,
    externalRootDir: externalRootDirectory,
    rootConfigPath,
    rootDir: rootDirectory,
  };
}

function createTtyFlowRecorder() {
  const output: string[] = [];
  const flow = new LiminaFlowReporter({
    env: {},
    forceTty: true,
    output: {
      write: (message) => {
        output.push(message);
      },
    },
    stdout: { columns: 80, isTTY: true },
  });
  return { flow, output };
}

function expectPromptCursorReset(promptFlowLine: string | undefined): void {
  expect(promptFlowLine?.startsWith('\r\u{1B}[')).toBe(true);
  expect(promptFlowLine?.endsWith('A\u{1B}[J')).toBe(true);
  expect(promptFlowLine?.slice(3, -4)).toMatch(/^\d+$/u);
}

async function expectOutputsOutDirectory(
  filePath: string,
  outDirectory: string,
): Promise<void> {
  await expect(
    readJson<{ liminaOptions?: { outputs?: { outDir?: string } } }>(filePath),
  ).resolves.toMatchObject({
    liminaOptions: { outputs: { outDir: outDirectory } },
  });
}

async function expectNoTransactions(rootDirectory: string): Promise<void> {
  expect(await collectMigrationTransactionDirectories(rootDirectory)).toEqual(
    [],
  );
}

async function expectIdempotentSkip(
  fixture: MigrationFixture,
  config: ResolvedLiminaConfig,
  relativePath: string,
  expectedText: string,
): Promise<void> {
  await commitFixture(fixture.rootDir);
  await expect(runMigration(config)).resolves.toMatchObject({
    modifiedFiles: [],
    skippedFiles: [fixture.path(relativePath)],
  });
  await expect(fixture.readText(relativePath)).resolves.toBe(expectedText);
}

describe('runMigration', () => {
  it('fails before writing when the workspace is not a git repository', async () => {
    const fixture = await createFixture(singlePackageFiles());
    const config = await createTscConfig(fixture.rootDir, [
      'packages/pkg/tsconfig.json',
    ]);
    const before = await fixture.readText('packages/pkg/tsconfig.json');

    await expect(runMigration(config)).rejects.toThrow(
      /Unable to resolve the Git worktree/u,
    );
    await expect(fixture.readText('packages/pkg/tsconfig.json')).resolves.toBe(
      before,
    );
  });

  it('stops without writing when a dirty git workspace is not approved', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      singlePackageFiles(),
      ['packages/pkg/tsconfig.json'],
    );
    const before = await fixture.readText('packages/pkg/tsconfig.json');
    const { flow, output: flowOutput } = createTtyFlowRecorder();
    let promptFlowLine: string | undefined;

    await writeText(
      path.join(fixture.rootDir, 'packages/pkg/src/index.ts'),
      'export const value = 2;\n',
    );

    const confirmationMessages: string[] = [];
    await expect(
      runMigration(config, {
        confirmDirtyWorkspace: async (message) => {
          confirmationMessages.push(message);
          promptFlowLine = flowOutput.at(-1);
          return false;
        },
        flow,
        flowDepth: 1,
      }),
    ).rejects.toThrow(/Keep every involved Git working tree clean/u);
    expect(confirmationMessages).toHaveLength(1);
    expect(confirmationMessages[0]).toMatch(
      /Continue and write the planned tsconfig\*\.json changes\?/u,
    );
    expect(confirmationMessages[0]).toContain(' M packages/pkg/src/index.ts');
    expectPromptCursorReset(promptFlowLine);
    expect(flowOutput.join('')).toContain('migration failed');
    await expect(fixture.readText('packages/pkg/tsconfig.json')).resolves.toBe(
      before,
    );
  });

  it('writes the planned tsconfig changes when a dirty workspace is approved', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      singlePackageFiles(),
      ['packages/pkg/tsconfig.json'],
    );
    const tsconfigPath = fixture.path('packages/pkg/tsconfig.json');
    await writeText(
      fixture.path('packages/pkg/src/index.ts'),
      'export const value = 2;\n',
    );

    await expect(
      runMigration(config, { confirmDirtyWorkspace: async () => true }),
    ).resolves.toMatchObject({ modifiedFiles: [tsconfigPath] });
    await expectOutputsOutDirectory(tsconfigPath, './dist');
    await expect(fixture.readText('packages/pkg/src/index.ts')).resolves.toBe(
      'export const value = 2;\n',
    );
  });

  it('migrates targets across every involved clean Git worktree', async () => {
    const fixture = await createMultipleWorktreeFixture();
    const result = await runMigration(fixture.config);

    expect(result.modifiedFiles).toEqual(
      toPortablePaths([fixture.externalConfigPath, fixture.rootConfigPath]),
    );
    await expectOutputsOutDirectory(fixture.rootConfigPath, './dist');
    await expectOutputsOutDirectory(fixture.externalConfigPath, './dist');
  });

  it('checks every involved Git worktree before asking once and writing nothing when declined', async () => {
    const fixture = await createMultipleWorktreeFixture();
    const rootBefore = await readFile(fixture.rootConfigPath, 'utf8');
    const externalBefore = await readFile(fixture.externalConfigPath, 'utf8');

    await writeText(
      path.join(fixture.externalRootDir, 'src/index.ts'),
      'export const value = 2;\n',
    );
    await writeText(
      path.join(fixture.rootDir, 'src/index.ts'),
      'export const value = 2;\n',
    );
    const confirmationMessages: string[] = [];
    await expect(
      runMigration(fixture.config, {
        confirmDirtyWorkspace: async (message) => {
          confirmationMessages.push(message);
          return false;
        },
      }),
    ).rejects.toThrow(/stopped without writing tsconfig files/u);
    expect(confirmationMessages).toHaveLength(1);
    const [rootDirectory, externalRootDirectory] = toPortablePaths([
      fixture.rootDir,
      fixture.externalRootDir,
    ]);
    expect(confirmationMessages[0]).toContain(rootDirectory);
    expect(confirmationMessages[0]).toContain(externalRootDirectory);
    await expect(readFile(fixture.rootConfigPath, 'utf8')).resolves.toBe(
      rootBefore,
    );
    await expect(readFile(fixture.externalConfigPath, 'utf8')).resolves.toBe(
      externalBefore,
    );
  });

  it('reports a root-cause blocker when discovery finds no entries', async () => {
    const { config } = await createCommittedFixture(
      { 'packages/pkg/src/index.ts': defaultSource },
      { checkers: { auto: {} } },
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      inputConsumable: false,
      processingComplete: true,
    });
  });

  it('cancels a hardlink migration before creating transaction artifacts', async () => {
    const fixture = await createHardlinkFixture(1);
    const before = await readFile(fixture.targets[0]!);
    const beforeStat = await statBigInt(fixture.targets[0]!);
    const messages: string[] = [];
    const { flow, output: flowOutput } = createTtyFlowRecorder();
    let promptFlowLine: string | undefined;

    await expect(
      runMigration(fixture.config, {
        flow,
        flowDepth: 1,
        selectHardlinkStrategy: async (message) => {
          messages.push(message);
          promptFlowLine = flowOutput.at(-1);
          return 'cancel';
        },
      }),
    ).rejects.toThrow(/canceled before writing/u);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('packages/pkg-0/tsconfig.json');
    expectPromptCursorReset(promptFlowLine);
    expect(await readFile(fixture.targets[0]!)).toEqual(before);
    expect((await statBigInt(fixture.targets[0]!)).ino).toBe(beforeStat.ino);
    await expectNoTransactions(fixture.rootDir);
  });

  it('shows at most five hardlink paths in one strategy prompt', async () => {
    const fixture = await createHardlinkFixture(6);
    const messages: string[] = [];

    await expect(
      runMigration(fixture.config, {
        selectHardlinkStrategy: async (message) => {
          messages.push(message);
          return 'cancel';
        },
      }),
    ).rejects.toThrow(/canceled before writing/u);
    expect(messages).toHaveLength(1);
    for (let index = 0; index < 5; index += 1) {
      expect(messages[0]).toContain(`packages/pkg-${index}/tsconfig.json`);
    }
    expect(messages[0]).not.toContain('packages/pkg-5/tsconfig.json');
    expect(messages[0]).toContain('... and 1 more');
    await expectNoTransactions(fixture.rootDir);
  });

  it('fails without writes when hardlink policy cannot be requested non-interactively', async () => {
    const fixture = await createHardlinkFixture(1);
    const before = await readFile(fixture.targets[0]!);

    await expect(runMigration(fixture.config)).rejects.toThrow(
      /cannot request a write strategy in a non-interactive environment/u,
    );
    expect(await readFile(fixture.targets[0]!)).toEqual(before);
    await expectNoTransactions(fixture.rootDir);
  });

  it('reports hardlink skips separately while migrating ordinary configs', async () => {
    const fixture = await createHardlinkFixture(2);
    await rm(fixture.aliases[1]!);
    const hardlinkBefore = await readFile(fixture.targets[0]!);
    const ordinaryBeforeStat = await statBigInt(fixture.targets[1]!);

    const result = await runMigration(fixture.config, {
      confirmDirtyWorkspace: async () => true,
      selectHardlinkStrategy: async () => 'skip',
    });

    expect(result.hardlinkSkippedFiles).toEqual(
      toPortablePaths([fixture.targets[0]!]),
    );
    expect(result.hardlinkRewrittenFiles).toEqual([]);
    expect(result.modifiedFiles).toEqual(
      toPortablePaths([fixture.targets[1]!]),
    );
    expect(result.skippedFiles).toEqual(toPortablePaths([fixture.targets[0]!]));
    expect(result.inputConsumable).toBe(false);
    expect(await readFile(fixture.targets[0]!)).toEqual(hardlinkBefore);
    expect((await statBigInt(fixture.targets[1]!)).ino).not.toBe(
      ordinaryBeforeStat.ino,
    );
  });

  it('reports hardlink rewrites and preserves every alias', async () => {
    const fixture = await createHardlinkFixture(1);
    const before = await statBigInt(fixture.targets[0]!);
    const result = await runMigration(fixture.config, {
      selectHardlinkStrategy: async () => 'rewrite',
    });
    const targetAfter = await statBigInt(fixture.targets[0]!);
    const aliasAfter = await statBigInt(fixture.aliases[0]!);

    expect(result.hardlinkRewrittenFiles).toEqual(
      toPortablePaths([fixture.targets[0]!]),
    );
    expect(result.hardlinkSkippedFiles).toEqual([]);
    expect(result.modifiedFiles).toEqual(
      toPortablePaths([fixture.targets[0]!]),
    );
    expect(targetAfter.ino).toBe(before.ino);
    expect(aliasAfter.ino).toBe(before.ino);
    expect(await readFile(fixture.aliases[0]!)).toEqual(
      await readFile(fixture.targets[0]!),
    );
  });

  it('uses canonical island visibility and keeps shared hardlink identity when skipped', async () => {
    const fixture = await createFixture({
      'storage/tsconfig.json': json({
        $schema: '../node_modules/limina/schemas/tsconfig-schema.json',
        include: ['src/**/*.ts'],
        liminaOptions: { outputs: { outDir: './dist' } },
      }),
    });
    const sourcePath = path.join(fixture.rootDir, 'storage/tsconfig.json');
    const symlinkPath = path.join(
      fixture.rootDir,
      'packages/symlink/tsconfig.json',
    );
    const hardlinkPath = path.join(
      fixture.rootDir,
      'packages/hardlink/tsconfig.json',
    );
    const config = await createResolvedConfig(fixture.rootDir, {
      checkers: {
        auto: { exclude: ['storage/tsconfig.json'] },
        tsc: {
          include: [
            'packages/symlink/tsconfig.json',
            'packages/hardlink/tsconfig.json',
          ],
        },
      },
    });

    await mkdir(path.dirname(symlinkPath), { recursive: true });
    await mkdir(path.dirname(hardlinkPath), { recursive: true });
    await symlink(sourcePath, symlinkPath);
    await link(sourcePath, hardlinkPath);
    await commitFixture(fixture.rootDir);
    const beforeMtime = (await statBigInt(sourcePath)).mtimeNs;

    const result = await runMigration(config, {
      selectHardlinkStrategy: async () => 'skip',
    });

    expect(result.modifiedFiles).toEqual([]);
    expect(result.skippedFiles).toEqual(
      expect.arrayContaining(toPortablePaths([sourcePath, hardlinkPath])),
    );
    expect(result.skippedFiles).toHaveLength(2);
    expect(result.hardlinkSkippedFiles).toEqual(
      toPortablePaths([hardlinkPath]),
    );
    expect((await statBigInt(sourcePath)).mtimeNs).toBe(beforeMtime);
  });

  it('preserves unrelated JSONC text while applying governed local edits idempotently', async () => {
    const original = `{
  // repository rationale stays byte-for-byte
  "$schema" : "./legacy-schema.json",
  "compilerOptions": {
    /* strict mode rationale */
    "strict" : true,
    "outDir": "./dist", // output ownership moves to Limina
    "declarationDir": "./dist", // declarations share the artifact root
    "declaration": true,
  },
  "include" : ["src/**/*.ts",],
  "references": [{"path":"../legacy"},],
  "liminaOptions": {
    /* existing output rationale */
    "outputs": {"rootDir":"./existing",},
  },
  "custom" : {"compact":[1,2,3],},
}
`;
    const { config, fixture } = await createCommittedTscFixture(
      { 'src/index.ts': defaultSource, 'tsconfig.json': original },
      ['tsconfig.json'],
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      modifiedFiles: [fixture.path('tsconfig.json')],
    });
    const migrated = await fixture.readText('tsconfig.json');
    const parsed = parse(migrated) as {
      $schema?: string;
      compilerOptions?: Record<string, unknown>;
      liminaOptions?: { outputs?: Record<string, unknown> };
      references?: unknown;
    };

    expect(migrated).toBe(
      original
        .replace('./legacy-schema.json', () => rootSchemaPath)
        .replace('  "references": [{"path":"../legacy"},],\n', ''),
    );
    expect(migrated).not.toMatch(/"compilerOptions": \{\r?\n(?:[ \t]*\r?\n)+/u);
    for (const snippet of [
      '// repository rationale stays byte-for-byte',
      '/* strict mode rationale */',
      '/* existing output rationale */',
      '// output ownership moves to Limina',
      '"include" : ["src/**/*.ts",]',
      '"custom" : {"compact":[1,2,3],}',
    ]) {
      expect(migrated).toContain(snippet);
    }
    expect(parsed).toMatchObject({
      $schema: rootSchemaPath,
      compilerOptions: { strict: true },
      liminaOptions: { outputs: { rootDir: './existing' } },
    });
    expect(parsed.references).toBeUndefined();

    await expectIdempotentSkip(fixture, config, 'tsconfig.json', migrated);
  });

  it('preserves CRLF, tabs, comments, and trailing commas in JSONC declarationDir edits', async () => {
    const original =
      '{\r\n' +
      '\t// keep this root comment\r\n' +
      '\t"compilerOptions": {\r\n' +
      '\t\t/* declaration ownership */\r\n' +
      '\t\t"declarationDir": "./types", // remove this suffix\r\n' +
      '\t\t"strict": true, // keep strict\r\n' +
      '\t},\r\n' +
      '\t"include": ["src/**/*.ts"],\r\n' +
      '\t"liminaOptions": {\r\n' +
      '\t\t"outputs": {"outDir": "./types",},\r\n' +
      '\t},\r\n' +
      '\t"custom": {"compact": [1, 2, 3],},\r\n' +
      '}\r\n';
    const { config, fixture } = await createCommittedTscFixture(
      { 'src/index.ts': defaultSource, 'tsconfig.json': original },
      ['tsconfig.json'],
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      modifiedFiles: [fixture.path('tsconfig.json')],
    });
    const migrated = await fixture.readText('tsconfig.json');
    expect(migrated).not.toMatch(/(?<!\r)\n/u);
    for (const snippet of [
      '\r\n',
      '\t',
      '// keep this root comment',
      '"strict": true, // keep strict',
      '"include": ["src/**/*.ts"],',
      '"custom": {"compact": [1, 2, 3],}',
      'declaration ownership',
      'remove this suffix',
      '"declarationDir"',
      '"outDir": "./types"',
    ]) {
      expect(migrated).toContain(snippet);
    }

    await expectIdempotentSkip(fixture, config, 'tsconfig.json', migrated);
  });

  it.each([
    ['./dist', 'dist'],
    ['dist', './build/../dist'],
    ['./build', 'build'],
  ])(
    'treats equivalent output paths as one managed root (%s, %s)',
    async (outDirectory, declarationDirectory) => {
      const { config, fixture } = await createCommittedTscFixture(
        {
          'src/index.ts': defaultSource,
          'tsconfig.json': json({
            compilerOptions: {
              declarationDir: declarationDirectory,
              outDir: outDirectory,
            },
            include: ['src/**/*.ts'],
          }),
        },
        ['tsconfig.json'],
      );

      await expect(runMigration(config)).resolves.toMatchObject({
        modifiedFiles: [fixture.path('tsconfig.json')],
      });
      await expectOutputsOutDirectory(
        path.join(fixture.rootDir, 'tsconfig.json'),
        `./${toPortableRelativePath(fixture.rootDir, fixture.path(outDirectory))}`,
      );
      await expect(fixture.readJson('tsconfig.json')).resolves.toHaveProperty(
        'compilerOptions.declarationDir',
        declarationDirectory,
      );
    },
  );

  it('keeps multi-level inherited declarationDir and does not copy it into a leaf', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      {
        'src/index.ts': defaultSource,
        'tsconfig.base.json': json({
          compilerOptions: { declarationDir: './types' },
        }),
        'tsconfig.json': json({
          compilerOptions: { outDir: './dist' },
          extends: './tsconfig.mid.json',
          include: ['src/**/*.ts'],
        }),
        'tsconfig.mid.json': json({ extends: './tsconfig.base.json' }),
      },
      ['tsconfig.json'],
    );
    const basePath = path.join(fixture.rootDir, 'tsconfig.base.json');
    const midPath = path.join(fixture.rootDir, 'tsconfig.mid.json');
    const baseBefore = await readFile(basePath);
    const midBefore = await readFile(midPath);

    await expect(runMigration(config)).resolves.toMatchObject({
      modifiedFiles: [fixture.path('tsconfig.json')],
    });
    await expect(readFile(basePath)).resolves.toEqual(baseBefore);
    await expect(readFile(midPath)).resolves.toEqual(midBefore);
    await expect(fixture.readJson('tsconfig.json')).resolves.toEqual({
      $schema: rootSchemaPath,
      compilerOptions: { outDir: './dist' },
      extends: './tsconfig.mid.json',
      include: ['src/**/*.ts'],
    });
  });

  it('uses the default planned dist root when existing outputs omit outDir', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      {
        'src/index.ts': defaultSource,
        'tsconfig.json': json({
          compilerOptions: { declarationDir: './dist' },
          include: ['src/**/*.ts'],
          liminaOptions: { outputs: { rootDir: './src' } },
        }),
      },
      ['tsconfig.json'],
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      modifiedFiles: [fixture.path('tsconfig.json')],
    });
    await expect(fixture.readJson('tsconfig.json')).resolves.toEqual({
      $schema: rootSchemaPath,
      compilerOptions: { declarationDir: './dist' },
      include: ['src/**/*.ts'],
      liminaOptions: { outputs: { rootDir: './src' } },
    });
  });

  it('preserves direct declarationDir from a pure solution without creating outputs', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      appSolutionFiles({ compilerOptions: { declarationDir: './types' } }),
      ['packages/app/tsconfig.json'],
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      checkerEntryCount: 1,
      modifiedFiles: [
        fixture.path('packages/app/tsconfig.lib.json'),
        fixture.path('packages/app/tsconfig.json'),
      ],
    });
    await expect(
      fixture.readJson('packages/app/tsconfig.json'),
    ).resolves.toEqual({
      $schema: nestedPackageSchemaPath,
      compilerOptions: { declarationDir: './types' },
      files: [],
      references: [{ path: './tsconfig.lib.json' }],
    });
  });

  it('splits a default config with effective sources and downward references into a solution and source leaf', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      appSolutionFiles(
        { include: ['src/**/*.ts'] },
        { compilerOptions: { outDir: './dist' } },
      ),
      ['packages/app/tsconfig.json'],
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      checkerEntryCount: 1,
      modifiedFiles: [
        fixture.path('packages/app/tsconfig.source.json'),
        fixture.path('packages/app/tsconfig.json'),
        fixture.path('packages/app/tsconfig.lib.json'),
      ],
    });
    await expect(
      fixture.readJson('packages/app/tsconfig.json'),
    ).resolves.toEqual({
      $schema: nestedPackageSchemaPath,
      files: [],
      references: [
        { path: './tsconfig.source.json' },
        { path: './tsconfig.lib.json' },
      ],
    });
    await expect(
      fixture.readJson('packages/app/tsconfig.source.json'),
    ).resolves.toMatchObject({ include: ['src/**/*.ts'] });
    await expect(
      fixture.readText('packages/app/tsconfig.source.json'),
    ).resolves.not.toContain('references');
    await expect(
      fixture.readJson('packages/app/tsconfig.lib.json'),
    ).resolves.toMatchObject({ compilerOptions: { outDir: './dist' } });
  });

  it('splits .vue inputs selected by a named Vue checker when the default config also has downward references', async () => {
    const fixture = await createFixture({
      'limina.config.mjs': `export default { regions: { checkers: { 'vue-tsc': { include: ['packages/app/tsconfig.json'] } } } };`,
      ...appSolutionFiles(
        {
          compilerOptions: { declarationDir: './types' },
          include: ['src/**/*.vue'],
        },
        {},
        ['packages/app/src/App.vue', '<script setup lang="ts">\n</script>\n'],
      ),
    });
    const config = await loadConfig({
      command: 'migration',
      cwd: fixture.rootDir,
    });
    const solutionPath = path.join(
      fixture.rootDir,
      'packages/app/tsconfig.json',
    );
    const solutionBefore = await readFile(solutionPath);

    await commitFixture(fixture.rootDir);
    await expect(runMigration(config)).resolves.toMatchObject({
      checkerEntryCount: 1,
      modifiedFiles: [
        fixture.path('packages/app/tsconfig.source.json'),
        fixture.path('packages/app/tsconfig.json'),
        fixture.path('packages/app/tsconfig.lib.json'),
      ],
    });
    await expect(readFile(solutionPath)).resolves.not.toEqual(solutionBefore);
    await expect(
      fixture.readJson('packages/app/tsconfig.json'),
    ).resolves.toEqual({
      $schema: nestedPackageSchemaPath,
      files: [],
      references: [
        { path: './tsconfig.source.json' },
        { path: './tsconfig.lib.json' },
      ],
    });
    const migratedSource = await fixture.readJson(
      'packages/app/tsconfig.source.json',
    );
    expect(migratedSource).toMatchObject({
      compilerOptions: { declarationDir: './types' },
      include: ['src/**/*.vue'],
    });
    expect(migratedSource.references).toBeUndefined();
    await expect(
      fixture.readJson('packages/app/tsconfig.lib.json'),
    ).resolves.toEqual({
      $schema: nestedPackageSchemaPath,
      include: ['src/**/*.ts'],
    });
  });

  it('splits a default config with effective sources, direct declarationDir, and downward references', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      appSolutionFiles({
        compilerOptions: { declarationDir: './types' },
        include: ['src/**/*.ts'],
      }),
      ['packages/app/tsconfig.json'],
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      checkerEntryCount: 1,
      modifiedFiles: [
        fixture.path('packages/app/tsconfig.source.json'),
        fixture.path('packages/app/tsconfig.json'),
        fixture.path('packages/app/tsconfig.lib.json'),
      ],
    });
    await expect(
      fixture.readJson('packages/app/tsconfig.json'),
    ).resolves.toEqual({
      $schema: nestedPackageSchemaPath,
      files: [],
      references: [
        { path: './tsconfig.source.json' },
        { path: './tsconfig.lib.json' },
      ],
    });
    await expect(
      fixture.readJson('packages/app/tsconfig.source.json'),
    ).resolves.toMatchObject({
      compilerOptions: { declarationDir: './types' },
      include: ['src/**/*.ts'],
    });
  });

  it('writes the schema path relative to a root tsconfig.json', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      { 'src/index.ts': defaultSource, 'tsconfig.json': standardTsconfig() },
      ['tsconfig.json'],
    );
    const result = await runMigration(config);
    const migrated = await fixture.readJson<{
      $schema?: string;
      liminaOptions?: { outputs?: Record<string, unknown> };
    }>('tsconfig.json');

    expect(result.checkerEntryCount).toBe(1);
    expect(result.modifiedFiles).toHaveLength(1);
    expect(migrated.$schema).toBe(rootSchemaPath);
    expect(migrated.liminaOptions?.outputs).toEqual({
      outDir: './dist',
      rootDir: './src',
    });
  });

  it('migrates explicit checker entries and pure aggregator references', async () => {
    const { config, fixture } = await createCommittedFixture(
      {
        'packages/app/src/index.test.ts': 'export const testValue = 1;\n',
        'packages/app/src/index.ts': defaultSource,
        'packages/app/tsconfig.json': solutionTsconfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
        'packages/app/tsconfig.lib.json': json({
          compilerOptions: compositeCompilerOptions({
            outDir: './dist',
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
          }),
          include: ['src/**/*.ts'],
          liminaOptions: {
            graphRules: ['app'],
            implicitRefs: [{ path: './src/generated.ts', reason: 'generated' }],
            outputs: { target: 'ES2019' },
          },
          references: [{ path: '../shared' }],
        }),
        'packages/app/tsconfig.test.json': json({
          compilerOptions: {
            composite: true,
            outDir: './test-dist',
            rootDir: './src',
            target: 'ES2020',
            types: ['vitest'],
          },
          include: ['src/**/*.test.ts'],
        }),
        'packages/ignored/src/index.ts': 'export const ignored = 1;\n',
        'packages/ignored/tsconfig.json': json({
          compilerOptions: { outDir: './dist' },
          include: ['src/**/*.ts'],
        }),
      },
      {
        checkers: {
          auto: { exclude: ['packages/ignored/**'] },
          tsc: {
            exclude: ['packages/ignored/**'],
            include: ['packages/*/tsconfig.json'],
          },
        },
      },
    );

    const originalLibrary = await fixture.readJson<{
      compilerOptions: unknown;
    }>('packages/app/tsconfig.lib.json');
    const originalTest = await fixture.readJson<{ compilerOptions: unknown }>(
      'packages/app/tsconfig.test.json',
    );
    const result = await runMigration(config);
    const solution = await fixture.readJson('packages/app/tsconfig.json');
    const library = await fixture.readJson<{
      compilerOptions?: Record<string, unknown>;
      liminaOptions?: {
        graphRules?: string[];
        implicitRefs?: unknown[];
        outputs?: Record<string, unknown>;
      };
      references?: unknown;
    }>('packages/app/tsconfig.lib.json');
    const test = await fixture.readJson<{
      compilerOptions?: Record<string, unknown>;
      liminaOptions?: { outputs?: Record<string, unknown> };
    }>('packages/app/tsconfig.test.json');
    const ignored = await fixture.readJson('packages/ignored/tsconfig.json');

    expect(result.checkerEntryCount).toBe(1);
    expect(result.recursiveReferenceCount).toBe(2);
    expect(result.modifiedFiles).toHaveLength(4);
    expect(result.skippedFiles).toHaveLength(0);
    expect(solution).toMatchObject({
      $schema: nestedPackageSchemaPath,
      files: [],
      references: [
        { path: './tsconfig.lib.json' },
        { path: './tsconfig.test.json' },
      ],
    });
    expect(solution).not.toHaveProperty('compilerOptions');
    expect(solution).not.toHaveProperty('liminaOptions.outputs');
    expect(library.compilerOptions).toEqual(originalLibrary.compilerOptions);
    expect(library.references).toBeUndefined();
    expect(library.liminaOptions?.graphRules).toEqual(['app']);
    expect(library.liminaOptions?.implicitRefs).toEqual([]);
    expect(library).toHaveProperty('$schema', nestedPackageSchemaPath);
    expect(library.liminaOptions?.outputs).toEqual({ target: 'ES2019' });
    expect(test.compilerOptions).toEqual(originalTest.compilerOptions);
    expect(test).toHaveProperty('$schema', nestedPackageSchemaPath);
    expect(test.liminaOptions?.outputs).toEqual({
      outDir: './test-dist',
      rootDir: './src',
    });
    expect(ignored).toHaveProperty('$schema', nestedPackageSchemaPath);
  });

  it('migrates referenced named leaves including build/dts/check/base suffixes while ignoring unreferenced configs', async () => {
    const { config, fixture } = await createCommittedTscFixture(
      {
        'packages/app/src/build.ts': 'export const build = 1;\n',
        'packages/app/src/dts.ts': 'export const dts = 1;\n',
        'packages/app/tsconfig.base.json': json({
          compilerOptions: { strict: true },
        }),
        'packages/app/tsconfig.build.json': json({
          extends: './tsconfig.base.json',
          include: ['src/build.ts'],
        }),
        'packages/app/tsconfig.dts.json': json({
          extends: './tsconfig.base.json',
          include: ['src/dts.ts'],
        }),
        'packages/app/tsconfig.json': solutionTsconfig([
          './tsconfig.build.json',
          './tsconfig.dts.json',
        ]),
        'packages/isolated/tsconfig.solution.json': solutionTsconfig([
          '../app/tsconfig.build.json',
        ]),
      },
      ['packages/app/tsconfig.json'],
    );
    const baseBefore = await readFile(
      fixture.path('packages/app/tsconfig.base.json'),
    );
    const isolatedBefore = await readFile(
      fixture.path('packages/isolated/tsconfig.solution.json'),
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      checkerEntryCount: 1,
      modifiedFiles: [
        fixture.path('packages/app/tsconfig.build.json'),
        fixture.path('packages/app/tsconfig.dts.json'),
        fixture.path('packages/app/tsconfig.json'),
      ],
    });
    await expect(
      readFile(fixture.path('packages/app/tsconfig.base.json')),
    ).resolves.toEqual(baseBefore);
    await expect(
      readFile(fixture.path('packages/isolated/tsconfig.solution.json')),
    ).resolves.toEqual(isolatedBefore);
  });

  it('does not diagnose reserved or unreachable named configs', async () => {
    const { config } = await createCommittedTscFixture(
      {
        'packages/app/src/index.ts': defaultSource,
        'packages/app/tsconfig.build.json': solutionTsconfig([
          './tsconfig.solution.json',
        ]),
        'packages/app/tsconfig.json': solutionTsconfig([
          './tsconfig.build.json',
          './tsconfig.lib.json',
        ]),
        'packages/app/tsconfig.lib.json': json({ include: ['src/**/*.ts'] }),
        'packages/app/tsconfig.solution.json': solutionTsconfig([
          './tsconfig.lib.json',
        ]),
        'packages/isolated/tsconfig.solution.json': solutionTsconfig([
          '../app/tsconfig.lib.json',
        ]),
      },
      ['packages/app/tsconfig.json'],
    );

    await expect(runMigration(config)).resolves.toMatchObject({
      checkerEntryCount: 1,
    });
  });

  it('migrates source tsconfig.json files that still declare tsc -b references', async () => {
    const { config, fixture } = await createCommittedFixture(
      {
        'packages/app/src/index.ts': defaultSource,
        'packages/app/tsconfig.json': json({
          compilerOptions: compositeCompilerOptions({
            outDir: './lib',
            tsBuildInfoFile: './.tsbuild/app.tsbuildinfo',
          }),
          include: ['src/**/*.ts'],
          references: [{ path: '../dep' }],
        }),
        'packages/dep/src/index.ts': 'export const dep = 1;\n',
        'packages/dep/tsconfig.json': json({
          compilerOptions: {
            outDir: './lib',
            rootDir: './src',
            target: 'ES2022',
          },
          include: ['src/**/*.ts'],
        }),
      },
      {
        checkers: {
          auto: { exclude: ['packages/dep/tsconfig.json'] },
          tsc: { include: ['packages/app/tsconfig.json'] },
        },
      },
    );

    const originalApp = await fixture.readJson<{ compilerOptions: unknown }>(
      'packages/app/tsconfig.json',
    );
    const result = await runMigration(config);
    const app = await fixture.readJson<{
      compilerOptions?: Record<string, unknown>;
      liminaOptions?: { outputs?: Record<string, unknown> };
      references?: unknown;
    }>('packages/app/tsconfig.json');
    const dependency = await fixture.readJson('packages/dep/tsconfig.json');

    expect(result.checkerEntryCount).toBe(1);
    expect(result.recursiveReferenceCount).toBe(0);
    expect(result.modifiedFiles).toHaveLength(2);
    expect(app.references).toBeUndefined();
    expect(app.compilerOptions).toEqual(originalApp.compilerOptions);
    expect(app.liminaOptions?.outputs).toBeUndefined();
    expect(dependency).toHaveProperty('$schema', nestedPackageSchemaPath);
  });

  it('normalizes activated sources independently of checker entry exclusions', async () => {
    const { config, fixture } = await createCommittedFixture(
      {
        'packages/pkg/src/index.ts': defaultSource,
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            outDir: './dist',
            rootDir: './src',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/skip/src/index.ts': defaultSource,
        'packages/skip/tsconfig.json': json({
          compilerOptions: { outDir: './dist' },
          include: ['src/**/*.ts'],
        }),
      },
      { checkers: { auto: { exclude: ['packages/skip/**'] } } },
    );

    const result = await runMigration(config);
    expect(result.checkerEntryCount).toBe(1);
    expect(result.modifiedFiles).toHaveLength(2);
    await expect(
      fixture.readJson('packages/pkg/tsconfig.json'),
    ).resolves.toHaveProperty('$schema', nestedPackageSchemaPath);
    await expect(
      fixture.readJson('packages/skip/tsconfig.json'),
    ).resolves.toHaveProperty('$schema', nestedPackageSchemaPath);
  });

  it('requires scope authorization before a non-interactive defaults migration', async () => {
    const fixture = await createFixture();
    const previousCwd = process.cwd();
    const previousExitCode = process.exitCode;

    try {
      await rm(path.join(fixture.rootDir, 'limina.config.mjs'));
      process.chdir(fixture.rootDir);
      const cli = createMigrationCli();
      cli.parse(['node', 'limina-migrate'], { run: false });

      await expect(cli.runMatchedCommand()).rejects.toThrow(
        'Migration scope confirmation requires a TTY.',
      );
    } finally {
      process.chdir(previousCwd);
      process.exitCode = previousExitCode;
    }
  });
});

describe('ambiguous JSONC migration', () => {
  it.each([
    '"compilerOptions":{"outDir":"old","outDir":"dist"}',
    '"compilerOptions":{"outDir":"old"},"compilerOptions":{"outDir":"dist"}',
    '"compilerOptions":{"outDir":"dist"},"liminaOptions":{"outputs":{},"outputs":{}}',
    '"compilerOptions":{"outDir":"dist"},"liminaOptions":{"outputs":{"outDir":"old","outDir":"prior"}}',
    '"$schema":"first","$schema":"second","compilerOptions":{"noEmit":true}',
  ])(
    'preserves an ambiguous target while migrating independent configs for %s',
    async (properties) => {
      const good =
        '{"compilerOptions":{"outDir":"dist"},"files":["index.ts"]}\n';
      const bad = `{${properties},"files":["index.ts"]}\n`;
      const { config, fixture } = await createCommittedFixture(
        {
          'a/index.ts': 'export {};',
          'a/tsconfig.json': good,
          'z/index.ts': 'export {};',
          'z/tsconfig.json': bad,
        },
        {},
      );

      await expect(runMigration(config)).resolves.toMatchObject({
        inputConsumable: false,
        modifiedFiles: [fixture.path('a/tsconfig.json')],
      });
      expect(await fixture.readText('a/tsconfig.json')).not.toBe(good);
      expect(await fixture.readText('z/tsconfig.json')).toBe(bad);
      await expectNoTransactions(fixture.rootDir);
      const gitDiff = await execFileAsync('git', ['diff', '--name-only'], {
        cwd: fixture.rootDir,
      });
      expect(gitDiff.stdout).toBe('a/tsconfig.json\n');
    },
  );

  it('keeps CRLF, comments and unrelated repeated fields and remains idempotent', async () => {
    const original =
      '{\r\n  // Keep this comment\r\n  "compilerOptions": { "strict": false, "strict": true, "outDir": "dist" },\r\n  "files": ["index.ts"],\r\n}\r\n';
    const { config, fixture } = await createCommittedFixture(
      { 'index.ts': 'export {};', 'tsconfig.json': original },
      {},
    );

    await runMigration(config);
    const once = await fixture.readText('tsconfig.json');
    expect(once).toContain('// Keep this comment\r\n');
    expect(once.replaceAll('\r\n', '')).not.toContain('\n');
    expect(parse(once)).toMatchObject({
      compilerOptions: { strict: true },
      liminaOptions: { outputs: { outDir: './dist' } },
    });
    await runMigration(config, { confirmDirtyWorkspace: async () => true });
    expect(await fixture.readText('tsconfig.json')).toBe(once);
  });
});

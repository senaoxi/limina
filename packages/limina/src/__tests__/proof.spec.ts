import { type LiminaConfig, loadConfig } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { randomUUID } from 'node:crypto';
import { rm, symlink } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { LIMINA_CHECK_ISSUE_CODES as codes } from '../check-reporting/codes';
import { isRunProofCheck } from '../commands/proof';
import { LiminaPreflightManager } from '../preflight';
import type { ProofFinding } from '../proof/findings';
import { isRunProofCheckImpl } from '../proof/runner';
import {
  stringifyConfig,
  withTemporaryDirectory,
  writeFiles,
} from './helpers/fixture-files';
import { filesConfig, withFixture } from './helpers/generated-graph-fixture';
import {
  createFixturePathResolver,
  toPortableRelativePath,
} from './helpers/path';

const compilerOptions = {
  module: 'ESNext',
  moduleResolution: 'bundler',
  types: [],
  target: 'ES2023',
};
const project = (include: string[], extra: object = {}) =>
  stringifyConfig({
    compilerOptions: { ...compilerOptions, ...extra },
    include,
  });
const solution = (...paths: string[]) =>
  stringifyConfig({ files: [], references: paths.map((path) => ({ path })) });
const packageJson = stringifyConfig({ name: 'app', private: true });
const code = 'export const x = 1;\n';
const exception = { reason: 'external fixture' };
const ancestry = { proof: { requireAncestorEntry: true } };

async function run(root: string, options: LiminaConfig = {}) {
  const configPath = `limina-${randomUUID()}.config.mjs`;
  await writeFiles(root, {
    [configPath]: `export default ${stringifyConfig(options)}`,
  });
  const config = await loadConfig({ command: 'proof', cwd: root, configPath });
  const findings: ProofFinding[] = [];
  const preflight = new LiminaPreflightManager({ config });
  const graph = vi.spyOn(preflight, 'ensureGeneratedGraph');
  try {
    let count = 0;
    const isPassed = await isRunProofCheckImpl(config, {
      preflight,
      deferSnapshot: true,
      findingSink: findings,
      logSuccess: false,
      report: { defer: true },
      onStats(stats) {
        count = stats.total;
      },
    });
    expect(graph).not.toHaveBeenCalled();
    const gaps = findings
      .filter((f) => f.code === codes.proofUncoveredSourceFile)
      .map((f) => toPortableRelativePath(root, f.facts.sourcePath))
      .sort(compareCodeUnits);
    return { passed: isPassed, findings, count, gaps };
  } finally {
    preflight.dispose();
  }
}

function fixture(
  files: Record<string, string>,
  check: (root: string) => Promise<void>,
) {
  return withTemporaryDirectory('limina-direct-proof-', async (root) => {
    await writeFiles(root, {
      'package.json': packageJson,
      'tsconfig.json': project(['src/**/*.ts']),
      'src/a.ts': code,
      ...files,
    });
    await check(root);
  });
}

describe.each(['Proof', 'Graph'])('%s direct Checker inputs', (task) => {
  it('rejects a Vue root assigned to Svelte even when Vue is active', async () => {
    const checkers = {
      'svelte-check': { include: ['app/svelte/tsconfig.json'] },
      'vue-tsc': { include: ['app/vue/tsconfig.json'] },
    };
    const options = { ...compilerOptions, noLib: true };
    const svelte = ['../src/index.ts', '../src/Main.svelte'];
    const vue = ['../src/Own.vue'];
    const other = '../src/Other.vue';
    await withFixture(
      {
        'app/tsconfig.json': solution('svelte', 'vue'),
        'app/svelte/tsconfig.json': filesConfig([...svelte, other], options),
        'app/vue/tsconfig.json': filesConfig(vue, options),
        'app/src/index.ts': code,
        'app/src/Main.svelte': '<p>Main</p>',
        'app/src/Own.vue': '<template>Own</template>',
        'app/src/Other.vue': '<template>Other</template>',
      },
      async ({ rootDir, prepare, path }) => {
        const proof = () => run(rootDir, { regions: { checkers } });
        const invalid = task === 'Proof' ? proof() : prepare(checkers);
        await expect(invalid).rejects.toThrow('Other.vue');
        await expect(invalid).rejects.toThrow('svelte-check');

        await writeFiles(rootDir, {
          'app/svelte/tsconfig.json': filesConfig(svelte, options),
          'app/vue/tsconfig.json': filesConfig([...vue, other], options),
        });
        if (task === 'Proof') {
          expect(await proof()).toMatchObject({ passed: true, count: 4 });
        } else {
          const graph = await prepare(checkers);
          expect(
            graph.governedSources
              .get('vue-tsc')
              ?.get(path('app/vue/tsconfig.json'))?.ownedFileNames,
          ).toContain(path('app/src/Other.vue'));
        }
      },
    );
  });

  it.each([
    ['vue-tsc', 'disabled.js', { allowJs: false }],
    ['vue-tsc', 'disabled.json', { resolveJsonModule: false }],
    ['tsc', 'disabled.js', { allowJs: false }],
    ['tsc', 'disabled.json', { resolveJsonModule: false }],
    ['tsc', 'missing.ts', {}],
  ] as const)('rejects %s direct input %s', async (checker, file, options) => {
    const checkers = { [checker]: { include: ['app/tsconfig.json'] } };
    await withFixture(
      {
        'app/package.json': packageJson,
        'app/tsconfig.json': filesConfig(['index.ts', file], {
          ...compilerOptions,
          ...options,
          noLib: true,
        }),
        'app/index.ts': code,
        'app/disabled.js': code,
        'app/disabled.json': '{}',
      },
      async ({ rootDir, prepare }) => {
        const invalid =
          task === 'Proof'
            ? run(rootDir, { regions: { checkers } })
            : prepare(checkers);
        await expect(invalid).rejects.toThrow(file);
        await expect(invalid).rejects.toThrow(
          checker === 'tsc' ? /\btsc\b/i : checker,
        );
      },
    );
  });
});

describe('Checker coverage and entry ancestry', () => {
  it('keeps Vue roots enabled by checkJs and bundled module resolution', async () => {
    const checkers = { 'vue-tsc': { include: ['app/tsconfig.json'] } };
    await withFixture(
      {
        'app/package.json': packageJson,
        'app/tsconfig.json': filesConfig(
          ['index.ts', 'helper.js', 'data.json'],
          {
            ...compilerOptions,
            checkJs: true,
            noLib: true,
          },
        ),
        'app/index.ts': code,
        'app/helper.js': code,
        'app/data.json': '{}',
      },
      async ({ rootDir, prepare, path }) => {
        expect(await run(rootDir, { regions: { checkers } })).toMatchObject({
          passed: true,
          count: 1,
        });
        const graph = await prepare(checkers);
        expect(
          graph.governedSources.get('vue-tsc')?.get(path('app/tsconfig.json'))
            ?.ownedFileNames,
        ).toEqual(
          expect.arrayContaining([
            path('app/helper.js'),
            path('app/data.json'),
          ]),
        );
      },
    );
  });

  it('counts compound declaration suffixes once and excludes non-required extensions', async () => {
    const files = [
      'a.ts',
      'b.tsx',
      'c.d.ts',
      'd.mts',
      'e.d.mts',
      'f.cts',
      'g.d.cts',
    ].map((file) => `missing/${file}`);
    await fixture(
      Object.fromEntries(
        [
          ...files,
          'other.js',
          'other.json',
          'other.svelte',
          'other.astro',
          'other.vue',
        ].map((file) => [file, code]),
      ),
      async (root) => {
        expect(await run(root)).toMatchObject({
          passed: false,
          gaps: files,
          count: 8,
        });
      },
    );
  });

  it('limits exceptions to gaps and treats bracketed literal paths distinctly from globs', async () => {
    await fixture(
      {
        'routes/[id].ts': code,
        'routes/d.ts': code,
        'other/nested/x.mts': code,
      },
      async (root) => {
        const allowlist = [
          { file: 'routes/[id].ts', ...exception },
          { glob: 'other/**/*.mts', ...exception },
          { file: 'src/a.ts', ...exception },
          { glob: 'unused/**/*.ts', ...exception },
        ];
        expect((await run(root, { proof: { allowlist } })).gaps).toEqual([
          'routes/d.ts',
        ]);
        expect(
          await run(root, {
            proof: {
              allowlist: [
                ...allowlist,
                { glob: 'routes/**/*.ts', ...exception },
              ],
            },
          }),
        ).toMatchObject({ passed: true, count: 4 });
      },
    );
  });

  it('reports a transitive import that no project includes, without resolving dependencies', async () => {
    await fixture(
      {
        'src/a.ts': 'import "../other"; import "missing";',
        'other.ts': code,
        '.gitignore': 'other.ts\n',
      },
      async (root) => {
        expect((await run(root)).gaps).toEqual(['other.ts']);
        await writeFiles(root, {
          'tsconfig.json': project(['src/**/*.ts', 'other.ts']),
        });
        expect((await run(root)).passed).toBe(true);
      },
    );
  });

  it('honors output roots and structural cuts without excluding unrelated directories', async () => {
    await fixture(
      {
        'tsconfig.json': stringifyConfig({
          compilerOptions,
          include: ['src/*.ts'],
          liminaOptions: { outputs: { outDir: 'dist' } },
        }),
        'dist/out.d.ts': code,
        'nested/dist/missed.ts': code,
        'bower_components/hidden.ts': code,
        'nested/jspm_packages/out.ts': code,
        'node_modules/dependency/x.ts': code,
        '.git/out.ts': code,
        '.limina/build.d.ts': code,
        '.cache/ignored.ts': code,
      },
      async (root) =>
        expect((await run(root)).gaps).toEqual(['nested/dist/missed.ts']),
    );
  });

  it.each([
    [{ files: ['../product/manual.ts'] }, 'product/manual.ts'],
    [{ include: ['../product/**/*.ts'] }, 'product/manual.ts'],
    [{ files: ['../alias/manual.ts'] }, 'alias/manual.ts'],
  ])(
    'rejects direct inputs inside a sibling project output directory (%o)',
    async (roots, file) => {
      await fixture(
        {
          'producer/tsconfig.json': stringifyConfig({
            compilerOptions,
            files: ['index.ts'],
            liminaOptions: { outputs: { outDir: '../product' } },
          }),
          'producer/index.ts': code,
          'tools/tsconfig.json': stringifyConfig({ compilerOptions, ...roots }),
          'product/manual.ts': code,
        },
        async (root) => {
          const resolve = createFixturePathResolver(root);
          await symlink(resolve('product'), resolve('alias'), 'junction');
          await expect(run(root)).rejects.toMatchObject({
            issues: [
              expect.objectContaining({
                code: codes.graphSourcePackageScopeMismatch,
                fix: expect.stringContaining('files'),
                detailLines: expect.arrayContaining([
                  '  config: tools/tsconfig.json',
                  `  file: ${file}`,
                  '  output directory: product',
                  '  declared by: producer/tsconfig.json',
                ]),
              }),
            ],
          });
          await writeFiles(root, {
            'tools/tsconfig.json': project(['src/*.ts']),
            'tools/src/tool.ts': code,
          });
          expect(await run(root)).toMatchObject({ passed: true, count: 3 });
        },
      );
    },
  );

  it('discovers unselected files next to a reachable hidden config and respects cache cuts', async () => {
    await fixture(
      {
        'docs/.vitepress/tsconfig.json': project(['theme.ts']),
        'docs/.vitepress/theme.ts': code,
        'docs/.vitepress/missed.ts': code,
        'docs/.vitepress/cache/output.ts': code,
        'docs/.vitepress/dist/output.d.ts': code,
        'docs/.other/tsconfig.json': project(['none.ts']),
        'docs/.other/hidden.ts': code,
      },
      async (root) => {
        expect((await run(root)).gaps).toEqual([]);
        const named = {
          regions: {
            checkers: { tsc: { include: ['docs/.vitepress/tsconfig.json'] } },
          },
        };
        expect((await run(root, named)).gaps).toEqual([
          'docs/.vitepress/missed.ts',
        ]);
        await writeFiles(root, {
          'tsconfig.json': solution('docs/.vitepress', './tsconfig.app.json'),
          'tsconfig.app.json': project(['src/*.ts']),
        });
        expect((await run(root)).gaps).toEqual(['docs/.vitepress/missed.ts']);
      },
    );
  });

  it('starts from activated hidden packages and prunes excluded packages and nested scopes', async () => {
    await fixture(
      {
        'pnpm-workspace.yaml': 'packages:\n  - ".apps/*"\n  - "tools/*"\n',
        '.apps/app/package.json': stringifyConfig({ name: 'hidden' }),
        '.apps/app/missing.ts': code,
        'tools/skip/package.json': stringifyConfig({ name: 'skip' }),
        'tools/skip/x.ts': code,
        'local/package.json': '{}',
        'local/excluded.ts': code,
      },
      async (root) => {
        const regions = {
          scope: {
            exclude: [
              {
                kind: 'workspace-package' as const,
                include: ['tools/skip'],
                reason: 'outside',
              },
            ],
          },
        };
        expect((await run(root, { regions })).gaps).toEqual([
          '.apps/app/missing.ts',
        ]);
      },
    );
  });

  it('does not traverse directory links out of the activated package', async () => {
    await fixture({}, async (root) => {
      await withTemporaryDirectory('limina-outside-', async (other) => {
        await writeFiles(other, { 'missed.ts': code });
        await symlink(
          other,
          createFixturePathResolver(root)('alias'),
          'junction',
        );
        expect((await run(root)).passed).toBe(true);
      });
    });
  });

  it('requires a single associated entry over all direct inputs, including JS and declarations', async () => {
    await fixture(
      {
        'tsconfig.json': solution('app'),
        'app/tsconfig.json': solution('./tsconfig.web.json'),
        'app/tsconfig.web.json': project(
          ['src/*.ts', '../shared/*.js', '../src/*.ts'],
          { allowJs: true },
        ),
        'app/src/inner.ts': code,
        'shared/tool.js': code,
        'shared/other.jsx': code,
      },
      async (root) => {
        const file = createFixturePathResolver(root);
        expect(await run(root, ancestry)).toMatchObject({
          passed: true,
          count: 3,
        });
        await rm(file('tsconfig.json'));
        expect(await run(root)).toMatchObject({ passed: true, count: 2 });
        const result = await run(root, {
          proof: {
            ...ancestry.proof,
            allowlist: [{ glob: '**/*', ...exception }],
          },
        });
        expect(result.findings).toMatchObject([
          {
            code: codes.proofAncestorEntryMissing,
            facts: {
              commonDirectory: file('.'),
              entries: [file('app/tsconfig.json')],
            },
          },
        ]);
        await writeFiles(root, {
          'app/tsconfig.web.json': project(['src/*.ts', '../shared/*.d.ts']),
          'shared/globals.d.ts': 'export type T = number;',
        });
        await rm(file('src/a.ts'));
        expect(
          (await run(root, ancestry)).findings.map((item) => item.code),
        ).toEqual([codes.proofAncestorEntryMissing]);
      },
    );
  });

  it('cannot join two partial entries, and ignores a nearer unrelated config', async () => {
    await fixture(
      {
        'tsconfig.json': solution('src', 'test'),
        'src/tsconfig.json': solution('../tsconfig.web.json'),
        'test/tsconfig.json': solution('../tsconfig.web.json'),
        'tsconfig.web.json': project(['src/*.ts', 'test/*.ts']),
        'test/b.ts': code,
      },
      async (root) => {
        expect((await run(root, ancestry)).passed).toBe(true);
        await rm(createFixturePathResolver(root)('tsconfig.json'));
        expect(
          (await run(root, ancestry)).findings.map((item) => item.code),
        ).toEqual([codes.proofAncestorEntryMissing]);
        await writeFiles(root, {
          'tsconfig.json': solution('./tsconfig.web.json'),
          'src/tsconfig.json': project(['other/*.ts']),
          'src/other/only.ts': code,
        });
        expect((await run(root, ancestry)).passed).toBe(true);
      },
    );
  });

  it('does not treat a sibling path prefix as an ancestor or use an unrelated solution', async () => {
    await fixture(
      {
        'app/tsconfig.json': project(['../app-other/*.ts']),
        'app-other/x.ts': code,
      },
      async (root) => {
        expect(
          (await run(root, ancestry)).findings.map((item) => item.code),
        ).toEqual([codes.proofAncestorEntryMissing]);
      },
    );
  });

  it('rejects duplicate implementations in Core, including allowJs, and emits a durable graph issue', async () => {
    await fixture(
      {
        'tsconfig.json': solution('./tsconfig.a.json', './tsconfig.b.json'),
        'tsconfig.a.json': project(['src/*.ts', 'src/*.js'], { allowJs: true }),
        'tsconfig.b.json': project(['src/*.js'], { allowJs: true }),
        'src/shared.js': code,
        'limina.config.mjs': 'export default {};',
      },
      async (root) => {
        const config = await loadConfig({ command: 'proof', cwd: root });
        await expect(
          isRunProofCheck(config, {
            deferSnapshot: true,
            report: { defer: true },
          }),
        ).rejects.toMatchObject({
          issues: [
            expect.objectContaining({ code: codes.graphDuplicateSourceOwner }),
          ],
        });
      },
    );
  });

  it('resolves shared declarations only through a valid declaration context', async () => {
    await fixture(
      {
        'tsconfig.json': solution('./tsconfig.a.json', './tsconfig.b.json'),
        'tsconfig.a.json': project(['src/*.ts']),
        'tsconfig.b.json': project(['src/*.d.ts']),
        'src/common.d.ts': 'export type T = string;',
      },
      async (root) => {
        await expect(run(root)).rejects.toThrow(/declarationContexts/);
        await writeFiles(root, {
          'tsconfig.b.json': stringifyConfig({
            compilerOptions,
            include: ['src/*.d.ts'],
            liminaOptions: {
              declarationContexts: [
                { file: './src/common.d.ts', config: './tsconfig.a.json' },
              ],
            },
          }),
        });
        expect((await run(root)).passed).toBe(true);
      },
    );
  });
});

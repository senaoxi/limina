import {
  createImportAnalysisContext,
  type ImportResolveContextFields,
} from '#core/import-analysis/runner';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { classifyImportRuntime } from '../core/import-analysis/runtime-evidence';
import { withAnalysisProfileMetrics } from '../preflight/profile-metrics';
import {
  createFixtureWriter,
  withTemporaryDirectory,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createTestMetricsRecorder, metricCount } from './helpers/metrics';
import { toPortablePath } from './helpers/path';

describe('module resolution profiling instrumentation', () => {
  it('keeps outer-index, native TS cache, and Oxc factory counters distinct', async () => {
    await withTemporaryDirectory(
      'limina-resolution-metrics-',
      async (rootDirectory) => {
        const write = createFixtureWriter(rootDirectory);
        const configPath = await write(
          'tsconfig.json',
          JSON.stringify({ compilerOptions: {} }),
        );
        const containingFile = await write(
          'src/index.ts',
          "import './target';\n",
        );
        const targetPath = await write(
          'src/target.ts',
          'export const target = true;\n',
        );
        const metrics = createTestMetricsRecorder();
        const observer = new AnalysisObserver('resolver', performance.now());
        const context = runWithProfile(observer, () =>
          createImportAnalysisContext({
            metrics: withAnalysisProfileMetrics({
              config: withFixtureGovernanceRoot({
                configPath,
                rootDir: rootDirectory,
              }),
              metrics,
            }).metrics,
          }),
        );
        const compilerOptions: ts.CompilerOptions = {};
        const resolverContext = {
          checkerPresets: ['tsc', 'tsgo'],
          configPath,
          extensions: ['.ts'],
          resolverConfigPath: configPath,
        } satisfies Parameters<typeof context.resolveTypeScriptImport>[3];

        expect(
          context.resolveTypeScriptImport(
            'missing-module',
            containingFile,
            compilerOptions,
            resolverContext,
          ),
        ).toBeNull();
        expect(
          context.resolveOxcImport(
            'missing-module',
            containingFile,
            compilerOptions,
            resolverContext,
          ),
        ).toBeNull();
        expect(
          context.resolveOxcImport(
            'missing-module',
            containingFile,
            compilerOptions,
            resolverContext,
          ),
        ).toBeNull();

        for (let request = 0; request < 2; request += 1) {
          expect(
            context.resolveInternalImport(
              './target',
              containingFile,
              compilerOptions,
              resolverContext,
            ),
          ).toBe(toPortablePath(targetPath));
        }

        const snapshot = metrics.snapshot();
        expect(metricCount(snapshot, 'module-resolution-request')).toBe(5);
        expect(metricCount(snapshot, 'module-resolution-index-miss')).toBe(3);
        expect(metricCount(snapshot, 'module-resolution-index-hit')).toBe(2);
        expect(metricCount(snapshot, 'typescript-resolution')).toBe(1);
        expect(
          metricCount(snapshot, 'typescript-module-resolution-cache-miss'),
        ).toBe(1);
        expect(
          metricCount(snapshot, 'typescript-module-resolution-cache-hit'),
        ).toBe(0);
        expect(metricCount(snapshot, 'oxc-resolution')).toBe(1);
        expect(metricCount(snapshot, 'oxc-resolver-factory-create')).toBe(1);
        expect(metricCount(snapshot, 'oxc-resolver-factory-hit')).toBe(0);

        expect(metricCount(snapshot, 'internal-import-resolution')).toBe(2);
        expect(metricCount(snapshot, 'import-resolution-cache-miss')).toBe(1);
        expect(metricCount(snapshot, 'import-resolution-cache-hit')).toBe(1);
        const counters = Object.fromEntries(
          observer.snapshot().metrics.map(({ key, value }) => [key, value]),
        );
        expect(counters).toMatchObject({
          'module-resolution-request.typescript.calls': 1,
          'module-resolution-request.oxc.calls': 2,
          'module-resolution-request.internal-import.calls': 2,
          'module-resolution-index-miss.typescript.calls': 1,
          'module-resolution-index-hit.oxc.calls': 1,
          'module-resolution-index-hit.internal-import.calls': 1,
          'typescript-resolution.calls': 1,
          'typescript-resolution.directory-cache-miss.calls': 1,
          'oxc-resolution.calls': 1,
          'oxc-resolver-factory-create.calls': 1,
        });
      },
    );
  });

  it('reuses one native TypeScript cache within a conservative resolver identity', async () => {
    await withTemporaryDirectory(
      'limina-ts-cache-metrics-',
      async (rootDirectory) => {
        const write = createFixtureWriter(rootDirectory);
        const configPath = await write(
          'tsconfig.json',
          JSON.stringify({ compilerOptions: {} }),
        );
        const containingFile = await write(
          'src/index.ts',
          "import './target';\n",
        );
        const sibling = await write('src/sibling.ts', "import './target';\n");
        await write('src/target.ts', 'export const target = true;\n');
        const metrics = createTestMetricsRecorder();
        const context = createImportAnalysisContext({ metrics });
        const compilerOptions: ts.CompilerOptions = {
          moduleResolution: ts.ModuleResolutionKind.Node10,
        };
        const resolverContext = {
          checkerPresets: [],
          configPath,
          extensions: ['.ts'],
          resolverConfigPath: configPath,
        };

        const first = context.resolveTypeScriptImport(
          './target',
          containingFile,
          compilerOptions,
          resolverContext,
        );
        const second = context.resolveTypeScriptImport(
          './target',
          sibling,
          compilerOptions,
          resolverContext,
        );
        const repeated = context.resolveTypeScriptImport(
          './target',
          containingFile,
          compilerOptions,
          resolverContext,
        );

        expect(second).toEqual(first);
        expect(repeated).toEqual(first);
        const snapshot = metrics.snapshot();
        expect(metricCount(snapshot, 'typescript-resolution')).toBe(2);
        expect(
          metricCount(snapshot, 'typescript-module-resolution-cache-miss'),
        ).toBe(1);
        expect(
          metricCount(snapshot, 'typescript-module-resolution-cache-hit'),
        ).toBe(1);
        expect(metricCount(snapshot, 'module-resolution-request')).toBe(3);
        expect(metricCount(snapshot, 'module-resolution-index-miss')).toBe(2);
        expect(metricCount(snapshot, 'module-resolution-index-hit')).toBe(1);
      },
    );
  });

  it('keeps config, compiler option, and extension cache identities separate', async () => {
    await withTemporaryDirectory(
      'limina-ts-cache-identity-',
      async (rootDirectory) => {
        const write = createFixtureWriter(rootDirectory);
        const configPathA = await write(
          'configs/a.json',
          JSON.stringify({ compilerOptions: {} }),
        );
        const configPathB = await write(
          'configs/b.json',
          JSON.stringify({ compilerOptions: {} }),
        );
        const containingFile = await write(
          'src/index.ts',
          "import './target';\n",
        );
        await write('src/target.ts', 'export const target = true;\n');
        const metrics = createTestMetricsRecorder();
        const context = createImportAnalysisContext({ metrics });
        const baseOptions: ts.CompilerOptions = {
          moduleResolution: ts.ModuleResolutionKind.Node10,
        };
        const baseContext = {
          checkerPresets: [],
          configPath: configPathA,
          extensions: ['.ts'],
          resolverConfigPath: configPathA,
        };
        const requests: [ts.CompilerOptions, ImportResolveContextFields][] = [
          [baseOptions, baseContext],
          [
            baseOptions,
            {
              ...baseContext,
              configPath: configPathB,
              resolverConfigPath: configPathB,
            },
          ],
          [{ ...baseOptions, preserveSymlinks: true }, baseContext],
          [baseOptions, { ...baseContext, extensions: ['.ts', '.vue'] }],
          [baseOptions, baseContext],
        ];

        for (const [compilerOptions, resolverContext] of requests) {
          expect(
            context.resolveTypeScriptImport(
              './target',
              containingFile,
              compilerOptions,
              resolverContext,
            )?.resolvedBy,
          ).toBe('typescript');
        }

        const snapshot = metrics.snapshot();
        expect(
          metricCount(snapshot, 'typescript-module-resolution-cache-miss'),
        ).toBe(4);
        expect(
          metricCount(snapshot, 'typescript-module-resolution-cache-hit'),
        ).toBe(0);
        expect(metricCount(snapshot, 'module-resolution-index-miss')).toBe(4);
        expect(metricCount(snapshot, 'module-resolution-index-hit')).toBe(1);
      },
    );
  });

  it('does not share native TypeScript caches across analysis generations', async () => {
    await withTemporaryDirectory(
      'limina-ts-cache-generation-',
      async (rootDirectory) => {
        const write = createFixtureWriter(rootDirectory);
        const configPath = await write(
          'tsconfig.json',
          JSON.stringify({ compilerOptions: {} }),
        );
        const containingFile = await write(
          'src/index.ts',
          "import './target';\n",
        );
        await write('src/target.ts', 'export const target = true;\n');
        const metrics = createTestMetricsRecorder();
        const compilerOptions: ts.CompilerOptions = {};
        const resolverContext = {
          checkerPresets: [],
          configPath,
          extensions: ['.ts'],
          resolverConfigPath: configPath,
        };

        const first = createImportAnalysisContext({ metrics });
        const second = createImportAnalysisContext({ metrics });
        const firstResult = first.resolveTypeScriptImport(
          './target',
          containingFile,
          compilerOptions,
          resolverContext,
        );
        const secondResult = second.resolveTypeScriptImport(
          './target',
          containingFile,
          compilerOptions,
          resolverContext,
        );

        expect(secondResult).toEqual(firstResult);
        const snapshot = metrics.snapshot();
        expect(
          metricCount(snapshot, 'typescript-module-resolution-cache-miss'),
        ).toBe(2);
        expect(
          metricCount(snapshot, 'typescript-module-resolution-cache-hit'),
        ).toBe(0);
      },
    );
  });
});

it.each([
  ['./target', 'target.ts'],
  ['./target.fixtures', 'target.fixtures.ts'],
  ['missing.package', undefined],
] as const)(
  'classifies %s without starting a native Program',
  async (specifier, target) => {
    await withTemporaryDirectory(
      'limina-classification-',
      async (rootDirectory) => {
        const write = createFixtureWriter(rootDirectory);
        const configPath = await write('tsconfig.json', '{}\n');
        const indexPath = await write(
          'src/index.ts',
          `import '${specifier}';\n`,
        );
        if (target)
          await write(`src/${target}`, 'export const value = true;\n');
        const metrics = createTestMetricsRecorder();
        const analysis = createImportAnalysisContext({
          metrics,
          projectRootDir: rootDirectory,
        });
        try {
          const [record] = analysis.collectImportsFromFile(
            indexPath,
            rootDirectory,
          );
          const result = classifyImportRuntime(
            analysis.resolveCheckerImportEvidence,
            record!,
            {
              checkerPresets: ['tsc'],
              configPath,
              extensions: ['.ts', '.tsx', '.mts', '.cts'],
              options: {
                configFilePath: configPath,
                module: ts.ModuleKind.ESNext,
                moduleResolution: ts.ModuleResolutionKind.Bundler,
                types: [],
              },
              resolverConfigPath: configPath,
            },
          );
          expect(result.classification).toBe('ordinary-module');
          expect(
            metricCount(metrics.snapshot(), 'bounded-program-create'),
          ).toBe(0);
        } finally {
          analysis.dispose?.();
        }
      },
    );
  },
);

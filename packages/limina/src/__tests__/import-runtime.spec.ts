import { createImportAnalysisContext } from '#core/import-analysis/runner';
import type { ProjectInfo } from '#core/import-graph/context';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { classifyImportRuntime } from '../core/import-analysis/runtime-evidence';
import {
  createBoundedTypeScriptSemanticContext,
  createWorkspaceSourceBoundary,
} from '../core/typescript-semantic';
import { createNativeObservationContext } from '../core/typescript-semantic/native-observation-context';
import {
  nativeObservedProgram,
  nativeProgramSource,
} from '../core/typescript-semantic/native-program-api';
import { NativeProgramFrontier } from '../core/typescript-semantic/native-program-frontier';
import { createNativeModuleObligation } from '../core/typescript-semantic/native-program-obligations';
import type { SourceConfigCoverageIndex } from '../domain/analysis/native-coverage';
import { writeFiles } from './helpers/fixture-files';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

async function createFixture(files: Record<string, string>): Promise<{
  cleanup: () => Promise<void>;
  rootDir: string;
  path: (...segments: string[]) => string;
}> {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-import-runtime-'),
  );
  const rootDirectory = realpathSync.native(temporaryDirectory);

  const fixtureFiles = { 'tsconfig.json': '{}\n', ...files };
  await writeFiles(rootDirectory, fixtureFiles);

  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    rootDir: rootDirectory,
    path: createFixturePathResolver(rootDirectory),
  };
}

function createProject(options: {
  fileNames: string[];
  rootDir: string;
  types?: string[];
}): Pick<
  ProjectInfo,
  | 'checkerPresets'
  | 'configPath'
  | 'extensions'
  | 'fileNames'
  | 'options'
  | 'resolverConfigPath'
> {
  const configPath = toPortablePath(
    path.join(options.rootDir, 'tsconfig.json'),
  );

  return {
    checkerPresets: ['tsc'],
    configPath,
    extensions: ['.ts', '.tsx', '.mts', '.cts'],
    fileNames: options.fileNames.map(toPortablePath),
    options: {
      allowArbitraryExtensions: true,
      configFilePath: configPath,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      target: ts.ScriptTarget.ES2023,
      types: options.types ?? [],
    },
    resolverConfigPath: configPath,
  };
}

function createContext(project: ReturnType<typeof createProject>) {
  return createBoundedTypeScriptSemanticContext({
    ...project,
    workspaceSourceBoundary: createWorkspaceSourceBoundary(
      project.fileNames,
      undefined,
      readFixtureSourceCoverage([project.configPath]),
    ),
  });
}

describe.each(['win32', 'posix'] as const)(
  'portable root evidence (%s)',
  (flavor) => {
    it.each([true, false])(
      'keeps root absence distinct from non-root uncertainty (case sensitive: %s)',
      (caseSensitive) => {
        const paths = path[flavor];
        const base =
          flavor === 'win32' ? 'C:/portable-fixture' : '/portable-fixture';
        const key = (file: string) => {
          const portable = toPortablePath(file);
          return caseSensitive ? portable : portable.toLowerCase();
        };
        const files = new Map([
          [
            key(`${base}/src/main.ts`),
            'import { value } from "./provider.js"; void value;',
          ],
          [key(`${base}/src/provider.ts`), 'export const value = 1;'],
        ]);
        const host: ts.CompilerHost = {
          getSourceFile(file, language) {
            const text = files.get(key(file));
            return text === undefined
              ? undefined
              : ts.createSourceFile(file, text, language, true);
          },
          getDefaultLibFileName: () => `${base}/lib.d.ts`,
          writeFile: () => {
            throw new Error('The memory host must not emit files.');
          },
          getCurrentDirectory: () => base,
          getDirectories: () => [],
          fileExists: (file) => files.has(key(file)),
          readFile: (file) => files.get(key(file)),
          directoryExists: (file) =>
            [base, `${base}/src`].some(
              (directory) => key(directory) === key(file),
            ),
          getCanonicalFileName: (file) =>
            caseSensitive ? file : file.toLowerCase(),
          useCaseSensitiveFileNames: () => caseSensitive,
          getNewLine: () => '\n',
        };
        const coverage: SourceConfigCoverageIndex = {
          inputVersion: 'memory',
          configurations: [],
          universe: {
            id: 'memory',
            revision: 'memory',
            scopeFingerprint: 'memory',
            inputVersion: 'memory',
            selectionEvidenceId: 'memory',
            sourceConfigIds: [],
            discovery: 'open',
          },
        };
        for (const hasProviderRoot of [true, false]) {
          const project = createProject({
            rootDir: paths.normalize(base),
            fileNames: [
              paths.join(base, 'src/main.ts'),
              ...(hasProviderRoot ? [paths.join(base, 'src/provider.ts')] : []),
            ],
          });
          expect(project.configPath).toBe(`${base}/tsconfig.json`);
          const program = nativeObservedProgram(
            ts.createProgram({
              rootNames: project.fileNames,
              options: { ...project.options, noLib: true },
              host,
            }),
            ts,
            new Map(),
          );
          const source = program.getSourceFile(`${base}/src/main.ts`)!;
          const literal = nativeProgramSource(source).imports[0]!;
          const mode = program.getModeForUsageLocation(source, literal);
          const raw = program.getResolvedModule(source, literal.text, mode);
          expect(raw?.resolvedModule?.resolvedFileName).toBe(
            `${base}/src/provider.ts`,
          );
          const context = createNativeObservationContext({
            project: {
              ...project,
              workspaceSourceBoundary: createWorkspaceSourceBoundary(
                project.fileNames,
                undefined,
                coverage,
              ),
            },
            coverage,
            epoch: 'memory',
            collectionId: 'memory',
            sourceVersion: 'memory',
            typescriptVersion: ts.version,
            typescriptImplementation: 'installed',
            toolchain: 'memory',
            authority: { phase: 'pending', baseline: 'typescript' },
          });
          const obligation = createNativeModuleObligation({
            compiler: ts,
            context,
            program,
            frontier: new NativeProgramFrontier(
              project.configPath,
              project.fileNames,
              coverage,
            ),
            observation: {
              source,
              literal,
              raw,
              mode,
              role: 'import',
              requestId: 'memory-import',
            },
            references: new Map(),
          });
          if (hasProviderRoot) {
            expect(obligation.existence).toMatchObject({
              state: 'absent',
              proof: {
                ruleOrObservation: 'consumer-root-has-no-cross-unit-obligation',
              },
            });
          } else {
            expect(obligation.existence).toEqual({
              state: 'unknown',
              gapIds: [
                'fixed-root-composite-compilation-scope-not-established',
              ],
            });
          }
        }
      },
    );
  },
);

describe('runtime import classification', () => {
  it.each([
    {
      ambient: true,
      classification: 'ordinary-module',
      runtime: 'unsupported',
      specifier: './foo.ts?raw',
    },
    {
      ambient: false,
      classification: 'ordinary-module',
      runtime: 'unsupported',
      specifier: './foo.ts?unknown',
    },
    {
      ambient: false,
      classification: 'ordinary-module',
      runtime: 'unsupported',
      specifier: './foo.ts#fragment',
    },
    {
      ambient: false,
      classification: 'ordinary-module',
      runtime: 'missing',
      specifier: './foo.js',
    },
    ...['pkg?raw/style.css', '@scope/pkg#part/style.css'].map((specifier) => ({
      ambient: false,
      classification: 'ordinary-module',
      runtime: 'unsupported',
      specifier,
    })),
    {
      ambient: true,
      classification: 'resource',
      runtime: 'file',
      specifier: './style.css',
    },
  ] as const)(
    'hands the complete specifier $specifier to the checker (ambient=$ambient)',
    async ({ ambient, classification, runtime, specifier }) => {
      const fixture = await createFixture({
        ...(ambient && {
          'src/assets.d.ts': [
            "declare module '*?raw' { const value: string; export default value; }",
            "declare module '*.css' { const value: string; export default value; }",
            '',
          ].join('\n'),
        }),
        'src/foo.ts': 'export const value = 1;\n',
        'src/index.ts': `import value from '${specifier}';\nvoid value;\n`,
        'src/style.css': '.root {}\n',
      });
      const indexPath = path.join(fixture.rootDir, 'src/index.ts');
      const fooPath = path.join(fixture.rootDir, 'src/foo.ts');
      const project = createProject({
        fileNames: [
          indexPath,
          fooPath,
          ...(ambient ? [path.join(fixture.rootDir, 'src/assets.d.ts')] : []),
        ],
        rootDir: fixture.rootDir,
      });

      const context = createContext(project);
      const analysis = createImportAnalysisContext({
        projectRootDir: fixture.rootDir,
      });
      try {
        const [record] = context.getImportRecords(indexPath);
        const fact = context.getDependencyFact(record!);
        const evidence = classifyImportRuntime(
          analysis.resolveCheckerImportEvidence,
          record!,
          project,
        );
        expect(evidence.classification).toBe(classification);
        expect(evidence.runtime.kind).toBe(runtime);
        if (specifier === './foo.js') {
          expect(fact.resolution.target?.resolvedFileName).toBe(
            toPortablePath(fooPath),
          );
          expect(fact.referenceRequirement).toBeNull();
          expect(fact.nativeEvidence?.obligation?.existence.state).toBe(
            'absent',
          );
        } else {
          // Neither TypeScript nor Limina turns the specifier into foo.ts.
          expect(fact.resolution.target).toBeNull();
          expect(fact.referenceRequirement).toBeNull();
        }
        if (evidence.runtime.kind === 'missing') {
          expect(evidence.runtime.checkedPath).toBe(
            toPortablePath(path.join(fixture.rootDir, 'src', specifier)),
          );
        }
      } finally {
        context.dispose();
        analysis.dispose?.();
        await fixture.cleanup();
      }
    },
  );

  it('retains the configured vite/client request in the compiler inventory', async () => {
    const fixture = await createFixture({
      'node_modules/vite/client.d.ts': [
        "declare module '*.css' {",
        '  const className: string;',
        '  export default className;',
        '}',
        '',
      ].join('\n'),
      'node_modules/vite/package.json': JSON.stringify({
        name: 'vite',
        version: '1.0.0',
      }),
      'src/index.ts': "import './style.css';\n",
      'src/style.css': '.root {}\n',
    });
    const indexPath = path.join(fixture.rootDir, 'src/index.ts');
    const project = createProject({
      fileNames: [indexPath],
      rootDir: fixture.rootDir,
      types: ['vite/client'],
    });

    const context = createContext(project);
    try {
      expect(context.program.getCompilerOptions().types).toEqual([
        'vite/client',
      ]);
      expect(context.nativeEvidence?.requests).toContainEqual(
        expect.objectContaining({
          channel: 'type-directive',
          specifier: 'vite/client',
        }),
      );
      const oracle = ts.createProgram({
        rootNames: project.fileNames,
        options: project.options,
      });
      expect(
        oracle.getSourceFile(
          path.join(fixture.rootDir, 'node_modules/vite/client.d.ts'),
        ),
      ).toBeDefined();
    } finally {
      context.dispose();
      await fixture.cleanup();
    }
  });

  it.each([
    { cssExists: false, expectedRuntime: 'missing', withAmbient: true },
    { cssExists: true, expectedRuntime: 'file', withAmbient: false },
  ])(
    'keeps runtime $expectedRuntime independent from ambient=$withAmbient',
    async ({ cssExists, expectedRuntime, withAmbient }) => {
      const fixture = await createFixture({
        ...(withAmbient && { 'src/assets.d.ts': "declare module '*.css';\n" }),
        ...(cssExists && { 'src/style.css': '.root {}\n' }),
        'src/index.ts': "import './style.css';\n",
      });
      const indexPath = path.join(fixture.rootDir, 'src/index.ts');
      const ambientPath = path.join(fixture.rootDir, 'src/assets.d.ts');
      const project = createProject({
        fileNames: [indexPath, ...(withAmbient ? [ambientPath] : [])],
        rootDir: fixture.rootDir,
      });

      const context = createContext(project);
      const analysis = createImportAnalysisContext({
        projectRootDir: fixture.rootDir,
      });
      try {
        const [importRecord] = context.getImportRecords(indexPath);
        const evidence = classifyImportRuntime(
          analysis.resolveCheckerImportEvidence,
          importRecord!,
          project,
        );
        expect(evidence.runtime.kind).toBe(expectedRuntime);
      } finally {
        context.dispose();
        analysis.dispose?.();
        await fixture.cleanup();
      }
    },
  );
});

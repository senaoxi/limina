import { parseCheckerProjectConfigForContext } from '#checkers';
import { createImportAnalysisContext } from '#core/import-analysis/runner';
import type { ProjectInfo } from '#core/import-graph/context';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { TypeEvidenceCore } from '../core/type-evidence';
import { isSupportedVueTypeEvidenceVersionTuple } from '../core/type-evidence/vue-provider';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic';
import { VueSemanticContextManager } from '../core/vue-semantic/context';
import {
  observeVueDependency,
  observeVueGraphDependency,
} from '../core/vue-semantic/dependency-observation';
import { prepareVueSemanticDependencies } from '../core/vue-semantic/preparation';
import { resolveVueSemanticImport } from '../core/vue-semantic/resolution';
import {
  type AnalysisMetricAggregate,
  createTestMetricsRecorder,
} from './helpers/metrics';

const requireFromTest = createRequire(import.meta.url);

function metricCount(
  snapshot: readonly AnalysisMetricAggregate[],
  name: AnalysisMetricAggregate['name'],
): number {
  return snapshot
    .filter((metric) => metric.name === name)
    .reduce((total, metric) => total + metric.count, 0);
}

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

async function linkPackage(
  rootDirectory: string,
  packageName: string,
): Promise<void> {
  const manifestPath = requireFromTest.resolve(`${packageName}/package.json`);
  const packageDirectory = path.dirname(manifestPath);
  const targetPath = path.join(
    rootDirectory,
    'node_modules',
    ...packageName.split('/'),
  );

  await mkdir(path.dirname(targetPath), { recursive: true });
  await symlink(packageDirectory, targetPath, 'dir');
}

async function createFixture(files: Record<string, string>): Promise<{
  cleanup: () => Promise<void>;
  rootDir: string;
}> {
  const rootDirectoryTemporaryPath = await mkdtemp(
    path.join(tmpdir(), 'limina-vue-type-evidence-'),
  );
  const rootDirectory = await realpath(rootDirectoryTemporaryPath);

  const fixtureEntries1 = Object.entries({
    'node_modules/vue/package.json':
      '{"name":"vue","version":"3.5.0","types":"index.d.ts"}\n',
    'node_modules/vue/index.d.ts': 'export {};\n',
    'package.json': '{"name":"fixture","private":true}\n',
    ...files,
  });
  for (const [relativePath, text] of fixtureEntries1) {
    await writeText(path.join(rootDirectory, relativePath), text);
  }

  return {
    cleanup: async () => {
      await rm(rootDirectory, { force: true, recursive: true });
    },
    rootDir: rootDirectory,
  };
}

async function linkVueToolchain(rootDirectory: string): Promise<void> {
  await linkPackage(rootDirectory, 'vue-tsc');
}

function createVueProject(
  rootDirectory: string,
): Pick<
  ProjectInfo,
  | 'checkerPresets'
  | 'configPath'
  | 'extensions'
  | 'fileNames'
  | 'options'
  | 'resolverConfigPath'
  | 'vueSemanticIdentity'
> {
  const configPath = path.join(rootDirectory, 'tsconfig.json');
  const parsed = parseCheckerProjectConfigForContext({
    configPath,
    context: {
      checkerPresets: ['vue-tsc'],
      extensions: ['.vue'],
    },
    projectRootDir: rootDirectory,
  });

  return {
    checkerPresets: ['vue-tsc'],
    configPath,
    extensions: parsed.extensions,
    fileNames: parsed.fileNames,
    options: parsed.options,
    resolverConfigPath: configPath,
    vueSemanticIdentity: parsed.vueSemanticIdentity,
  };
}

function tsconfig(types: string[] = []): string {
  return `${JSON.stringify(
    {
      compilerOptions: {
        allowArbitraryExtensions: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        target: 'ES2023',
        types,
      },
      include: ['src/**/*'],
    },
    null,
    2,
  )}\n`;
}

describe('Vue resource type evidence', () => {
  it('accepts supported vue-tsc and TypeScript peer versions regardless of indirect dependency versions', () => {
    expect(
      ['2.4.10', '2.4.11', '2.4.14', '2.4.28', '2.4.29', '2.5.0'].map(
        (volarTypeScript) =>
          isSupportedVueTypeEvidenceVersionTuple({
            languageCore: '2.2.12',
            typeScript: '5.4.5',
            volarTypeScript,
            vueTsc: '2.2.0',
          }),
      ),
    ).toEqual([true, true, true, true, true, true]);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '2.2.12',
        typeScript: '5.9.3',
        volarTypeScript: '2.4.28',
        vueTsc: '2.2.12',
      }),
    ).toBe(true);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '3.2.4',
        typeScript: '6.0.3',
        volarTypeScript: '2.4.27',
        vueTsc: '3.2.4',
      }),
    ).toBe(true);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '3.2.5',
        typeScript: '6.0.3',
        volarTypeScript: '2.4.33',
        vueTsc: '3.2.4',
      }),
    ).toBe(true);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '3.4.1',
        typeScript: '6.0.3',
        volarTypeScript: '2.4.33',
        vueTsc: '3.4.1',
      }),
    ).toBe(true);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '2.1.2',
        typeScript: '5.4.5',
        volarTypeScript: '2.4.1',
        vueTsc: '2.1.2',
      }),
    ).toBe(false);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '3.0.0-alpha.0',
        typeScript: '6.0.3',
        volarTypeScript: '2.4.28',
        vueTsc: '3.0.0-alpha.0',
      }),
    ).toBe(false);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '3.1.8',
        typeScript: '6.0.3',
        volarTypeScript: '2.4.28',
        vueTsc: '3.1.8',
      }),
    ).toBe(false);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '4.0.0-alpha.0',
        typeScript: '6.0.3',
        volarTypeScript: '2.5.0',
        vueTsc: '4.0.0-alpha.0',
      }),
    ).toBe(false);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '4.0.0',
        typeScript: '6.0.3',
        volarTypeScript: '2.5.0',
        vueTsc: '4.0.0',
      }),
    ).toBe(false);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '3.2.4',
        typeScript: '5.10.0',
        volarTypeScript: '2.4.27',
        vueTsc: '3.2.4',
      }),
    ).toBe(false);
    expect(
      isSupportedVueTypeEvidenceVersionTuple({
        languageCore: '3.2.4',
        typeScript: '6.1.0',
        volarTypeScript: '2.4.27',
        vueTsc: '3.2.4',
      }),
    ).toBe(false);
  });

  it('maps script-setup duplicates and query imports to canonical ambient symbols', async () => {
    const fixture = await createFixture({
      'src/App.vue': [
        '<template><div>資源😀</div></template>',
        '<script setup lang="ts">',
        "import './style.css';",
        "import './style.css';",
        "import './data.txt?raw';",
        '</script>',
        '',
      ].join('\r\n'),
      'node_modules/vite/client.d.ts': [
        "declare module '*.css';",
        "declare module '*?raw';",
        '',
      ].join('\n'),
      'node_modules/vite/package.json': '{"name":"vite","version":"1.0.0"}\n',
      'src/data.txt': 'data\n',
      'src/style.css': '.root {}\n',
      'tsconfig.json': tsconfig(['vite/client']),
    });
    try {
      await linkVueToolchain(fixture.rootDir);
      const project = createVueProject(fixture.rootDir);
      const filePath = path.join(fixture.rootDir, 'src/App.vue');
      const metrics = createTestMetricsRecorder();
      const contexts = new VueSemanticContextManager(metrics);
      const context = contexts.acquire(project.vueSemanticIdentity!);
      const preparation = prepareVueSemanticDependencies({
        context,
        filePath,
      });
      expect(preparation.kind).toBe('supported');
      if (preparation.kind === 'unsupported') return;
      expect(
        preparation.facts.every((fact) => fact.typeEvidence === undefined),
      ).toBe(true);
      const mappedFacts = preparation.facts.filter(
        (fact) => fact.provenance === 'strict-source-map',
      );
      const evidence = mappedFacts.map(
        (fact) =>
          observeVueDependency({
            context,
            importRecord: fact.importRecord,
            target: fact.target,
          }).typeEvidence,
      );

      expect(evidence.map((item) => item?.kind)).toEqual([
        'ambient',
        'ambient',
        'ambient',
      ]);
      expect(
        evidence.map((item) =>
          item?.kind === 'ambient' ? item.modulePattern : null,
        ),
      ).toEqual(['*.css', '*.css', '*?raw']);
      const metricSnapshot = metrics.snapshot();
      expect(metricCount(metricSnapshot, 'vue-program-create')).toBe(1);
      expect(metricCount(metricSnapshot, 'typescript-program-create')).toBe(0);
      contexts.dispose();
    } finally {
      await fixture.cleanup();
    }
  });

  it('maps classic script imports through a local ambient declaration', async () => {
    const fixture = await createFixture({
      'src/App.vue': [
        '<script lang="ts">',
        "import './style.css';",
        'export default {};',
        '</script>',
        '',
      ].join('\n'),
      'src/assets.d.ts': "declare module '*.css';\n",
      'src/style.css': '.root {}\n',
      'tsconfig.json': tsconfig(),
    });
    try {
      await linkVueToolchain(fixture.rootDir);
      const project = createVueProject(fixture.rootDir);
      const filePath = path.join(fixture.rootDir, 'src/App.vue');
      const contexts = new VueSemanticContextManager();
      const context = contexts.acquire(project.vueSemanticIdentity!);
      const preparation = prepareVueSemanticDependencies({
        context,
        filePath,
      });
      expect(preparation.kind).toBe('supported');
      if (preparation.kind === 'unsupported') return;
      const mappedFacts = preparation.facts.filter(
        (fact) => fact.provenance === 'strict-source-map',
      );
      expect(mappedFacts).toHaveLength(1);
      const fact = mappedFacts[0]!;
      expect(fact.typeEvidence).toBeUndefined();
      expect(
        observeVueDependency({
          context,
          importRecord: fact.importRecord,
          target: fact.target,
        }).typeEvidence,
      ).toMatchObject({ kind: 'ambient', modulePattern: '*.css' });
      contexts.dispose();
    } finally {
      await fixture.cleanup();
    }
  });

  it('maps native TypeScript imports through the current Vue Language Service Program', async () => {
    const fixture = await createFixture({
      'src/assets.d.ts': "declare module '*.css';\n",
      'src/index.ts': "import './style.css';\n",
      'src/style.css': '.root {}\n',
      'tsconfig.json': tsconfig(),
    });
    let core: TypeEvidenceCore | undefined;

    try {
      await linkVueToolchain(fixture.rootDir);
      const project = createVueProject(fixture.rootDir);
      const filePath = path.join(fixture.rootDir, 'src/index.ts');
      const metrics = createTestMetricsRecorder();
      const contexts = new VueSemanticContextManager(metrics);
      const importAnalysis = createImportAnalysisContext({
        metrics,
        projectRootDir: fixture.rootDir,
        vueSemanticContexts: contexts,
      });
      const [importRecord] = importAnalysis.collectImportsFromFile(
        filePath,
        fixture.rootDir,
      );
      core = new TypeEvidenceCore({
        generation: 0,
        importAnalysis,
        metrics,
        vueSemanticContexts: contexts,
        workspaceSourceBoundaryProvider: (project) =>
          createWorkspaceSourceBoundary(project.fileNames),
      });

      expect(
        core.resolveImportEvidence({
          checkerName: 'vue-tsc',
          importRecord: importRecord!,
          project,
        }).type.kind,
      ).toBe('ambient');
      expect(metricCount(metrics.snapshot(), 'vue-program-create')).toBe(1);
      expect(metricCount(metrics.snapshot(), 'typescript-program-create')).toBe(
        0,
      );
    } finally {
      core?.dispose();
      await fixture.cleanup();
    }
  });

  it('rejects standalone Vue evidence lookup before any plain Program fallback', async () => {
    const fixture = await createFixture({
      'src/App.vue':
        '<script setup lang="ts">import \'./style.css\';</script>\n',
      'src/style.css': '.root {}\n',
      'tsconfig.json': tsconfig(),
    });
    const filePath = path.join(fixture.rootDir, 'src/App.vue');
    const importAnalysis = createImportAnalysisContext({
      projectRootDir: fixture.rootDir,
    });
    try {
      expect(() =>
        importAnalysis.collectImportsFromFile(filePath, fixture.rootDir),
      ).toThrow(
        'Framework source requires project/checker context; use getResolvedImports(file, project).',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it.skipIf(ts.sys.useCaseSensitiveFileNames)(
    'matches case-variant consumer roots for Vue module and path directive obligations',
    async () => {
      const fixture = await createFixture({
        'src/Helper.ts': 'export const value = 1;\n',
        'src/main.ts':
          '/// <reference path="./HELPER.ts" />\nimport { value } from "./helper";\nexport const out = value;\n',
        'src/App.vue':
          '<script setup lang="ts">import { value } from "./helper"; const out = value;</script><template>{{ out }}</template>\n',
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            composite: true,
            declaration: true,
            forceConsistentCasingInFileNames: false,
            module: 'ESNext',
            moduleResolution: 'Bundler',
            target: 'ES2022',
            skipLibCheck: true,
            types: [],
          },
          files: ['src/App.vue', 'src/main.ts', 'src/Helper.ts'],
        }),
      });
      const contexts = new VueSemanticContextManager();
      try {
        await linkVueToolchain(fixture.rootDir);
        const project = createVueProject(fixture.rootDir);
        const context = contexts.acquire(project.vueSemanticIdentity!);
        const importAnalysis = createImportAnalysisContext({
          projectRootDir: fixture.rootDir,
          vueSemanticContexts: contexts,
        });
        const mainPath = path.join(fixture.rootDir, 'src/main.ts');
        const records = importAnalysis.collectImportsFromFile(
          mainPath,
          fixture.rootDir,
        );
        const pathRecord = records.find(
          (record) => record.kind === 'triple-slash-path',
        )!;
        const moduleRecord = records.find(
          (record) => record.specifier === './helper',
        )!;
        const resolved = resolveVueSemanticImport({
          identity: project.vueSemanticIdentity!,
          importRecord: moduleRecord,
          manager: contexts,
        });
        expect(resolved.kind).toBe('resolved');
        if (resolved.kind !== 'resolved') return;
        const target = resolved.resolution;
        expect(target).not.toBeNull();
        expect(
          observeVueDependency({
            context,
            importRecord: moduleRecord,
            target,
          }).compilerMembership,
        ).toBe('covered');
        expect(
          observeVueGraphDependency({
            context,
            importRecord: moduleRecord,
            target,
          }).compilationObligation,
        ).toMatchObject({
          state: 'absent',
          reason: 'consumer-root-has-no-cross-unit-obligation',
        });
        expect(
          observeVueGraphDependency({
            context,
            importRecord: pathRecord,
            target: null,
          }).compilationObligation,
        ).toMatchObject({
          state: 'absent',
          reason: 'compiler-directive-has-no-cross-unit-input',
        });
      } finally {
        contexts.dispose();
        await fixture.cleanup();
      }
    },
  );
});

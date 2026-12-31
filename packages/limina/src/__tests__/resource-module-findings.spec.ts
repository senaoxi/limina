import { rm } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { isRunSourceCheck } from '../commands/source';
import { ResourceFactCollector } from '../core/facts/resource';
import {
  isFinishSourceCheckAnalysis,
  prepareSourceCheck,
} from '../source-check/phases';
import type { SourceCheckIssue } from '../source-check/report';
import { withFixture } from './helpers/generated-graph-fixture';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

async function createResourceFixture(
  files: Record<string, string>,
  roots: string[],
) {
  const fixture = await createSemanticRepairFixture({
    'package.json': '{"name":"fixture","private":true,"type":"module"}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        allowArbitraryExtensions: true,
        noLib: true,
        types: [],
      },
      files: roots,
    }),
    ...files,
  });
  return {
    ...fixture,
    config: withFixtureGovernanceRoot({
      rootDir: fixture.root,
      configPath: fixture.path('limina.config.mjs'),
      regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
      source: { knip: false },
    }),
  };
}

it.each([false, true])(
  'accepts a real declaration companion without requiring root ownership: root=%s',
  async (isRoot) => {
    const fixture = await createResourceFixture(
      {
        'main.ts': "import style from './style.css'; void style;",
        'style.css': '.root {}',
        'style.d.css.ts': 'declare const style: string; export default style;',
      },
      ['main.ts', ...(isRoot ? ['style.d.css.ts'] : [])],
    );
    try {
      const sourceIssues: SourceCheckIssue[] = [];
      await isRunSourceCheck(fixture.config, {
        deferSnapshot: true,
        report: { defer: true },
        sourceIssues,
      });
      expect(sourceIssues).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  },
);

it.each([
  { ambient: false, suffix: '?raw' },
  { ambient: true, suffix: '?raw' },
  { ambient: false, suffix: '?unknown' },
  { ambient: false, suffix: '#fragment' },
  { ambient: false, suffix: '?x/../style.css' },
  { ambient: false, suffix: '#x/../style.css' },
])(
  'never derives a physical resource requirement from ./foo.ts$suffix (ambient=$ambient)',
  async ({ ambient, suffix }) => {
    const fixture = await createResourceFixture(
      {
        'main.ts': `import value from './foo.ts${suffix}'; void value;`,
        'env.d.ts': `declare module '*${suffix}' { const value: string; export default value; }`,
        'foo.ts': 'export const value = 1;',
        'style.css': '.theme {}',
      },
      ['main.ts', ...(ambient ? ['env.d.ts'] : [])],
    );
    try {
      const sourceIssues: SourceCheckIssue[] = [];
      await isRunSourceCheck(fixture.config, {
        deferSnapshot: true,
        report: { defer: true },
        sourceIssues,
      });
      expect(sourceIssues).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  },
);

it('uses the prepared physical fact for Source policy and rereads in a fresh invocation', async () => {
  const fixture = await createResourceFixture(
    {
      'main.ts': "import './theme.css';",
      'theme.css': '.theme {}',
    },
    ['main.ts'],
  );
  const preparedIssues: SourceCheckIssue[] = [];
  const state = await prepareSourceCheck(fixture.config, {
    deferSnapshot: true,
    logSuccess: false,
    report: { defer: true },
    sourceIssues: preparedIssues,
  });
  try {
    await rm(fixture.path('theme.css'));
    await expect(isFinishSourceCheckAnalysis(state)).resolves.toBe(true);
    expect(preparedIssues).toEqual([]);

    const freshIssues: SourceCheckIssue[] = [];
    await expect(
      isRunSourceCheck(fixture.config, {
        deferSnapshot: true,
        report: { defer: true },
        sourceIssues: freshIssues,
      }),
    ).resolves.toBe(false);
    expect(freshIssues).toMatchObject([
      {
        code: LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound,
        facts: {
          checkedPath: fixture.path('theme.css'),
          specifier: './theme.css',
        },
      },
    ]);
  } finally {
    state.preflight.dispose();
    await fixture.cleanup();
  }
});

it('reuses matching runtime facts and queries the Checker only for uncovered occurrences', async () => {
  const fixture = await createResourceFixture(
    { 'main.ts': "import './theme.css';", 'theme.css': '.theme {}' },
    ['main.ts'],
  );
  const state = await prepareSourceCheck(fixture.config, {
    deferSnapshot: true,
    logSuccess: false,
    report: { defer: true },
    sourceIssues: [],
  });
  const collector = new ResourceFactCollector(state.workspaceLookup);
  const resolve = vi.fn(
    state.core.imports.context.resolveCheckerImportEvidence,
  );
  try {
    const { entries, projectFacts } =
      await state.preflight.ensureSourceGovernanceFacts(state.graphRoute);
    expect(entries).toHaveLength(1);
    const { project } = entries[0]!;
    const [item] = projectFacts.get(project.configPath)!.resources.keys();
    expect(item?.evidence.runtime?.classification).toBe('resource');
    const { evidence, importRecord, resolutionMode } = item!;
    for (const [checkerPresets, checkerNames, family, observed, queries] of [
      [['tsc'], ['tsc', 'tsgo'], 'typescript', true, 0],
      [['tsgo'], ['tsc'], 'typescript', true, 0],
      [['tsc'], ['tsc', 'vue-tsc'], 'typescript', true, 1],
      [['tsc'], ['tsc'], 'vue', true, 1],
      [['tsc'], ['tsc'], 'typescript', false, 1],
      [['tsc', 'tsgo'], ['tsc', 'tsgo'], 'typescript', true, 2],
    ] as const) {
      const context = {
        ...evidence.context,
        authority: { ...evidence.context.authority, family },
      };
      const observation = {
        kind: 'resource' as const,
        importRecord,
        resolutionMode,
        evidence: {
          ...evidence,
          context,
          runtime: observed ? evidence.runtime : undefined,
        },
      };
      const input = { ...project, checkerPresets: [...checkerPresets] };
      resolve.mockClear();
      const result = collector.collect({
        project: input,
        checkerNames,
        resolveCheckerImportEvidence: resolve,
        collection: {
          dependencies: [],
          observations: [observation],
          failures: [],
        },
      });
      expect(resolve).toHaveBeenCalledTimes(queries);
      for (const [record, importer, options, request] of resolve.mock.calls) {
        expect(record).toBe(importRecord);
        expect(importer).toBe(importRecord.filePath);
        expect(options).toBe(project.options);
        expect(request).toStrictEqual({
          ...input,
          typeScriptSemanticContext: undefined,
        });
      }
      expect(result.get(observation)).toMatchObject(
        checkerNames.map((checkerName) => ({
          checkerName,
          physical: { kind: 'file', filePath: fixture.path('theme.css') },
        })),
      );
    }
  } finally {
    collector.dispose();
    state.preflight.dispose();
    await fixture.cleanup();
  }
});

it('checks the physical resource imported by a Vue component with an ambient declaration', async () => {
  await withFixture(
    {
      'package.json': JSON.stringify({
        name: 'app',
        private: true,
        dependencies: { vue: '^3.5.0' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          types: [],
          noLib: true,
        },
        files: ['src/App.vue', 'src/assets.d.ts'],
      }),
      'src/App.vue': [
        '<script setup lang="ts">',
        "import './theme.css';",
        '</script>',
      ].join('\n'),
      'src/assets.d.ts': "declare module '*.css';",
    },
    async (fixture) => {
      const config = fixture.withCheckers({
        'vue-tsc': { include: ['tsconfig.json'] },
      });
      const sourceIssues: SourceCheckIssue[] = [];
      await expect(
        isRunSourceCheck(config, {
          deferSnapshot: true,
          report: { defer: true },
          sourceIssues,
        }),
      ).resolves.toBe(false);
      expect(sourceIssues).toMatchObject([
        {
          code: LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound,
          facts: {
            importerPath: fixture.path('src/App.vue'),
            checkedPath: fixture.path('src/theme.css'),
            checkerName: 'vue-tsc',
            specifier: './theme.css',
            line: 2,
          },
        },
      ]);
    },
    { source: { knip: false } },
  );
});

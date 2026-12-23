import fs from 'node:fs';
import { mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { expect, it, vi } from 'vitest';
import { isRunSourceCheck } from '../commands/source';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { captureProducerBuildInputs } from '../core/build-graph/producer-receipt';
import {
  collectSourceProjectFacts,
  prepareSourceProjectEntries,
} from '../core/facts/source-projects';
import { planCapabilitySubscriptions } from '../core/facts/subscription';
import { projectSourceImports } from '../governance/source-imports';
import {
  readVerdictCache,
  type SourceVerdictCacheData,
} from '../governance/verdict-cache';
import { LiminaPreflightManager } from '../preflight';
import { prepareSourcePlan as qualifySourceInputs } from '../source-check/plan';
import { configFileStamp } from '../utils/config-file-stamp';
import { withCheckFileDigests } from '../utils/file-digest';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

async function prepareSourcePlan(preflight: LiminaPreflightManager) {
  const { config } = preflight;
  const verified = preflight.getAnalysisCache()?.cache.inputs;
  const inputs = new EpochInputs(verified);
  const previous = readVerdictCache<SourceVerdictCacheData>(
    { config, namespace: preflight.artifactNamespace, enabled: true },
    'source',
  );
  const generatedGraph = await preflight.ensureGeneratedGraph();
  const entries = await inputs.run(async () =>
    prepareSourceProjectEntries({
      generatedGraph,
      graphRoute: await preflight.ensureSourceGraphProjectExtensions(),
      pathIndex: await preflight.ensureWorkspacePathIndex(),
      providers: preflight.providers,
      rootDir: config.rootDir,
      workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
    }),
  );
  const context = {
    config,
    generatedGraph,
    entries,
    verified,
    workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
    workspaceContext: await preflight.ensureWorkspaceValidated(),
    workspacePackages: await preflight.ensureWorkspacePackages(),
    packageOwners: await preflight.ensurePackageOwners(),
    workspaceDependencyDeclarations:
      await preflight.ensureWorkspaceDependencyDeclarations(),
  };
  const plan = inputs.run(() => qualifySourceInputs(context, previous));
  return {
    ...plan,
    context,
    entries,
    assertStable: () => inputs.assertStable(),
  };
}

async function sourceFixture(isKnipEnabled: boolean) {
  const project = JSON.stringify({
    compilerOptions: {
      module: 'ESNext',
      moduleResolution: 'Bundler',
      noLib: true,
      types: [],
    },
    files: ['index.ts'],
  });
  const fixture = await createSemanticRepairFixture({
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'package.json': '{"name":"workspace","private":true}',
    'packages/one/tsconfig.json': project,
    'packages/one/package.json': '{"name":"one","private":true}',
    'packages/one/index.ts':
      "import { value } from '../two/index'; void value;",
    'packages/two/tsconfig.json': project,
    'packages/two/package.json': '{"name":"two","private":true}',
    'packages/two/index.ts': 'export const value = 1;',
  });
  const config = withFixtureGovernanceRoot({
    rootDir: fixture.root,
    configPath: fixture.path('limina.config.mjs'),
    regions: { checkers: { tsc: { include: ['packages/*/tsconfig.json'] } } },
    source: { knip: isKnipEnabled },
  });
  const preflight = new LiminaPreflightManager({
    analysisCache: 'read-only',
    config,
    subscriptionPlan: planCapabilitySubscriptions(['source:check']),
  });
  return {
    ...fixture,
    preflight,
    async cleanup() {
      preflight.dispose();
      await fixture.cleanup();
    },
  };
}

it('reuses a producer read for Knip only while the same check and physical input remain current', async () => {
  const fixture = await sourceFixture(true);
  try {
    const file = fixture.path('packages/two/index.ts');
    await utimes(file, 1, 1);
    const producer = await fixture.preflight.ensureProducerBuildPlan();
    const { context, evidence } = await prepareSourcePlan(fixture.preflight);
    const qualify = () =>
      qualifySourceInputs({ ...context, verified: undefined }, undefined)
        .evidence;
    const opens = vi.spyOn(fs, 'openSync');
    syncBuiltinESMExports();
    const reads = () =>
      opens.mock.calls.filter(([path]) => path === file).length;
    try {
      await withCheckFileDigests(async () => {
        captureProducerBuildInputs(producer, undefined, {
          retainInputDigests: true,
        });
        expect(reads()).toBe(1);
        const inputs = new EpochInputs();
        expect(inputs.run(qualify)).toEqual(evidence);
        expect(reads()).toBe(configFileStamp(file) === undefined ? 2 : 1);
        await inputs.assertStable();
        const before = reads();
        await withCheckFileDigests(async () => {
          expect(qualify()).toEqual(evidence);
          expect(reads()).toBe(before + 1);
        });
        await writeFile(file, 'export const value = 2;');
        await utimes(file, 1, 1);
        expect(qualify().knip).not.toEqual(evidence.knip);
        await expect(inputs.assertStable()).rejects.toMatchObject({
          inputPath: file,
        });
      });
    } finally {
      opens.mockRestore();
      syncBuiltinESMExports();
    }
  } finally {
    await fixture.cleanup();
  }
});

it('detects an in-flight Knip source edit even when the editor restores mtime', async () => {
  const fixture = await sourceFixture(true);
  try {
    const file = fixture.path('packages/two/index.ts');
    // Use a whole second so every platform can restore the same observed mtime.
    await utimes(file, 1_700_000_000, 1_700_000_000);
    const before = await stat(file);
    const plan = await prepareSourcePlan(fixture.preflight);
    await plan.assertStable();
    await writeFile(file, 'export const value = 2;');
    await utimes(file, before.atime, before.mtime);
    expect(await stat(file)).toMatchObject({
      mtimeMs: before.mtimeMs,
      size: before.size,
    });
    await expect(plan.assertStable()).rejects.toMatchObject({
      inputPath: file,
    });
  } finally {
    await fixture.cleanup();
  }
});

it.each([true, false])(
  'does not observe .gitignore creation or edits with Knip enabled=%s',
  async (knip) => {
    const fixture = await sourceFixture(knip);
    try {
      const plan = await prepareSourcePlan(fixture.preflight);
      await plan.assertStable();
      await writeFile(fixture.path('.gitignore'), 'packages/two\n');
      await writeFile(fixture.path('packages/one/.gitignore'), 'src/a.ts\n');
      await expect(plan.assertStable()).resolves.toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  },
);

it.each([true, false])(
  'observes rootDir knip.json creation, edits, and non-file transitions only with Knip enabled=%s',
  async (knip) => {
    const fixture = await sourceFixture(knip);
    try {
      const plan = await prepareSourcePlan(fixture.preflight);
      await plan.assertStable();
      const file = fixture.path('knip.json');
      await writeFile(file, '{"ignoreDependencies":["two"]}\n');
      if (knip) {
        await expect(plan.assertStable()).rejects.toMatchObject({
          inputPath: file,
        });
        const createdPlan = await prepareSourcePlan(fixture.preflight);
        expect(createdPlan.evidence.knip).not.toEqual(plan.evidence.knip);
        await writeFile(file, '{"ignoreDependencies":[]}\n');
        await expect(createdPlan.assertStable()).rejects.toMatchObject({
          inputPath: file,
        });
        await rm(file, { force: true });
        await mkdir(file);
        const directoryPlan = await prepareSourcePlan(fixture.preflight);
        expect(directoryPlan.evidence.knip).not.toEqual(
          createdPlan.evidence.knip,
        );
        expect(directoryPlan.evidence.knip).not.toEqual(plan.evidence.knip);
      } else {
        await expect(plan.assertStable()).resolves.toBeUndefined();
      }
    } finally {
      await fixture.cleanup();
    }
  },
);

it('collects one selected project while resolving imports into another owner', async () => {
  const fixture = await sourceFixture(false);
  try {
    const { preflight } = fixture;
    const { entries } = await prepareSourcePlan(preflight);
    const one = entries.find((entry) =>
      entry.fileNames.includes(fixture.path('packages/one/index.ts')),
    )?.project.configPath;
    expect(entries).toHaveLength(2);
    if (one === undefined)
      throw new Error('Expected the first project to own its source.');
    const collected = new Map<string, (string | null)[]>();
    await collectSourceProjectFacts(
      {
        providers: preflight.providers,
        generatedGraph: await preflight.ensureGeneratedGraph(),
        graphRoute: await preflight.ensureSourceGraphProjectExtensions(),
        workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
        pathIndex: await preflight.ensureWorkspacePathIndex(),
        rootDir: fixture.root,
        targetPaths: new Set([one]),
      },
      entries,
      (entry, facts) => {
        collected.set(
          entry.project.configPath,
          projectSourceImports(facts).map((fact) => fact.resolvedFilePath),
        );
      },
    );
    expect(collected.keys().toArray()).toEqual([one]);
    expect(collected.get(one)).toContain(fixture.path('packages/two/index.ts'));
  } finally {
    await fixture.cleanup();
  }
});

it('records a shared importer’s CSS lookup in both project read sets', async () => {
  const fixture = await sourceFixture(false);
  try {
    const { preflight } = fixture;
    const css = fixture.path('packages/one/theme.css');
    await writeFile(css, '');
    const shared = fixture.path('packages/one/shared.d.ts');
    await writeFile(shared, "import './theme.css';");
    await writeFile(
      fixture.path('packages/one/tsconfig.json'),
      JSON.stringify({
        files: [],
        references: [
          { path: './tsconfig.a.json' },
          { path: './tsconfig.b.json' },
        ],
      }),
    );
    for (const name of ['a', 'b']) {
      await writeFile(fixture.path(`packages/one/${name}.ts`), 'export {};');
      await writeFile(
        fixture.path(`packages/one/tsconfig.${name}.json`),
        JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            noLib: true,
            types: [],
          },
          files: [`${name}.ts`, 'shared.d.ts'],
          liminaOptions:
            name === 'a'
              ? {
                  declarationContexts: [
                    { file: './shared.d.ts', config: './tsconfig.a.json' },
                  ],
                }
              : undefined,
        }),
      );
    }
    const { entries } = await prepareSourcePlan(preflight);
    const reads = new Map<string, EpochInputs>();
    await collectSourceProjectFacts(
      {
        providers: preflight.providers,
        generatedGraph: await preflight.ensureGeneratedGraph(),
        graphRoute: await preflight.ensureSourceGraphProjectExtensions(),
        workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
        pathIndex: await preflight.ensureWorkspacePathIndex(),
        rootDir: fixture.root,
        targetPaths: new Set(
          entries
            .filter((entry) => entry.fileNames.includes(shared))
            .map((entry) => entry.project.configPath),
        ),
        projectInputs: (path) => {
          const inputs = new EpochInputs();
          reads.set(path, inputs);
          return inputs;
        },
      },
      entries,
      (_, facts) => {
        expect(facts.resources.size).toBe(1);
      },
    );
    expect(reads.size).toBe(2);
    const resources = reads
      .values()
      .map((inputs) =>
        inputs
          .snapshot({ physicalOnly: true })
          ?.filter(
            (item) =>
              item.path === css && item.key.includes('runtime-resource'),
          ),
      )
      .toArray();
    expect(resources.map((rows) => rows?.length)).toEqual([1, 1]);
    for (const inputs of reads.values()) await inputs.assertStable();
    await rm(css);
    for (const inputs of reads.values())
      await expect(inputs.assertStable()).rejects.toMatchObject({
        inputPath: css,
      });
  } finally {
    await fixture.cleanup();
  }
});

it('offers compact counts only when every active project has a clean, current policy verdict', async () => {
  const fixture = await sourceFixture(false);
  try {
    const { preflight } = fixture;
    await writeFile(
      fixture.path('packages/one/index.ts'),
      "import 'node:path';",
    );
    await expect(
      isRunSourceCheck(preflight.config, {
        deferSnapshot: true,
        report: { defer: true },
      }),
    ).resolves.toBe(true);
    const plan = await prepareSourcePlan(preflight);
    expect(plan.compactEvidence).toMatchObject({
      projects: 2,
      importFiles: 1,
      importChecks: 1,
    });
    const changed = new LiminaPreflightManager({
      config: preflight.config,
      subscriptionPlan: planCapabilitySubscriptions(['source:check']),
    });
    try {
      await writeFile(
        fixture.path('packages/one/tsconfig.json'),
        '{"compilerOptions":{"noLib":true,"types":[]},"files":["index.ts","extra.ts"]}',
      );
      await writeFile(
        fixture.path('packages/one/extra.ts'),
        'export const extra = true;',
      );
      expect(
        (await prepareSourcePlan(changed)).compactEvidence,
      ).toBeUndefined();
    } finally {
      changed.dispose();
    }
  } finally {
    await fixture.cleanup();
  }
});

import { readFileSync } from 'node:fs';
import { stat, utimes, writeFile } from 'node:fs/promises';
import ts from 'typescript';
import { afterEach, expect, test } from 'vitest';
import { parseTypeScriptCommandLine } from '../checker/project-base';
import type {
  AnalysisSnapshot,
  SourceConfigAuthority,
} from '../core/analysis-cache/contracts';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { PagedAnalysisRecords } from '../core/analysis-cache/paged-analysis-records';
import { openStoredAnalysisSnapshot } from '../core/analysis-cache/snapshot-paged-reader';
import { emptySnapshot } from '../core/analysis-cache/snapshot-records';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import { emptyRecords } from '../core/analysis-cache/snapshot-shards';
import {
  collectValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import {
  analysisBlockPath,
  roundTripAnalysisSnapshot,
  writeStoredAnalysisSnapshot,
} from './helpers/analysis-snapshot';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { toPortableRelativePaths } from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function fixture(input: Record<string, string> = {}) {
  const manifest = { name: 'source-config-projection', private: true };
  const files = await createSemanticRepairFixture({
    'limina.config.mjs': 'export default {};',
    'package.json': JSON.stringify(manifest),
    'tsconfig.json': JSON.stringify({
      extends: './base',
      include: ['src/**/*.ts'],
    }),
    'base.json': JSON.stringify({ compilerOptions: { strict: true } }),
    'src/index.ts': 'export {};',
    ...input,
  });
  cleanups.push(files.cleanup);
  const config = withFixtureGovernanceRoot({
    configPath: files.path('limina.config.mjs'),
    rootDir: files.root,
  });
  const nativeAuthority = { family: 'typescript', source: 'baseline' } as const;
  const configPath = files.path('tsconfig.json');
  async function invoke(input?: {
    previous?: AnalysisSnapshot;
    sourceConfigs?: readonly string[];
    authority?: SourceConfigAuthority;
    extraFileExtensions?: readonly ts.FileExtensionInfo[];
    virtualFiles?: ReadonlyMap<string, string>;
  }) {
    const cache = new NativeAnalysisCache('source-config', input?.previous, {
      configVersion: 'fixture',
      previousOrigin: 'prior-disk',
    });
    const project = await cache.configReads.run(() =>
      cache.epoch.run(async () => {
        const context = await collectValidatedWorkspaceContext({
          config,
          rawPackages: [
            { directory: files.root, name: manifest.name, manifest },
          ],
        });
        const sourceConfigs = input?.sourceConfigs ?? [configPath];
        cache.observePackageScopes(
          new WorkspaceRegionPathIndex(context),
          sourceConfigs,
          [],
        );
        for (const sourceConfig of sourceConfigs) {
          if (input?.authority === undefined)
            cache.recordBundledSourceConfigAuthority({
              configPath: sourceConfig,
              ...nativeAuthority,
            });
          else
            cache.recordSourceConfigAuthority({
              configPath: sourceConfig,
              ...input.authority,
            });
        }
        return parseTypeScriptCommandLine({
          extraFileExtensions: input?.extraFileExtensions,
          parseOptions: {
            configPath,
            projectRootDir: files.root,
            virtualFiles: input?.virtualFiles,
          },
        });
      }),
    );
    await cache.epoch.assertStable();
    return { cache, project };
  }

  async function seed() {
    const result = await invoke();
    expect(result.cache.metrics.resolvedConfigParses).toBe(1);
    expect(result.cache.metrics.resolvedConfigProjectionHits).toBe(0);
    const persisted = parseAnalysisSnapshot(
      roundTripAnalysisSnapshot(result.cache.snapshot()),
      'source-config',
      'fixture',
    );
    if (persisted === undefined)
      throw new Error('Failed to restore seeded snapshot.');
    return { ...result, persisted };
  }
  return { ...files, configPath, invoke, seed };
}

test('adopts an unchanged projection with a fresh compiler AST and current authority provenance', async () => {
  const f = await fixture({
    'tsconfig.json': JSON.stringify({
      extends: './base',
      compilerOptions: { module: null, rootDirs: null },
      include: ['src/**/*.ts'],
      references: [{ path: './reference' }],
    }),
  });
  const cold = await f.seed();
  const authority = cold.persisted.sourceConfigs[f.configPath].authority;
  const warm = await f.invoke({
    previous: cold.persisted,
    authority: { ...authority, source: 'explicit' },
  });
  expect(warm.cache.metrics.resolvedConfigProjectionHits).toBe(1);
  expect(warm.cache.metrics.resolvedConfigParses).toBe(0);
  expect(
    warm.cache.snapshot().sourceConfigs[f.configPath].authority.source,
  ).toBe('explicit');
  expect(warm.project.parsed.options.strict).toBe(true);
  expect(warm.project.rootSelectors).toEqual(cold.project.rootSelectors);
  expect(warm.project.configClosure).toEqual(cold.project.configClosure);
  expect(warm.project.parsed.options).toStrictEqual(
    cold.project.parsed.options,
  );
  expect(warm.project.parsed.projectReferences).toStrictEqual(
    cold.project.parsed.projectReferences,
  );

  const warmAst = warm.project.parsed.options
    .configFile as ts.TsConfigSourceFile;
  expect(Object.keys(warm.project.parsed.options)).not.toContain('configFile');
  expect(warmAst).not.toBe(cold.project.parsed.options.configFile);
  expect(warmAst.extendedSourceFiles).toEqual([f.path('base.json')]);
  expect(ts.isExpressionStatement(warmAst.statements[0])).toBe(true);
});

test('reuses visited config rows after their project pages have been evicted', () => {
  const configs = ['app', 'web', 'node'];
  const authority: SourceConfigAuthority = {
    family: 'typescript',
    source: 'baseline',
    provider: 'native',
    toolchain: 'fixture',
  };
  const decoded: string[] = [];
  const pages = new PagedAnalysisRecords((scope) => {
    const rows = emptyRecords();
    if (scope !== null) {
      decoded.push(scope);
      rows.sourceConfigs[scope] = { authority, projections: {} };
    }
    return rows;
  });
  for (const file of configs) pages.register(file, { sourceConfigs: [file] });
  const previous = pages.snapshot(emptySnapshot('source-config', 'fixture'));
  const cache = new NativeAnalysisCache('source-config', previous, 'fixture');
  const visit = () =>
    configs.map((file) =>
      cache.sourceConfigProjections.recordAuthority(file, authority),
    );
  expect(visit()).toEqual([true, true, true]);
  expect(decoded).toEqual(configs);
  decoded.length = 0;
  expect(visit()).toEqual([true, true, true]);
  expect(decoded).toEqual([]);
});

test('rechecks inherited config bytes after visiting other persisted config pages', async () => {
  const f = await fixture({
    'base.json': '{"compilerOptions":{"strict":true }}',
    'tsconfig.web.json': '{}',
    'tsconfig.node.json': '{}',
  });
  const sourceConfigs = [
    f.configPath,
    f.path('tsconfig.web.json'),
    f.path('tsconfig.node.json'),
  ];
  const base = f.path('base.json');
  await utimes(base, 1_700_000_000, 1_700_000_000);
  const cold = await f.invoke({ sourceConfigs });
  const index = f.path('index.liminainfo');
  writeStoredAnalysisSnapshot(index, cold.cache.snapshot());
  const previous = openStoredAnalysisSnapshot(
    JSON.parse(readFileSync(index, 'utf8')),
    (block) => readFileSync(analysisBlockPath(index, block)),
    'source-config',
    'fixture',
  );
  const baseline = await f.invoke({ previous, sourceConfigs });
  expect(baseline.cache.metrics.resolvedConfigProjectionHits).toBe(1);
  expect(baseline.project.parsed.options.strict).toBe(true);
  const before = await stat(base);
  await writeFile(base, '{"compilerOptions":{"strict":false}}');
  await utimes(base, before.atime, before.mtime);
  const after = await stat(base);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  const changed = await f.invoke({ previous, sourceConfigs });
  expect(changed.cache.metrics.resolvedConfigProjectionHits).toBe(0);
  expect(changed.cache.metrics.resolvedConfigParses).toBe(1);
  expect(changed.project.parsed.options.strict).toBe(false);
});

test('replays glob membership before adopting an unchanged config closure', async () => {
  const f = await fixture();
  const cold = await f.seed();
  await writeFile(f.path('src/added.ts'), 'export {};');
  const changed = await f.invoke({ previous: cold.persisted });
  expect(changed.cache.metrics.resolvedConfigProjectionHits).toBe(0);
  expect(changed.cache.metrics.resolvedConfigParses).toBe(1);
  expect(
    toPortableRelativePaths(f.root, changed.project.parsed.fileNames),
  ).toEqual(['src/added.ts', 'src/index.ts']);
});

test('rejects a config projection moved from a parser with different root extensions', async () => {
  const f = await fixture({
    'tsconfig.json': JSON.stringify({ include: ['src/**/*'] }),
    'src/view.widget': 'component',
  });
  const native = await f.seed();
  const extended = await f.invoke({
    extraFileExtensions: [
      {
        extension: '.widget',
        isMixedContent: true,
        scriptKind: ts.ScriptKind.Deferred,
      },
    ],
  });
  expect(extended.project.parsed.fileNames).toContain(
    f.path('src/view.widget'),
  );
  const previous = structuredClone(native.persisted);
  const projections = previous.sourceConfigs[f.configPath].projections;
  const alternate =
    extended.cache.snapshot().sourceConfigs[f.configPath].projections;
  const [key] = Object.keys(projections);
  expect(Object.keys(alternate)).toHaveLength(1);
  expect(Object.hasOwn(alternate, key!)).toBe(false);
  projections[key!] = Object.values(alternate)[0]!;
  const current = await f.invoke({ previous });
  expect(current.cache.previous).toBeDefined();
  expect(current.cache.metrics.resolvedConfigProjectionHits).toBe(0);
  expect(current.project.parsed.fileNames).toEqual([f.path('src/index.ts')]);
});

test('rejects a newly winning extends candidate while the old config still exists', async () => {
  const f = await fixture();
  const cold = await f.seed();
  await writeFile(
    f.path('base'),
    JSON.stringify({ compilerOptions: { strict: false } }),
  );
  const changed = await f.invoke({ previous: cold.persisted });
  expect(changed.cache.metrics.resolvedConfigProjectionHits).toBe(0);
  expect(changed.cache.metrics.resolvedConfigParses).toBe(1);
  expect(changed.project.parsed.options.strict).toBe(false);
  expect(
    changed.project.configClosure.map(({ filePath }) => filePath),
  ).toContain(f.path('base'));
});

test('keeps provider switches and virtual overlays on the live parse path', async () => {
  const f = await fixture();
  const cold = await f.seed();
  const authority = cold.persisted.sourceConfigs[f.configPath].authority;
  const changed = await f.invoke({
    previous: cold.persisted,
    authority: { ...authority, provider: 'different-provider' },
  });
  expect(changed.cache.metrics.resolvedConfigProjectionHits).toBe(0);
  expect(changed.cache.metrics.resolvedConfigParses).toBe(1);
  const overlay = await f.invoke({
    previous: cold.persisted,
    virtualFiles: new Map([
      [
        f.path('base.json'),
        JSON.stringify({ compilerOptions: { strict: false } }),
      ],
    ]),
  });
  expect(overlay.cache.metrics.resolvedConfigProjectionHits).toBe(0);
  expect(overlay.cache.metrics.resolvedConfigParses).toBe(1);
  expect(overlay.project.parsed.options.strict).toBe(false);
});

test('shares strict base-config reads across sibling projection restores while still detecting base edits', async () => {
  const f = await fixture({
    'packages/a/tsconfig.json': JSON.stringify({
      extends: '../../base.json',
      include: ['src/**/*.ts'],
    }),
    'packages/a/src/index.ts': 'export const a = 1;',
    'packages/b/tsconfig.json': JSON.stringify({
      extends: '../../base.json',
      include: ['src/**/*.ts'],
    }),
    'packages/b/src/index.ts': 'export const b = 2;',
  });
  const configA = f.path('packages/a/tsconfig.json');
  const configB = f.path('packages/b/tsconfig.json');
  const basePath = f.path('base.json');
  const config = withFixtureGovernanceRoot({
    configPath: f.path('limina.config.mjs'),
    rootDir: f.root,
  });

  async function runPair(previous?: AnalysisSnapshot) {
    const cache = new NativeAnalysisCache('source-config-shared', previous, {
      configVersion: 'fixture',
      previousOrigin: 'prior-disk',
    });
    const projects = await cache.configReads.run(() =>
      cache.epoch.run(async () => {
        const context = await collectValidatedWorkspaceContext({
          config,
          rawPackages: [
            {
              directory: f.root,
              name: 'source-config-projection',
              manifest: { name: 'source-config-projection', private: true },
            },
          ],
        });
        cache.observePackageScopes(
          new WorkspaceRegionPathIndex(context),
          [configA, configB],
          [],
        );
        for (const configPath of [configA, configB]) {
          cache.recordBundledSourceConfigAuthority({
            configPath,
            family: 'typescript',
            source: 'baseline',
          });
        }
        return [configA, configB].map((configPath) =>
          parseTypeScriptCommandLine({
            parseOptions: { configPath, projectRootDir: f.root },
          }),
        );
      }),
    );
    await cache.epoch.assertStable();
    return { cache, projects };
  }

  const cold = await runPair();
  expect(cold.cache.metrics.resolvedConfigParses).toBe(2);
  const persisted = parseAnalysisSnapshot(
    roundTripAnalysisSnapshot(cold.cache.snapshot()),
    'source-config-shared',
    'fixture',
  )!;

  const warm = await runPair(persisted);
  expect(warm.cache.metrics.resolvedConfigProjectionHits).toBe(2);
  expect(warm.cache.metrics.resolvedConfigParses).toBe(0);
  expect(warm.projects.map((item) => item.parsed.options.strict)).toEqual([
    true,
    true,
  ]);

  const before = await stat(basePath);
  await writeFile(
    basePath,
    JSON.stringify({ compilerOptions: { strict: false } }),
  );
  await utimes(basePath, before.atime, before.mtime);
  const edited = await runPair(persisted);
  expect(edited.cache.metrics.resolvedConfigProjectionHits).toBe(0);
  expect(edited.cache.metrics.resolvedConfigParses).toBe(2);
  expect(edited.projects.map((item) => item.parsed.options.strict)).toEqual([
    false,
    false,
  ]);
});

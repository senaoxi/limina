import { loadConfig } from '#config/runner';
import { createFileOwnerLookup } from '#core/import-graph/context';
import { expect, it, vi } from 'vitest';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { visitGraphProjectDependencies } from '../core/facts/graph-projects';
import { graphFactDigest } from '../governance/graph-inputs';
import {
  type GraphVerdictCacheData,
  readVerdictCache,
} from '../governance/verdict-cache';
import { graphVerdictScope, prepareGraphContext } from '../graph-check/plan';
import { graphProjectPaths } from '../graph-check/project-inputs';
import { isRunGraphCheckImpl } from '../graph-check/runner';
import { LiminaPreflightManager } from '../preflight';
import { addFixtureEntryConfigs } from './helpers/fixture-config';
import {
  stringifyConfig,
  withTemporaryDirectory,
  writeFiles,
} from './helpers/fixture-files';
import { createFixturePathResolver } from './helpers/path';

async function prepareGraphPlan(preflight: LiminaPreflightManager) {
  const scope = graphVerdictScope(preflight);
  const graphRoute = await preflight.ensureSourceGraphProjectExtensions();
  const inputs = new EpochInputs(preflight.getAnalysisCache()?.cache.inputs);
  const context = await inputs.run(async () =>
    prepareGraphContext({
      scope,
      graphRoute,
      previous: readVerdictCache<GraphVerdictCacheData>(scope, 'graph'),
      projectPaths: graphProjectPaths(graphRoute),
      generatedGraph: await preflight.ensureGeneratedGraph(),
      providers: preflight.providers,
      projectConfigCache: preflight.providers.projectConfigs,
      workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
      packages: await preflight.ensureWorkspacePackages(),
      findings: [],
      hydrated: false,
    }),
  );
  return {
    ...context,
    inputs,
    known: context.incremental?.known ?? new Map<string, string>(),
    graphCycleDigest: context.incremental?.cycles?.digest,
  };
}

async function fixture(root: string) {
  const leaf = (directory: string) =>
    stringifyConfig({
      compilerOptions: {
        module: 'NodeNext',
        types: [],
        noLib: true,
        strict: true,
      },
      include: [`${directory}/**/*.ts`],
    });
  await writeFiles(
    root,
    addFixtureEntryConfigs({
      'package.json': stringifyConfig({
        name: 'graph-plan',
        private: true,
        type: 'module',
        packageManager: 'npm@11.6.1',
      }),
      'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
      'limina.config.mjs': 'export default {}',
      'tsconfig.app.json': leaf('app'),
      'tsconfig.lib.json': leaf('lib'),
      'app/main.ts': "export { answer } from '../lib/answer.js';",
      'lib/answer.ts': 'export const answer = 42;',
    }),
  );
  return loadConfig({ cwd: root, command: 'check' });
}

it('retains cross-project declaration evidence when only the importer is selected', async () => {
  await withTemporaryDirectory('limina-graph-plan-', async (root) => {
    const config = await fixture(root);
    const file = createFixturePathResolver(root);
    const collect = async (isSelected: boolean) => {
      const preflight = new LiminaPreflightManager({
        config,
        analysisCache: 'read-only',
      });
      try {
        const generatedGraph = await preflight.ensureGeneratedGraph();
        const { projects, projectCheckerNamesByPath, managedOutputLookup } =
          await prepareGraphPlan(preflight);
        const facts = new Map<string, string>();
        const importer = projects.find(
          (project) => project.resolverConfigPath === file('tsconfig.app.json'),
        )!;
        const context = {
          projectCheckerNamesByPath,
          managedOutputLookup,
          fileOwnerLookup: createFileOwnerLookup(projects),
        };
        const semanticRequests = vi.spyOn(
          preflight.providers.facts,
          'prepareSemanticProjectDependencies',
        );
        const targets = isSelected ? new Set([importer.configPath]) : undefined;
        await visitGraphProjectDependencies(
          {
            generatedGraph,
            projects,
            targetPaths: targets,
            providers: preflight.providers,
            rootDir: config.rootDir,
            managedOutputLookup,
            workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
          },
          ({ declaration, project, runtime }) => {
            if (project === importer) {
              expect(
                declaration.dependencies.map(
                  (dependency) => dependency.resolvedFilePath,
                ),
              ).toContain(file('lib', 'answer.ts'));
            }
            facts.set(
              project.configPath,
              graphFactDigest(
                context,
                project.configPath,
                declaration,
                runtime,
              ),
            );
          },
        );
        const importerBoundaries = semanticRequests.mock.calls
          .filter(
            ([request]) =>
              request.context.resolverConfigPath ===
              importer.resolverConfigPath,
          )
          .map(([request]) => request.context.workspaceSourceBoundary);
        semanticRequests.mockRestore();
        expect(importerBoundaries.length).toBeGreaterThan(0);
        for (const boundary of importerBoundaries) {
          expect(boundary.has(file('lib', 'answer.ts'))).toBe(true);
        }
        return { facts, importer: importer.configPath };
      } finally {
        preflight.dispose();
      }
    };
    const { facts, importer } = await collect(false);
    expect(facts.size).toBe(2);
    expect((await collect(true)).facts).toEqual(
      new Map([[importer, facts.get(importer)]]),
    );
  });
});

it('rejects companion configuration drift after the plan was prepared', async () => {
  await withTemporaryDirectory('limina-graph-drift-', async (root) => {
    const config = await fixture(root);
    const preflight = new LiminaPreflightManager({
      config,
      analysisCache: 'read-only',
    });
    try {
      const { inputs } = await prepareGraphPlan(preflight);
      await inputs.assertStable();
      await writeFiles(root, {
        'tsconfig.lib.json': stringifyConfig({ files: [] }),
      });
      await expect(inputs.assertStable()).rejects.toThrow(/changed|rerun/i);
    } finally {
      preflight.dispose();
    }
  });
});

it('requires matching companion options and full coverage before reusing graph checks', async () => {
  await withTemporaryDirectory('limina-graph-eligibility-', async (root) => {
    const config = await fixture(root);
    const file = createFixturePathResolver(root);
    const inspect = async (isForced = false) => {
      const preflight = new LiminaPreflightManager({
        config,
        analysisCache: 'read-only',
        forceAnalysisCache: isForced,
      });
      try {
        const { known, projects, graphCycleDigest } =
          await prepareGraphPlan(preflight);
        return { known, projects, graphCycleDigest };
      } finally {
        preflight.dispose();
      }
    };
    expect(await isRunGraphCheckImpl(config, { logSuccess: false })).toBe(true);
    const warm = await inspect();
    expect(warm.known.size).toBe(2);
    expect(warm.graphCycleDigest).toBeDefined();
    const forced = await inspect(true);
    expect(forced.known.size).toBe(0);
    expect(forced.graphCycleDigest).toBeUndefined();
    await writeFiles(root, {
      'tsconfig.lib.json': stringifyConfig({
        compilerOptions: {
          module: 'NodeNext',
          types: [],
          noLib: true,
          strict: false,
        },
        include: ['lib/**/*.ts'],
      }),
    });
    const after = await inspect();
    const changed = after.projects.find(
      (project) => project.resolverConfigPath === file('tsconfig.lib.json'),
    )!;
    expect(after.known.has(changed.configPath)).toBe(false);
  });
});

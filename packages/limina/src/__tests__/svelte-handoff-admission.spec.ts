import { workflowMode } from '#utils/workflow-mode';
import { mkdir, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, it } from 'vitest';
import { sourceCompletenessSeal } from '../core/build-graph/source-completeness-seal';
import { isRunGraphCheckImpl } from '../graph-check/runner';
import { LiminaPreflightManager } from '../preflight/manager';
import { ExecutionAdmission } from '../typecheck/admission/execution-admission';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import { createFrameworkCheckerTargets } from '../typecheck/targets';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

async function createConsumerChain(
  mode: 'reference' | 'augmentation' | 'declaration-root',
) {
  const projects = mode === 'augmentation' ? ['b', 'c'] : ['a', 'b', 'c'];
  const config = {
    compilerOptions: {
      module: 'ESNext',
      moduleResolution: 'Bundler',
      types: [],
      noLib: true,
      composite: true,
      rootDir: 'src',
      declaration: true,
      outDir: 'dist',
    },
    include: ['src/**/*.ts', 'src/**/*.svelte'],
  };
  const files: Record<string, string> = {
    'package.json': '{"name":"consumer-chain","private":true,"type":"module"}',
    'pnpm-workspace.yaml': 'packages: [a,b,c]',
    'limina.config.mjs': 'export default {}',
    'b/src/theme.ts': 'export const n = 1;',
    'a/src/index.ts': 'export { n } from "../../b/src/theme";',
    'c/src/index.ts':
      mode === 'reference'
        ? 'export const entry = true;'
        : 'export {}; declare module "../../a/src/index" { interface Extra { value: number } }',
  };
  for (const name of ['a', 'b', 'c']) {
    files[`${name}/package.json`] = JSON.stringify({
      name,
      type: 'module',
      devDependencies: { svelte: '4.0.0', 'svelte-check': '4.0.0' },
    });
    if (projects.includes(name)) {
      files[`${name}/src/App.svelte`] = '<p>Hello</p>';
      if (mode === 'declaration-root' && name === 'a') {
        files[`${name}/src/App.svelte.d.ts`] = 'export {};\n';
      }
    }
    files[`${name}/tsconfig.json`] = JSON.stringify({
      ...config,
      include: projects.includes(name) ? config.include : ['src/**/*.ts'],
      ...(name === 'c' &&
        mode !== 'augmentation' && {
          liminaOptions: {
            implicitRefs: [{ path: '../a/tsconfig.json', reason: 'consumer' }],
          },
        }),
    });
  }
  const f = await createSemanticRepairFixture(files);
  const require = createRequire(import.meta.url);
  for (const packageName of ['a', 'b', 'c']) {
    await mkdir(f.path(packageName, 'node_modules'), { recursive: true });
    for (const [name, installed] of [
      ['typescript', 'typescript'],
      ['svelte', 'svelte-v4-min'],
      ['svelte-check', 'svelte-check-v4-min'],
      ['svelte2tsx', 'svelte2tsx'],
    ])
      await symlink(
        path.dirname(require.resolve(`${installed}/package.json`)),
        f.path(packageName, `node_modules/${name}`),
        'junction',
      );
  }
  const preflight = new LiminaPreflightManager({
    config: withFixtureGovernanceRoot({
      rootDir: f.root,
      configPath: f.path('limina.config.mjs'),
      cache: false,
      regions: {
        checkers: {
          'svelte-check': {
            include: projects.map((name) => `${name}/tsconfig.json`),
          },
        },
      },
    }),
  });
  return { f, preflight };
}

async function prepareCheck(preflight: LiminaPreflightManager) {
  const built = await ensureBuilt({ config: preflight.config, preflight });
  if (!built.hasValidReceipt) throw new Error('Missing producer receipt.');
  await preflight.prepareConsumerPhase(built.receipt);
  return (await preflight.ensureGeneratedArtifactsMaterialized()).graph;
}

it.runIf(workflowMode() === 'active')(
  'requires receipts for inputs read only by a referenced Svelte check',
  async () => {
    const { f, preflight } = await createConsumerChain('reference');
    try {
      const graph = await prepareCheck(preflight);
      const target = createFrameworkCheckerTargets({
        generatedGraph: graph,
        workspaceRootDir: f.root,
      }).find((t) => t.sourceConfigPath === f.path('c/tsconfig.json'))!;
      const admission = new ExecutionAdmission(preflight, graph, [target]);
      const receipts = sourceCompletenessSeal(
        graph.dependencyAnalysis!,
      )!.framework;
      const input = f.path('b/tsconfig.json');
      const original = receipts.get(input)!;
      expect(original).toBeDefined();
      const launch = () =>
        admission.withAuthorizedTarget(target, 'launch', async (permit) => {
          await admission.assertPermit(permit, target, 'launch');
          return true;
        });
      Map.prototype.delete.call(receipts, input);
      await expect(launch()).resolves.toMatchObject({
        state: 'refused',
        rejection: { decision: 'unavailable' },
      });
      Map.prototype.set.call(receipts, input, original);
      await expect(launch()).resolves.toMatchObject({ state: 'executed' });
    } finally {
      preflight.dispose();
      await f.cleanup();
    }
  },
);

it.runIf(workflowMode() === 'active')(
  'keeps a Svelte augmentation of a promoted provider out of the handoff schedule',
  async () => {
    const { f, preflight } = await createConsumerChain('augmentation');
    try {
      const graph = await prepareCheck(preflight);
      expect(
        graph.ownershipPlan.typeConfigs.get(f.path('a/tsconfig.json'))
          ?.frameworkPromotion?.checker,
      ).toBe('svelte-check');
      expect(graph.dependencyEdges).toMatchObject([
        {
          fromConfigPath: f.path('a/tsconfig.json'),
          toConfigPath: f.path('b/tsconfig.json'),
          kind: 'framework-schedule',
        },
      ]);
    } finally {
      preflight.dispose();
      await f.cleanup();
    }
  },
);

it.runIf(workflowMode() === 'active')(
  'admits declaration roots during graph check under a Svelte handoff execution view',
  async () => {
    const { f, preflight } = await createConsumerChain('declaration-root');
    try {
      await prepareCheck(preflight);
      await expect(
        isRunGraphCheckImpl(preflight.config, { preflight }),
      ).resolves.toBe(true);
    } finally {
      preflight.dispose();
      await f.cleanup();
    }
  },
);

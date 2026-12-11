import assert from 'node:assert/strict';
import { afterAll, bench } from 'vitest';
import type { GeneratedDependencyEdge } from '../src/core/build-graph/types';
import {
  type BuildDependencyPlan,
  createBuildDependencyPlan,
} from '../src/typecheck/build/dependency-plan';
import {
  createCheckerTargetId,
  type TypecheckTarget,
} from '../src/typecheck/target-types';

const WORKSPACE_ROOT = '/workspace';
const LAYER_COUNT = 8;
const PACKAGES_PER_LAYER = 25;
const TARGET_COUNT = LAYER_COUNT * PACKAGES_PER_LAYER;

function checkerForLayer(layer: number): 'svelte-check' | 'tsc' | 'vue-tsc' {
  if (layer === LAYER_COUNT - 1) return 'svelte-check';
  return layer === LAYER_COUNT - 2 ? 'vue-tsc' : 'tsc';
}

function buildSyntheticPlanInputs() {
  const targets: TypecheckTarget[] = [];
  const dependencyEdges: GeneratedDependencyEdge[] = [];
  const executionPrerequisites: GeneratedDependencyEdge[] = [];

  for (let layer = 0; layer < LAYER_COUNT; layer++) {
    const checkerName = checkerForLayer(layer);
    for (let slot = 0; slot < PACKAGES_PER_LAYER; slot++) {
      const index = layer * PACKAGES_PER_LAYER + slot;
      const packageDirectory = `${WORKSPACE_ROOT}/packages/l${layer}-p${String(slot).padStart(2, '0')}`;
      const sourceConfigPath = `${packageDirectory}/tsconfig.json`;
      const generatedConfigPath = `${WORKSPACE_ROOT}/.limina/tsconfig/checkers/${checkerName}/projects/l${layer}-p${String(slot).padStart(2, '0')}/tsconfig.dts.json`;
      targets.push({
        args: ['-b', generatedConfigPath],
        checkerName,
        command: checkerName,
        configPath: generatedConfigPath,
        cwd: WORKSPACE_ROOT,
        executionKind: checkerName === 'svelte-check' ? 'typecheck' : 'build',
        id: createCheckerTargetId([
          checkerName,
          sourceConfigPath,
          generatedConfigPath,
        ]),
        sourceConfigPath,
        workspaceRootDir: WORKSPACE_ROOT,
      });

      if (layer === 0) continue;

      for (let fanIn = 0; fanIn < 3; fanIn++) {
        const providerLayer = Math.max(0, layer - 1 - (fanIn % 2));
        const providerSlot = (slot + fanIn * 5) % PACKAGES_PER_LAYER;
        const providerIndex = providerLayer * PACKAGES_PER_LAYER + providerSlot;
        const provider = targets[providerIndex]!;
        const edgeBase = {
          file: `${packageDirectory}/src/index.ts`,
          fromChecker: checkerName,
          fromConfigPath: sourceConfigPath,
          importedSpecifier: `@bench/l${providerLayer}-p${providerSlot}`,
          resolvedFilePath: `${WORKSPACE_ROOT}/packages/l${providerLayer}-p${String(providerSlot).padStart(2, '0')}/src/index.ts`,
          toChecker: provider.checkerName!,
          toConfigPath: provider.sourceConfigPath!,
        };

        if (checkerName === 'svelte-check') {
          executionPrerequisites.push({
            ...edgeBase,
            kind: 'framework-declaration',
          });
        } else if (provider.checkerName === checkerName) {
          dependencyEdges.push({
            ...edgeBase,
            cacheReuse: 'reusable',
            kind: 'declaration-provider',
          });
        } else {
          dependencyEdges.push({
            ...edgeBase,
            kind: 'framework-schedule',
          });
        }
      }

      assert.ok(index >= 0);
    }
  }

  return { dependencyEdges, executionPrerequisites, targets };
}

const { dependencyEdges, executionPrerequisites, targets } =
  buildSyntheticPlanInputs();

const result: { plan?: BuildDependencyPlan } = {};

bench(
  'plan build dependency SCCs and topological layers for 200 targets',
  () => {
    result.plan = createBuildDependencyPlan(
      targets,
      dependencyEdges,
      executionPrerequisites,
    );
  },
);

afterAll(() => {
  const { plan } = result;
  assert.ok(plan !== undefined);
  assert.equal(plan.components.length, TARGET_COUNT);
  assert.equal(plan.layers.length, LAYER_COUNT);
  assert.equal(plan.layers[0]!.length, PACKAGES_PER_LAYER);
  assert.equal(plan.layers.at(-1)!.length, PACKAGES_PER_LAYER);
  const scheduledTargets = plan.layers.reduce(
    (sum, layer) => sum + layer.length,
    0,
  );
  assert.equal(scheduledTargets, TARGET_COUNT);
});

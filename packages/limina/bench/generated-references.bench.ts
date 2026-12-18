import assert from 'node:assert/strict';
import { afterAll, bench } from 'vitest';
import { createGeneratedGraphPreparationState } from '../src/core/build-graph/prepare-state';
import { validateStagedReferences } from '../src/core/build-graph/reference-validation';
import {
  readTopologyManifest,
  retainSourceTopology,
} from '../src/core/build-graph/topology-manifest';
import type {
  GeneratedBuildModule,
  GovernedSourceUnit,
} from '../src/core/build-graph/types';
import { workflowMode } from '../src/utils/workflow-mode';

const root = '/workspace';
const generated = `${root}/.limina/tsconfig/checkers/tsc`;
const width = 32;
const layers = ['core', 'data', 'feature', 'app'];

function stageDeclarations() {
  const state = createGeneratedGraphPreparationState(root, {
    dependencyFacts: [],
    solutions: new Map(),
    sourceConfigPathsByEntry: new Map(),
    typeConfigs: new Map(),
  });
  const units: GovernedSourceUnit[] = [];
  const modules = new Map<string, GeneratedBuildModule>();
  const { files } = state.writeContext;
  const plan = state.checkerOwnershipPlan;
  const authority = {
    kind: 'locked',
    family: 'typescript',
    source: 'explicit',
  } as const;

  let previous: string[] = [];
  for (const layer of layers) {
    const current: string[] = [];
    for (let slot = 0; slot < width; slot++) {
      const name = `${layer}-${slot}`;
      const packageRootDirectory = `${root}/packages/${name}`;
      const configPath = `${packageRootDirectory}/tsconfig.json`;
      const dtsConfigPath = `${generated}/${name}/tsconfig.dts.json`;
      const source = `${packageRootDirectory}/src/index.ts`;
      const providers =
        previous.length > 0
          ? [previous[slot]!, previous[(slot + 1) % width]!]
          : [];
      current.push(name);
      plan.typeConfigs.set(configPath, {
        configPath,
        kind: 'type',
        localOwner: { kind: 'resolved', checker: 'tsc' },
        finalOwner: 'tsc',
        semanticAuthority: authority,
        frozenSemanticAuthority: authority,
        evidence: [],
      });
      units.push({
        configPath,
        packageRootDir: packageRootDirectory,
        primaryCheckerName: 'tsc',
        semanticAuthority: authority,
        context: { checkerPresets: ['tsc'], extensions: ['.ts'] },
        buildProjection: { kind: 'declaration-project', dtsConfigPath },
        declarationReferences: new Set(
          providers.map((id) => `${generated}/${id}/tsconfig.dts.json`),
        ),
        ownedFileNames: [source],
        declarationFileNames: [source],
        frameworkCapabilities: [],
      });
      modules.set(configPath, { kind: 'project', path: dtsConfigPath });
      files.set(
        dtsConfigPath,
        JSON.stringify({
          compilerOptions: { composite: true, emitDeclarationOnly: true },
          files: [source],
          references: providers.map((id) => ({
            path: `../${id}/tsconfig.dts.json`,
          })),
        }),
      );
    }
    previous = current;
  }
  const entry = `${generated}/tsconfig.json`;
  files.set(
    entry,
    JSON.stringify({
      files: [],
      references: previous.map((id) => ({ path: `./${id}/tsconfig.dts.json` })),
    }),
  );
  state.governedSourcesByChecker.set('tsc', units);
  state.sourceToBuildByChecker.set('tsc', modules);
  state.checkerEntries.set('tsc', entry);
  retainSourceTopology(plan, plan.typeConfigs.keys().toArray(), new Map());
  return state;
}

const staged = stageDeclarations();

bench('validate staged declaration references across 128 projects', () => {
  validateStagedReferences(staged);
});

afterAll(() => {
  assert.deepStrictEqual(staged.dependencyAnalysis.referenceValidation, {
    state: 'admitted',
    diagnostics: [],
  });
  if (workflowMode() === 'legacy') return;
  const { endpoints } = readTopologyManifest(staged);
  assert.equal(endpoints.length, layers.length * width + 1);
  const app = endpoints.find(
    (item) => item.path === `${generated}/app-31/tsconfig.dts.json`,
  );
  assert.deepStrictEqual(app?.references, [
    `${generated}/feature-31/tsconfig.dts.json`,
    `${generated}/feature-0/tsconfig.dts.json`,
  ]);
});

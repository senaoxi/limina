import { workflowMode } from '#utils/workflow-mode';
import { writeFile } from 'node:fs/promises';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { EvidenceScope } from '../core/analysis-cache/evidence-scope';
import { nativeContextId } from '../core/analysis-cache/identity';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import {
  collectionGeneration,
  retireCollectionGeneration,
} from '../core/build-graph/collection-generation';
import {
  assertIndexCurrent,
  bindEvidenceOwner,
} from '../core/build-graph/evidence-reader';
import {
  archiveNativeAnalysisEntry,
  retainNativeAnalysis,
} from '../core/build-graph/native-analysis-evidence';
import { nativeAnalysisInputReceipt } from '../core/build-graph/native-analysis-payload';
import { createStagedOutputView } from '../core/build-graph/output-projection-context';
import type { DependencyAnalysisResult } from '../core/build-graph/types';
import { createProjectDependencyCaches } from '../core/project-dependencies/cache';
import { configInputIdentity } from '../core/tsconfig/input-identity';
import {
  createTypeScriptDependencyContext,
  createWorkspaceSourceBoundary,
  type TypeScriptSemanticProject,
} from '../core/typescript-semantic';
import { parseTypeScriptProjectConfig } from '../core/typescript-semantic/project-references';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

it.runIf(workflowMode() === 'active')(
  'restores a staged output for a new collection while the producer still holds its proof',
  async () => {
    const fixture = await createSemanticRepairFixture({
      'tsconfig.json': '{"files":["index.ts"]}',
      'index.ts': 'export const value = 1;',
    });
    const scope = new EvidenceScope();
    try {
      const configPath = fixture.path('tsconfig.output.json');
      const sourceConfigPath = fixture.path('tsconfig.json');
      const fileNames = [fixture.path('index.ts')];
      const project: TypeScriptSemanticProject = {
        configPath,
        sourceConfigPath,
        fileNames,
        options: { noLib: true, types: [] },
        virtualFiles: new Map([[configPath, '{"files":["index.ts"]}']]),
        stagedOutputIdentity: 'staged',
        analysisBinding: { phase: 'locked', checker: 'tsgo:output' },
        admissionMode: 'coverage-bounded',
        workspaceSourceBoundary: createWorkspaceSourceBoundary(
          fileNames,
          undefined,
          readFixtureSourceCoverage([sourceConfigPath]),
        ),
      };
      const inputs = scope.run(() => {
        const cache = new NativeAnalysisCache('staged-output');
        const producer = createProjectDependencyCaches(cache);
        const context = createTypeScriptDependencyContext(project, {
          analysisCache: cache,
        });
        const snapshot = context.nativeEvidence!;
        context.dispose();
        cache.finishProjectRecords(configPath);
        const archive = cache.archiveNativeSnapshot(
          {
            recordId: nativeContextId(project),
            evidenceContextId: snapshot.contexts[0]!.id,
          },
          snapshot,
        );
        expect(archive).toBeDefined();
        const first = archiveNativeAnalysisEntry(snapshot, archive!);
        bindEvidenceOwner(first, collectionGeneration(producer));
        retireCollectionGeneration(producer);

        const replay = cache.restoreContext(project);
        expect(replay?.nativeEvidence).toEqual(snapshot);
        const analysis: DependencyAnalysisResult = {
          complete: true,
          diagnostics: [],
          facts: [],
        };
        retainNativeAnalysis(analysis, replay!.nativeEvidence, configPath);
        const second = analysis.nativeEvidence![0]!;
        const consumer = createProjectDependencyCaches(cache);
        bindEvidenceOwner(second, collectionGeneration(consumer));
        expect(() => assertIndexCurrent(first)).toThrow(/retired/u);
        assertIndexCurrent(second);
        const receipt = nativeAnalysisInputReceipt(second);
        expect(receipt?.configPath).toBe(configPath);
        expect(receipt!.inputs).not.toBe(
          nativeAnalysisInputReceipt(first)!.inputs,
        );
        return receipt!.inputs;
      });
      await inputs.assertStable();
      await writeFile(fixture.path('index.ts'), 'export const value = 2;');
      await expect(inputs.assertStable()).rejects.toThrow(
        AnalysisInputDriftError,
      );
    } finally {
      scope.dispose();
      await fixture.cleanup();
    }
  },
);

it('shares staged reference reads while each output retains its own input proof', async () => {
  const fixture = await createSemanticRepairFixture({
    'base.json': '{"compilerOptions":{"strict":true}}',
    'index.ts': 'export {}',
  });
  const path = fixture.path;
  const base = path('base.json');
  const shared = path('shared.json');
  const leaf = path('leaf.json');
  const files = new Map([
    [
      path('app.json'),
      '{"files":["index.ts"],"references":[{"path":"./shared.json"}]}',
    ],
    [
      path('test.json'),
      '{"files":["index.ts"],"references":[{"path":"./shared.json"}]}',
    ],
    [
      shared,
      '{"extends":"./base.json","files":["index.ts"],"references":[{"path":"./leaf.json"}]}',
    ],
    [leaf, '{"files":["index.ts"]}'],
  ]);
  const read = vi.spyOn(ts.sys, 'readFile');
  try {
    const view = createStagedOutputView(files);
    const identity = (
      file: string,
      inputs: EpochInputs,
      overlay?: Map<string, string>,
    ) => {
      const virtualFiles = overlay
        ? new Map([...overlay, ...view.files])
        : view.files;
      const configPath = path(file);
      const parsed = parseTypeScriptProjectConfig({
        configPath,
        virtualFiles,
        tsModule: ts,
      })!;
      return inputs.collect(() =>
        view.configIdentity(configPath, parsed, virtualFiles, overlay),
      );
    };
    const app = new EpochInputs();
    const test = new EpochInputs();
    const reachable = new Map(files);
    reachable.delete(path('test.json'));
    expect(identity('app.json', app)).toBe(configInputIdentity(reachable));
    identity('test.json', test);
    expect(read.mock.calls.filter(([file]) => file === base)).toHaveLength(1);

    const overlay = new EpochInputs();
    identity('test.json', overlay, new Map([[base, '{}']]));
    await writeFile(base, '{"compilerOptions":{"strict":false}}');
    for (const inputs of [app, test]) {
      await expect(inputs.assertStable()).rejects.toThrow(
        AnalysisInputDriftError,
      );
    }
    await overlay.assertStable();
  } finally {
    read.mockRestore();
    await fixture.cleanup();
  }
});

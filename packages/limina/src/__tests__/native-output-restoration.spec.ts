import { workflowMode } from '#utils/workflow-mode';
import { writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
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
import type { DependencyAnalysisResult } from '../core/build-graph/types';
import { createProjectDependencyCaches } from '../core/project-dependencies/cache';
import {
  createTypeScriptDependencyContext,
  createWorkspaceSourceBoundary,
  type TypeScriptSemanticProject,
} from '../core/typescript-semantic';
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

import type { CompilationObligationProof } from '../dependency-semantics';
import {
  type CompilerCandidate,
  projectCompilerCandidate,
  type ProjectionFailure,
  type ProjectionInput,
} from '../framework-semantic/compiler-candidate';
import type { FrameworkSemanticUnmappedGeneratedDependency } from '../framework-semantic/contracts';
import {
  createMappedSourceRecord,
  type GeneratedSemanticDependency,
} from '../framework-semantic/generated-dependencies';
import type { StrictBackprojection } from '../framework-semantic/volar-backprojection';
import { buildLineStarts, type ImportRecord } from '../import-analysis/records';
import type { GeneratedSemanticScript } from './generated-script';
import { resolveSvelteModuleOccurrence } from './module-resolution';
import { mapGeneratedRange } from './source-mapping';
import type { SvelteSemanticToolchain } from './toolchain';
import type { SvelteSemanticProject } from './types';

export interface MappedCandidate {
  compilationObligation?: CompilationObligationProof;
  candidate: CompilerCandidate;
  resolutionMode: string;
  target: ReturnType<typeof resolveSvelteModuleOccurrence>['target'];
}

export function createSvelteProjector(
  generated: GeneratedSemanticScript,
  sourceFilePath: string,
  sourceText: string,
): (dependency: GeneratedSemanticDependency) => StrictBackprojection {
  const sourceLineStarts = buildLineStarts(sourceText);
  return ({ record }: GeneratedSemanticDependency): StrictBackprojection => {
    const mapping = mapGeneratedRange({
      generatedLineStarts: generated.lineStarts,
      generatedRecord: record,
      sourceFilePath,
      sourceLineStarts,
      trace: generated.trace,
    });
    if (mapping.kind !== 'mapped') return mapping;
    return {
      kind: 'mapped',
      sourceRecord: {
        compilerRequest: record.compilerRequest,
        ...createMappedSourceRecord(
          record,
          mapping.range,
          sourceFilePath,
          sourceLineStarts,
        ),
      },
    };
  };
}

export function collectSvelteMappedCandidates(options: {
  dependencies: readonly GeneratedSemanticDependency[];
  directSourceRecords: ImportRecord[];
  generated: GeneratedSemanticScript;
  identity: string;
  project: SvelteSemanticProject;
  sourceFilePath: string;
  sourceText: string;
  toolchain: SvelteSemanticToolchain;
  unmapped: FrameworkSemanticUnmappedGeneratedDependency[];
}): ProjectionFailure | { kind: 'supported'; resolved: MappedCandidate[] } {
  const { generated, sourceFilePath, sourceText } = options;
  const project = createSvelteProjector(generated, sourceFilePath, sourceText);
  const input: ProjectionInput = {
    directSourceRecords: options.directSourceRecords,
    unmapped: options.unmapped,
    framework: 'svelte',
    filePath: sourceFilePath,
    identityId: options.identity,
    sourceFile: generated.sourceFile,
  };
  const resolved: MappedCandidate[] = [];
  for (const dependency of options.dependencies) {
    const candidate = projectCompilerCandidate(
      input,
      dependency,
      project(dependency),
      generated.filePath,
    );
    if (candidate === null) continue;
    if ('kind' in candidate) return candidate;
    resolved.push({
      candidate,
      ...resolveSvelteModuleOccurrence({
        host: generated.resolutionHost,
        cache: generated.resolutionCache,
        sourceFile: candidate.containingSourceFile,
        literal: candidate.literal,
        project: options.project,
        tsModule: options.toolchain.tsModule,
      }),
    });
  }
  return { kind: 'supported', resolved };
}

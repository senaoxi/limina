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
import type { ImportRecord } from '../import-analysis/records';
import type { GeneratedSemanticScript } from './generated-script';
import {
  observeSvelteModuleOccurrence,
  resolveSvelteModuleOccurrence,
} from './module-resolution';
import { mapGeneratedRange } from './source-mapping';
import type { SvelteSemanticToolchain } from './toolchain';
import type { SvelteSemanticProject } from './types';

interface MappedCandidate {
  candidate: CompilerCandidate;
  component?: ReturnType<typeof resolveSvelteModuleOccurrence>;
}

export function createSvelteProjector(
  generated: GeneratedSemanticScript,
  sourceFilePath: string,
  getLineStarts: () => readonly number[],
): (dependency: GeneratedSemanticDependency) => StrictBackprojection {
  return ({ record }: GeneratedSemanticDependency): StrictBackprojection => {
    const sourceLineStarts = getLineStarts();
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
  getLineStarts: () => readonly number[];
  toolchain: SvelteSemanticToolchain;
  unmapped: FrameworkSemanticUnmappedGeneratedDependency[];
}): ProjectionFailure | { kind: 'supported'; resolved: MappedCandidate[] } {
  const { generated, sourceFilePath, getLineStarts } = options;
  const project = createSvelteProjector(
    generated,
    sourceFilePath,
    getLineStarts,
  );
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
    const canConsumeComponent =
      !options.project.options.noResolve &&
      candidate.sourceRecord.compilerRequest?.role === 'import';
    const occurrence = {
      host: generated.resolutionHost,
      cache: generated.resolutionCache,
      sourceFile: candidate.containingSourceFile,
      literal: candidate.literal,
      project: options.project,
      tsModule: options.toolchain.tsModule,
    };
    if (!canConsumeComponent) {
      observeSvelteModuleOccurrence(occurrence);
      resolved.push({ candidate });
      continue;
    }
    const resolution = resolveSvelteModuleOccurrence(occurrence);
    resolved.push({
      candidate,
      component:
        resolution.target?.resolvedBy === 'checker-source'
          ? resolution
          : undefined,
    });
  }
  return { kind: 'supported', resolved };
}

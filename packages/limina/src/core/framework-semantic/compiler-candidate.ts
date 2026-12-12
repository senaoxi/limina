import type ts from 'typescript';
import type {
  ImportRecord,
  ImportRecordKind,
} from '../import-analysis/records';
import type {
  FrameworkSemanticCandidate,
  FrameworkSemanticDependencyPreparation,
  FrameworkSemanticKind,
  FrameworkSemanticUnmappedGeneratedDependency,
} from './contracts';
import type { GeneratedSemanticDependency } from './generated-dependencies';
import type { StrictBackprojection } from './volar-backprojection';

export type CompilerCandidate = FrameworkSemanticCandidate<
  ts.SourceFile,
  ts.StringLiteralLike
>;
export type ProjectionFailure = Extract<
  FrameworkSemanticDependencyPreparation,
  { kind: 'unsupported' }
>;

const directSourceKinds: ReadonlySet<ImportRecordKind> = new Set([
  'environment-pragma',
  'jsx-import-source',
  'triple-slash-path',
  'triple-slash-types',
]);

export interface ProjectionInput {
  directSourceRecords: ImportRecord[];
  unmapped: FrameworkSemanticUnmappedGeneratedDependency[];
  filePath: string;
  framework: FrameworkSemanticKind;
  identityId: string;
  sourceFile: ts.SourceFile;
}

const frameworkNames = { astro: 'Astro', svelte: 'Svelte', vue: 'Vue' };

export function projectCompilerCandidate(
  input: ProjectionInput,
  dependency: GeneratedSemanticDependency,
  projection: StrictBackprojection,
  generatedFilePath: string = dependency.generatedFilePath,
): CompilerCandidate | ProjectionFailure | null {
  const { framework, identityId } = input;
  const { literal, record } = dependency;
  if (projection.kind === 'mapped') {
    if (directSourceKinds.has(record.kind)) {
      input.directSourceRecords.push(projection.sourceRecord);
      return null;
    }
    if (literal === null)
      return {
        kind: 'unsupported',
        reason: `${frameworkNames[framework]} generated dependency did not identify a TypeScript module literal.`,
        stage: 'source-map-mismatch',
      };
    return {
      containingSourceFile: input.sourceFile,
      framework,
      identityId,
      literal,
      provenance: 'strict-source-map',
      semanticSpecifier: record.specifier,
      sourceRecord: {
        ...projection.sourceRecord,
        compilerRequest: record.compilerRequest,
      },
    };
  }
  if (literal !== null && record.compilerRequest !== undefined)
    return {
      containingSourceFile: dependency.sourceFile,
      framework,
      identityId,
      literal,
      provenance: 'compiler-request',
      semanticSpecifier: record.specifier,
      sourceRecord: {
        ...record,
        filePath: input.filePath,
        line: 0,
        locator: { ...record.locator, sourceStart: -1, sourceEnd: -1 },
      },
    };
  if (
    framework === 'vue' &&
    (record.compilerRequest !== undefined ||
      (literal !== null && literal.pos < 0))
  )
    return {
      kind: 'unsupported',
      reason: 'Vue generated dependency has no bound compiler request.',
      stage: 'source-map-mismatch',
    };
  if (projection.kind === 'unmapped') {
    input.unmapped.push({
      generatedFilePath,
      semanticSpecifier: record.specifier,
    });
    return null;
  }
  return {
    kind: 'unsupported',
    reason:
      projection.kind === 'source-map-mismatch'
        ? projection.reason
        : `${frameworkNames[framework]} generated dependency strictly projected to multiple source ranges.`,
    stage: projection.kind,
  };
}

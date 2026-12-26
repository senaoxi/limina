import type ts from 'typescript';
import {
  createImportRecord,
  type ImportRecord,
} from '../import-analysis/records';
import { collectTypeScriptSourceFileImports } from '../import-analysis/typescript-imports';
import { potentialAugmentations } from '../typescript-semantic/request-eligibility';

export interface GeneratedSemanticDependency {
  generatedFilePath: string;
  literal: ts.StringLiteralLike | null;
  record: ImportRecord;
  sourceFile: ts.SourceFile;
}

interface GeneratedImportSource {
  filePath: string;
  sourceFile: ts.SourceFile;
  tsModule: typeof ts;
  getLineStarts?: () => readonly number[];
}

export type GeneratedImportCollector = (
  input: GeneratedImportSource,
) => readonly ImportRecord[];

export function createGeneratedImportCollector(
  includeRuntimeOnly: boolean | undefined,
): GeneratedImportCollector {
  if (!includeRuntimeOnly) return collectTypeScriptSourceFileImports;
  let previous:
    | (GeneratedImportSource & { records: readonly ImportRecord[] })
    | undefined;
  return (input) => {
    if (
      previous?.sourceFile === input.sourceFile &&
      previous.filePath === input.filePath &&
      previous.tsModule === input.tsModule
    )
      return previous.records;
    const records = collectTypeScriptSourceFileImports(input);
    previous = { ...input, records };
    return records;
  };
}

export function rangeIdentity(start: number, end: number): string {
  return JSON.stringify([start, end]);
}

export function createMappedSourceRecord(
  record: ImportRecord,
  range: { start: number; end: number },
  filePath: string,
  lineStarts: readonly number[],
): ImportRecord {
  const { domain, kind, line, locator, specifier } = createImportRecord({
    end: range.end,
    filePath,
    kind: record.kind,
    lineOffset: 0,
    lineStarts,
    pos: range.start,
    sourceOffset: 0,
    specifier: record.specifier,
  });
  return { domain, filePath, kind, line, locator, specifier };
}

function indexStringLiteralsByRange(
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
): Map<string, ts.StringLiteralLike> {
  const literals = new Map<string, ts.StringLiteralLike>();
  const visit = (node: ts.Node): void => {
    if (tsModule.isStringLiteralLike(node)) {
      const key = `${node.getStart(sourceFile)}:${node.getEnd()}`;
      if (!literals.has(key)) literals.set(key, node);
      return;
    }
    tsModule.forEachChild(node, visit);
  };
  visit(sourceFile);
  return literals;
}

export function enumerateGeneratedSemanticDependencies(options: {
  collectImports?: GeneratedImportCollector;
  generatedFilePath: string;
  sourceFile: ts.SourceFile;
  tsModule: typeof ts;
}): GeneratedSemanticDependency[] {
  const collectImports =
    options.collectImports ?? collectTypeScriptSourceFileImports;
  const imports = collectImports({
    filePath: options.generatedFilePath,
    sourceFile: options.sourceFile,
    tsModule: options.tsModule,
  });
  const augmentations = options.tsModule.isExternalModule(options.sourceFile)
    ? potentialAugmentations(options.sourceFile, options.tsModule)
    : [];
  const records =
    augmentations.length === 0 ? imports : [...imports, ...augmentations];
  if (records.length === 0) return [];
  const literalsByRange = indexStringLiteralsByRange(
    options.sourceFile,
    options.tsModule,
  );
  return records.map((record) => ({
    generatedFilePath: options.generatedFilePath,
    literal:
      literalsByRange.get(
        `${record.locator.sourceStart}:${record.locator.sourceEnd}`,
      ) ?? null,
    record,
    sourceFile: options.sourceFile,
  }));
}

import type ts from 'typescript';
import type { ImportRecord } from '../import-analysis/records';
import { collectTypeScriptSourceFileImports } from '../import-analysis/typescript-imports';
import { potentialAugmentations } from '../typescript-semantic/request-eligibility';

export interface GeneratedSemanticDependency {
  generatedFilePath: string;
  literal: ts.StringLiteralLike | null;
  record: ImportRecord;
  sourceFile: ts.SourceFile;
}

export function rangeIdentity(start: number, end: number): string {
  return JSON.stringify([start, end]);
}

export function findLiteralAtRecord(options: {
  record: ImportRecord;
  sourceFile: ts.SourceFile;
  tsModule: typeof ts;
}): ts.StringLiteralLike | null {
  let result: ts.StringLiteralLike | null = null;
  const visit = (node: ts.Node): void => {
    if (
      options.tsModule.isStringLiteralLike(node) &&
      hasRecordRange({ ...options, node })
    ) {
      result = node;
      return;
    }
    options.tsModule.forEachChild(node, visit);
  };
  visit(options.sourceFile);
  return result;
}

function hasRecordRange(options: {
  node: ts.StringLiteralLike;
  record: ImportRecord;
  sourceFile: ts.SourceFile;
}): boolean {
  return (
    options.node.getStart(options.sourceFile) ===
      options.record.locator.sourceStart &&
    options.node.getEnd() === options.record.locator.sourceEnd
  );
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
  generatedFilePath: string;
  sourceFile: ts.SourceFile;
  tsModule: typeof ts;
}): GeneratedSemanticDependency[] {
  const records = collectTypeScriptSourceFileImports({
    filePath: options.generatedFilePath,
    sourceFile: options.sourceFile,
    tsModule: options.tsModule,
  });
  if (options.tsModule.isExternalModule(options.sourceFile))
    records.push(
      ...potentialAugmentations(options.sourceFile, options.tsModule),
    );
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

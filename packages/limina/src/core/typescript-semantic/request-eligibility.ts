import type ts from 'typescript';
import type { ImportRecord } from '../import-analysis/records';
import { findImportRecordLiteral } from './import-record';

// Governance qualification is independent of the compiler's loading decision.
export function requestEligibility(
  file: ts.SourceFile,
  record: ImportRecord,
  compiler: typeof ts,
  options?: {
    externalModule?: boolean;
    filePath?: string;
    literal?: ts.StringLiteralLike | null;
  },
): { governance: boolean; expansion: boolean } {
  const filePath = options?.filePath ?? file.fileName;
  const isExternalModule =
    options?.externalModule ?? compiler.isExternalModule(file);
  const isIgnored = [
    isDocumentationOnly(filePath, record),
    record.kind === 'require-resolve',
    isInvalidAmbientImport(
      file,
      record,
      compiler,
      isExternalModule,
      options?.literal,
    ),
  ].some(Boolean);
  return {
    governance: !isIgnored,
    expansion: !isIgnored && record.kind !== 'module-augmentation',
  };
}
export function canExpandJsDocumentImports(filePath: string): boolean {
  return /\.[cm]?jsx?$/.test(filePath);
}

function isDocumentationOnly(filePath: string, record: ImportRecord): boolean {
  return (
    (record.kind === 'environment-pragma' &&
      record.compilerRequest === undefined) ||
    (record.kind === 'jsdoc-import' && !canExpandJsDocumentImports(filePath))
  );
}
function isRelativeAmbientCandidate(
  isExternalModule: boolean,
  record: ImportRecord,
): boolean {
  return [
    !isExternalModule,
    ['static', 'export', 'export-type', 'import-equals'].includes(record.kind),
    /^\.\.?\//.test(record.specifier),
  ].every(Boolean);
}
function isStringModule(node: ts.Node, compiler: typeof ts): boolean {
  return (
    compiler.isModuleDeclaration(node) && compiler.isStringLiteral(node.name)
  );
}
function hasAmbientParent(
  node: ts.Node | undefined,
  compiler: typeof ts,
): boolean {
  for (let parent = node; parent !== undefined; parent = parent.parent)
    if (isStringModule(parent, compiler)) return true;
  return false;
}
function isInvalidAmbientImport(
  file: ts.SourceFile,
  record: ImportRecord,
  compiler: typeof ts,
  isExternalModule: boolean,
  literal?: ts.StringLiteralLike | null,
): boolean {
  if (!isRelativeAmbientCandidate(isExternalModule, record)) return false;
  const matched =
    literal === undefined
      ? findImportRecordLiteral({
          importRecord: record,
          sourceFile: file,
          tsModule: compiler,
        })
      : literal;
  return hasAmbientParent(matched?.parent, compiler);
}
function hasDeclareModifier(
  node: ts.ModuleDeclaration,
  compiler: typeof ts,
): boolean {
  return (
    node.modifiers?.some(
      (modifier) => modifier.kind === compiler.SyntaxKind.DeclareKeyword,
    ) ?? false
  );
}
function isDeclaredModule(
  file: ts.SourceFile,
  node: ts.ModuleDeclaration,
  compiler: typeof ts,
): boolean {
  return file.isDeclarationFile || hasDeclareModifier(node, compiler);
}
function augmentationName(
  file: ts.SourceFile,
  node: ts.Statement,
  compiler: typeof ts,
): ts.StringLiteral | undefined {
  if (!compiler.isModuleDeclaration(node)) return undefined;
  const isQualified = [
    compiler.isStringLiteral(node.name),
    node.body !== undefined,
    isDeclaredModule(file, node, compiler),
  ].every(Boolean);
  return isQualified ? (node.name as ts.StringLiteral) : undefined;
}
function augmentationRecord(
  file: ts.SourceFile,
  filePath: string,
  name: ts.StringLiteral,
  occurrence: number,
): ImportRecord {
  return {
    domain: 'typescript',
    filePath,
    kind: 'module-augmentation',
    specifier: name.text,
    line: file.getLineAndCharacterOfPosition(name.getStart(file)).line + 1,
    locator: {
      sourceStart: name.getStart(file),
      sourceEnd: name.end,
      occurrence,
    },
  };
}
// Only a potential augmentation until the consumer's module shape is bound.
export function potentialAugmentations(
  file: ts.SourceFile,
  compiler: typeof ts,
  filePath: string = file.fileName,
): ImportRecord[] {
  const records: ImportRecord[] = [];
  let occurrences: Map<string, number> | undefined;
  for (const statement of file.statements) {
    const name = augmentationName(file, statement, compiler);
    if (name === undefined) continue;
    occurrences ??= new Map();
    const occurrence = occurrences.get(name.text) ?? 0;
    occurrences.set(name.text, occurrence + 1);
    records.push(augmentationRecord(file, filePath, name, occurrence));
  }
  return records;
}

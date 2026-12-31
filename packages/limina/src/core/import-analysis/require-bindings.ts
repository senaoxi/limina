import ts from 'typescript';
import {
  type CollectedImportRecord,
  createImportRecord,
  createLineStartsGetter,
  type ImportRecordKind,
} from './records';
import { prepareRequireBindings } from './require-binding-aliases';
import {
  type PreparedRequireBindings,
  resolveRequireBinding,
  walkRequireNodes,
} from './require-binding-scope';

export interface RequireImportCollectionOptions {
  filePath: string;
  lineOffset?: number;
  scriptKind: ts.ScriptKind;
  sourceOffset?: number;
  sourceText: string;
  tsModule?: typeof ts;
}

function isUsableRequireBinding(
  bindings: PreparedRequireBindings,
  identifier: ts.Identifier,
): boolean {
  const binding = resolveRequireBinding(
    bindings.graph,
    identifier,
    identifier.text,
  );
  return binding === undefined
    ? identifier.text === 'require'
    : binding.kind === 'require-alias' && !bindings.reassigned.has(binding);
}

function isRequireResolveAccess(
  expression: ts.Expression,
  tsModule: typeof ts,
): expression is ts.PropertyAccessExpression & {
  expression: ts.Identifier;
} {
  return (
    isPlainPropertyAccess(expression, tsModule) &&
    expression.name.text === 'resolve' &&
    tsModule.isIdentifier(expression.expression)
  );
}

function isPlainPropertyAccess(
  expression: ts.Expression,
  tsModule: typeof ts,
): expression is ts.PropertyAccessExpression {
  return (
    tsModule.isPropertyAccessExpression(expression) &&
    expression.questionDotToken === undefined
  );
}

function getIdentifierRequireKind(
  bindings: PreparedRequireBindings,
  expression: ts.Identifier,
): ImportRecordKind | null {
  return isUsableRequireBinding(bindings, expression) ? 'commonjs' : null;
}

function getResolveRequireKind(
  bindings: PreparedRequireBindings,
  expression: ts.Expression,
  tsModule: typeof ts,
): ImportRecordKind | null {
  if (!isRequireResolveAccess(expression, tsModule)) return null;
  return isUsableRequireBinding(bindings, expression.expression)
    ? 'require-resolve'
    : null;
}

function hasRequireCandidateCallee(
  node: ts.CallExpression,
  tsModule: typeof ts,
  isRequireOnly: boolean,
): boolean {
  if (node.questionDotToken !== undefined) return false;
  const expression = node.expression;
  return tsModule.isIdentifier(expression)
    ? !isRequireOnly || expression.text === 'require'
    : isRequireResolveAccess(expression, tsModule) &&
        (!isRequireOnly || expression.expression.text === 'require');
}

function getRequireCallKind(options: {
  bindings: PreparedRequireBindings;
  node: ts.CallExpression;
  tsModule: typeof ts;
}): ImportRecordKind | null {
  if (options.node.questionDotToken !== undefined) return null;
  const expression = options.node.expression;
  return options.tsModule.isIdentifier(expression)
    ? getIdentifierRequireKind(options.bindings, expression)
    : getResolveRequireKind(options.bindings, expression, options.tsModule);
}

function getLiteralArgument(
  node: ts.CallExpression,
  tsModule: typeof ts,
): ts.StringLiteralLike | null {
  const argument = node.arguments[0];
  return argument !== undefined && tsModule.isStringLiteralLike(argument)
    ? argument
    : null;
}

function collectCallRecord(options: {
  bindings: () => PreparedRequireBindings;
  collection: RequireImportCollectionOptions;
  getLineStarts: () => readonly number[];
  isRequireOnly: boolean;
  node: ts.CallExpression;
  sourceFile: ts.SourceFile;
  tsModule: typeof ts;
}): CollectedImportRecord | null {
  const argument = getLiteralArgument(options.node, options.tsModule);
  if (
    argument === null ||
    !hasRequireCandidateCallee(
      options.node,
      options.tsModule,
      options.isRequireOnly,
    )
  ) {
    return null;
  }
  const kind = getRequireCallKind({
    bindings: options.bindings(),
    node: options.node,
    tsModule: options.tsModule,
  });
  return kind === null
    ? null
    : createRequireImportRecord(options, argument, kind);
}

function createRequireImportRecord(
  options: {
    collection: RequireImportCollectionOptions;
    getLineStarts: () => readonly number[];
    sourceFile: ts.SourceFile;
  },
  argument: ts.StringLiteralLike,
  kind: ImportRecordKind,
): CollectedImportRecord {
  return createImportRecord({
    end: argument.getEnd(),
    filePath: options.collection.filePath,
    kind,
    lineOffset: options.collection.lineOffset ?? 0,
    lineStarts: options.getLineStarts(),
    pos: argument.getStart(options.sourceFile),
    sourceOffset: options.collection.sourceOffset ?? 0,
    specifier: argument.text,
  });
}

function getRequireScanMode(sourceText: string): 'all' | 'none' | 'require' {
  if (sourceText.includes('createRequire') || sourceText.includes('\\')) {
    return 'all';
  }
  return sourceText.includes('require') ? 'require' : 'none';
}

function noopRequireCallCollector(): void {
  // No require or createRequire candidates exist in this source text.
}

export function createRequireCallCollector(
  collection: RequireImportCollectionOptions & { sourceFile: ts.SourceFile },
  getLineStarts: () => readonly number[],
  records: CollectedImportRecord[],
): (node: ts.CallExpression) => void {
  const { sourceFile, sourceText, tsModule = ts } = collection;
  const mode =
    sourceFile.text === sourceText ? getRequireScanMode(sourceText) : 'all';
  if (mode === 'none') return noopRequireCallCollector;
  const isRequireOnly = mode === 'require';
  let prepared: PreparedRequireBindings | undefined;
  const bindings = () =>
    (prepared ??= prepareRequireBindings(
      sourceFile,
      tsModule,
      isRequireOnly ? 'require' : undefined,
    ));
  return (node) => {
    const record = collectCallRecord({
      bindings,
      collection,
      getLineStarts,
      isRequireOnly,
      node,
      sourceFile,
      tsModule,
    });
    if (record !== null) records.push(record);
  };
}

export function collectRequireImports(
  options: RequireImportCollectionOptions,
): CollectedImportRecord[] {
  const tsModule = options.tsModule ?? ts;
  if (getRequireScanMode(options.sourceText) === 'none') return [];
  const sourceFile = tsModule.createSourceFile(
    options.filePath,
    options.sourceText,
    tsModule.ScriptTarget.Latest,
    false,
    options.scriptKind,
  );
  return collectRequireImportsFromSourceFile({
    ...options,
    sourceFile,
    tsModule,
  });
}

export function collectRequireImportsFromSourceFile(
  options: RequireImportCollectionOptions & { sourceFile: ts.SourceFile },
): CollectedImportRecord[] {
  const tsModule = options.tsModule ?? ts;
  const records: CollectedImportRecord[] = [];
  const collectCall = createRequireCallCollector(
    options,
    createLineStartsGetter(options.sourceText),
    records,
  );
  if (collectCall === noopRequireCallCollector) return records;
  const callKind = tsModule.SyntaxKind.CallExpression;
  walkRequireNodes(options.sourceFile, tsModule, undefined, (node) => {
    if (node.kind === callKind) collectCall(node as ts.CallExpression);
  });
  return records;
}

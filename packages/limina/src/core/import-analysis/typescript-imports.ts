import ts from 'typescript';
import { collectCommentImports } from './comment-imports';
import {
  type CollectedImportRecord,
  createImportRecord,
  createLineStartsGetter,
  finalizeImportRecords,
  type ImportRecord,
} from './records';
import { createRequireCallCollector } from './require-bindings';
import {
  type AddTypeScriptImport,
  visitTypeScriptImportNodes,
} from './typescript-node-collectors';

interface TypeScriptImportCollectionOptions {
  includeCommentImports?: boolean;
  filePath: string;
  lineOffset?: number;
  scriptKind: ts.ScriptKind;
  sourceOffset?: number;
  sourceText: string;
  tsModule?: typeof ts;
}

type NormalizedTypeScriptImportCollectionOptions =
  TypeScriptImportCollectionOptions & { tsModule: typeof ts };

export function readTypeScriptSourceText(filePath: string): string {
  const text = ts.sys.readFile(filePath);
  if (text === undefined)
    throw new Error(`Cannot read source file ${filePath}.`);
  return text;
}

function getFileExtension(filePath: string): string {
  const index = filePath.lastIndexOf('.');
  return index === -1 ? '' : filePath.slice(index);
}

export function isTypeScriptJsonSourcePath(filePath: string): boolean {
  return getFileExtension(filePath).toLowerCase() === '.json';
}

export function getSourceFileKind(
  filePath: string,
  tsModule: typeof ts = ts,
): ts.ScriptKind {
  if (isTypeScriptJsonSourcePath(filePath)) return tsModule.ScriptKind.JSON;
  switch (getFileExtension(filePath)) {
    case '.cjs':
    case '.js':
    case '.mjs': {
      return tsModule.ScriptKind.JS;
    }
    case '.jsx': {
      return tsModule.ScriptKind.JSX;
    }
    case '.tsx': {
      return tsModule.ScriptKind.TSX;
    }
    default: {
      return tsModule.ScriptKind.TS;
    }
  }
}

function createAddImport(options: {
  collection: NormalizedTypeScriptImportCollectionOptions;
  imports: CollectedImportRecord[];
  getLineStarts: () => readonly number[];
  sourceFile: ts.SourceFile;
}): AddTypeScriptImport {
  const lineOffset = options.collection.lineOffset ?? 0;
  const sourceOffset = options.collection.sourceOffset ?? 0;
  return (specifier, node, kind) => {
    options.imports.push(
      createImportRecord({
        end: node.getEnd(),
        filePath: options.collection.filePath,
        kind,
        lineOffset,
        lineStarts: options.getLineStarts(),
        pos: node.getStart(options.sourceFile),
        sourceOffset,
        specifier,
      }),
    );
  };
}

export function collectTypeScriptImports(
  options: TypeScriptImportCollectionOptions,
): CollectedImportRecord[] {
  const tsModule = options.tsModule ?? ts;
  const sourceFile = tsModule.createSourceFile(
    options.filePath,
    options.sourceText,
    tsModule.ScriptTarget.Latest,
    true,
    options.scriptKind,
  );
  return collectTypeScriptImportsFromSourceFile({
    ...options,
    sourceFile,
    tsModule,
  });
}

function collectTypeScriptImportsFromSourceFile(
  options: NormalizedTypeScriptImportCollectionOptions & {
    sourceFile: ts.SourceFile;
    getLineStarts?: () => readonly number[];
  },
): CollectedImportRecord[] {
  const imports: CollectedImportRecord[] = [];
  const requires: CollectedImportRecord[] = [];
  const getLineStarts =
    options.getLineStarts ?? createLineStartsGetter(options.sourceText);
  const add = createAddImport({
    collection: options,
    imports,
    getLineStarts,
    sourceFile: options.sourceFile,
  });
  visitTypeScriptImportNodes({
    add,
    collectRequireCall: createRequireCallCollector(
      options,
      getLineStarts,
      requires,
    ),
    node: options.sourceFile,
    tsModule: options.tsModule,
  });
  if (options.includeCommentImports) {
    const comments = collectCommentImports({
      ...options,
      sourceFile: options.sourceFile,
      getLineStarts,
    });
    return [...imports, ...requires, ...comments];
  }
  return [...imports, ...requires];
}

export function collectTypeScriptSourceTextImports(options: {
  filePath: string;
  lineOffset?: number;
  scriptKind?: ts.ScriptKind;
  sourceOffset?: number;
  sourceText: string;
  tsModule?: typeof ts;
}): ImportRecord[] {
  const tsModule = options.tsModule ?? ts;
  const scriptKind =
    options.scriptKind ?? getSourceFileKind(options.filePath, tsModule);
  if (
    scriptKind === tsModule.ScriptKind.JSON ||
    (scriptKind === tsModule.ScriptKind.Unknown &&
      isTypeScriptJsonSourcePath(options.filePath))
  )
    return [];
  return finalizeImportRecords(
    collectTypeScriptImports({
      ...options,
      includeCommentImports: true,
      scriptKind,
      tsModule,
    }),
  );
}

export function collectTypeScriptSourceFileImports(options: {
  filePath: string;
  sourceFile: ts.SourceFile;
  getLineStarts?: () => readonly number[];
  tsModule?: typeof ts;
  includeCommentImports?: boolean;
}): ImportRecord[] {
  const tsModule = options.tsModule ?? ts;
  if ((options.sourceFile.flags & tsModule.NodeFlags.JsonFile) !== 0) return [];
  ensureParentPointers(options.sourceFile, tsModule);
  return finalizeImportRecords(
    collectTypeScriptImportsFromSourceFile({
      filePath: options.filePath,
      getLineStarts: options.getLineStarts,
      includeCommentImports: options.includeCommentImports !== false,
      scriptKind: getSourceFileKind(options.filePath, tsModule),
      sourceFile: options.sourceFile,
      sourceText: options.sourceFile.text,
      tsModule,
    }),
  );
}

export function hasCompleteParentPointers(sourceFile: ts.SourceFile): boolean {
  return sourceFile.endOfFileToken?.parent === sourceFile;
}

export function ensureParentPointers(
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
): void {
  if (hasCompleteParentPointers(sourceFile)) return;
  const visit = (node: ts.Node, parent?: ts.Node): void => {
    if (parent !== undefined && node.parent === undefined) {
      (node as unknown as { parent: ts.Node }).parent = parent;
    }
    tsModule.forEachChild(node, (child) => visit(child, node));
  };
  visit(sourceFile);
}

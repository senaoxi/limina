import type ts from 'typescript';
import type { ImportRecordKind } from './records';

export type AddTypeScriptImport = (
  specifier: string,
  node: ts.Node,
  kind: ImportRecordKind,
) => void;

function getStringLiteralValue(
  node: ts.Node | undefined,
  tsModule: typeof ts,
): string | null {
  return node === undefined || !tsModule.isStringLiteralLike(node)
    ? null
    : node.text;
}

function hasOnlyTypeElements(
  bindings: ts.NamedImportBindings,
  tsModule: typeof ts,
): boolean {
  return (
    tsModule.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

function isNamedBindingOnlyClause(
  clause: ts.ImportClause,
  tsModule: typeof ts,
): boolean {
  return (
    clause.name === undefined &&
    clause.namedBindings !== undefined &&
    hasOnlyTypeElements(clause.namedBindings, tsModule)
  );
}

export function getImportDeclarationKind(
  node: ts.ImportDeclaration,
  tsModule: typeof ts,
): ImportRecordKind {
  const clause = node.importClause;
  return clause === undefined
    ? 'static'
    : getImportClauseKind(clause, tsModule);
}

function hasOnlyTypeExportElements(
  bindings: ts.NamedExportBindings,
  tsModule: typeof ts,
): boolean {
  return (
    tsModule.isNamedExports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

export function getExportDeclarationKind(
  node: ts.ExportDeclaration,
  tsModule: typeof ts,
): ImportRecordKind {
  if (node.isTypeOnly) return 'export-type';
  return node.exportClause !== undefined &&
    hasOnlyTypeExportElements(node.exportClause, tsModule)
    ? 'export-type'
    : 'export';
}

function getImportClauseKind(
  clause: ts.ImportClause,
  tsModule: typeof ts,
): ImportRecordKind {
  if (clause.isTypeOnly) return 'import-type';
  return isNamedBindingOnlyClause(clause, tsModule) ? 'import-type' : 'static';
}

function addNodeSpecifier(options: {
  add: AddTypeScriptImport;
  kind: ImportRecordKind;
  node: ts.Node | undefined;
  tsModule: typeof ts;
}): void {
  const specifier = getStringLiteralValue(options.node, options.tsModule);
  if (specifier === null || options.node === undefined) return;
  options.add(specifier, options.node, options.kind);
}

function collectImportDeclaration(
  node: ts.Node,
  add: AddTypeScriptImport,
  tsModule: typeof ts,
): void {
  if (!tsModule.isImportDeclaration(node)) return;
  addNodeSpecifier({
    add,
    kind: getImportDeclarationKind(node, tsModule),
    node: node.moduleSpecifier,
    tsModule,
  });
}

function collectExportDeclaration(
  node: ts.Node,
  add: AddTypeScriptImport,
  tsModule: typeof ts,
): void {
  if (!tsModule.isExportDeclaration(node)) return;
  addNodeSpecifier({
    add,
    kind: getExportDeclarationKind(node, tsModule),
    node: node.moduleSpecifier,
    tsModule,
  });
}

function collectImportTypeNode(
  node: ts.Node,
  add: AddTypeScriptImport,
  tsModule: typeof ts,
): void {
  if (!tsModule.isImportTypeNode(node)) return;
  const argument = node.argument;
  const literal = tsModule.isLiteralTypeNode(argument)
    ? argument.literal
    : undefined;
  addNodeSpecifier({ add, kind: 'import-type', node: literal, tsModule });
}

function collectImportEquals(
  node: ts.Node,
  add: AddTypeScriptImport,
  tsModule: typeof ts,
): void {
  if (!tsModule.isImportEqualsDeclaration(node)) return;
  const reference = node.moduleReference;
  const expression = tsModule.isExternalModuleReference(reference)
    ? reference.expression
    : undefined;
  addNodeSpecifier({ add, kind: 'import-equals', node: expression, tsModule });
}

export function visitTypeScriptImportNodes(options: {
  add: AddTypeScriptImport;
  collectRequireCall?: (node: ts.CallExpression) => void;
  node: ts.Node;
  tsModule: typeof ts;
}): void {
  const { add, collectRequireCall, tsModule } = options;
  const { SyntaxKind } = tsModule;
  const lastToken = SyntaxKind.LastToken;
  const visit = (node: ts.Node): void => {
    const kind = node.kind;
    if (kind <= lastToken) return;
    switch (kind) {
      case SyntaxKind.ImportDeclaration: {
        collectImportDeclaration(node, add, tsModule);
        return;
      }
      case SyntaxKind.ExportDeclaration: {
        collectExportDeclaration(node, add, tsModule);
        return;
      }
      case SyntaxKind.ImportEqualsDeclaration: {
        collectImportEquals(node, add, tsModule);
        return;
      }
      case SyntaxKind.ImportType: {
        collectImportTypeNode(node, add, tsModule);
        break;
      }
      case SyntaxKind.CallExpression: {
        const call = node as ts.CallExpression;
        if (call.expression.kind === SyntaxKind.ImportKeyword) {
          addNodeSpecifier({
            add,
            kind: 'dynamic',
            node: call.arguments[0],
            tsModule,
          });
        } else {
          collectRequireCall?.(call);
        }
        break;
      }
      default: {
        break;
      }
    }
    tsModule.forEachChild(node, visit);
  };
  visit(options.node);
}

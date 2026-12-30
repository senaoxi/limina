import type ts from 'typescript';
import {
  createRequireScopeGraph,
  type PreparedRequireBindings,
  type RequireBinding,
  type RequireScopeGraph,
  resolveRequireBinding,
} from './require-binding-scope';

function isPlainSingleArgumentCall(
  node: ts.Expression,
  tsModule: typeof ts,
): node is ts.CallExpression {
  return (
    tsModule.isCallExpression(node) &&
    node.questionDotToken === undefined &&
    node.arguments.length === 1
  );
}

function isImportMeta(node: ts.Expression, tsModule: typeof ts): boolean {
  return (
    tsModule.isMetaProperty(node) &&
    node.keywordToken === tsModule.SyntaxKind.ImportKeyword &&
    node.name.text === 'meta'
  );
}

function isImportMetaUrl(node: ts.Expression, tsModule: typeof ts): boolean {
  return (
    tsModule.isPropertyAccessExpression(node) &&
    isPlainUrlAccess(node) &&
    isImportMeta(node.expression, tsModule)
  );
}

function isPlainUrlAccess(node: ts.PropertyAccessExpression): boolean {
  return node.questionDotToken === undefined && node.name.text === 'url';
}

function isCreateRequireCallee(
  graph: RequireScopeGraph,
  node: ts.Expression,
  tsModule: typeof ts,
): boolean {
  return (
    tsModule.isIdentifier(node) &&
    resolveRequireBinding(graph, node, node.text)?.kind ===
      'create-require-import'
  );
}

function isDirectCreateRequireCall(
  graph: RequireScopeGraph,
  node: ts.Expression,
  tsModule: typeof ts,
): boolean {
  return (
    isPlainSingleArgumentCall(node, tsModule) &&
    isImportMetaUrl(node.arguments[0]!, tsModule) &&
    isCreateRequireCallee(graph, node.expression, tsModule)
  );
}

function isOnlyBindingDeclaration(
  binding: RequireBinding,
  name: ts.Identifier,
): boolean {
  return binding.declarations.length === 1 && binding.declarations[0] === name;
}

function didMarkRequireAlias(
  graph: RequireScopeGraph,
  node: ts.VariableDeclaration,
): boolean {
  const name = node.name as ts.Identifier;
  const binding = resolveRequireBinding(graph, name, name.text);
  if (binding === undefined || !isOnlyBindingDeclaration(binding, name)) {
    return false;
  }
  binding.kind = 'require-alias';
  return true;
}

function hasRegisteredRequireAliases(
  graph: RequireScopeGraph,
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
): boolean {
  const { SyntaxKind, NodeFlags } = tsModule;
  const lastToken = SyntaxKind.LastToken;
  const variableListKind = SyntaxKind.VariableDeclarationList;
  let hasAlias = false;
  const visit = (node: ts.Node): void => {
    const kind = node.kind;
    if (kind <= lastToken) return;
    if (kind === variableListKind) {
      const list = node as ts.VariableDeclarationList;
      if ((list.flags & NodeFlags.Const) !== 0) {
        for (const declaration of list.declarations) {
          if (
            tsModule.isIdentifier(declaration.name) &&
            declaration.initializer !== undefined &&
            isDirectCreateRequireCall(
              graph,
              declaration.initializer,
              tsModule,
            ) &&
            didMarkRequireAlias(graph, declaration)
          ) {
            hasAlias = true;
          }
        }
      }
    }
    tsModule.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hasAlias;
}

function isAssignmentOperator(
  kind: ts.SyntaxKind,
  tsModule: typeof ts,
): boolean {
  return (
    kind >= tsModule.SyntaxKind.FirstAssignment &&
    kind <= tsModule.SyntaxKind.LastAssignment
  );
}

function getAssignmentTarget(
  node: ts.Node,
  tsModule: typeof ts,
): ts.Expression | null {
  const { SyntaxKind } = tsModule;
  switch (node.kind) {
    case SyntaxKind.BinaryExpression: {
      const binary = node as ts.BinaryExpression;
      return isAssignmentOperator(binary.operatorToken.kind, tsModule)
        ? binary.left
        : null;
    }
    case SyntaxKind.PrefixUnaryExpression:
    case SyntaxKind.PostfixUnaryExpression: {
      const unary = node as
        | ts.PrefixUnaryExpression
        | ts.PostfixUnaryExpression;
      return unary.operator === SyntaxKind.PlusPlusToken ||
        unary.operator === SyntaxKind.MinusMinusToken
        ? unary.operand
        : null;
    }
    default: {
      return null;
    }
  }
}

function recordReassignedBinding(options: {
  graph: RequireScopeGraph;
  node: ts.Expression;
  reassigned: Set<RequireBinding>;
  tsModule: typeof ts;
}): void {
  const binding = getRequireAliasBinding(
    options.graph,
    options.node,
    options.tsModule,
  );
  if (binding !== undefined) options.reassigned.add(binding);
}

function getRequireAliasBinding(
  graph: RequireScopeGraph,
  node: ts.Expression,
  tsModule: typeof ts,
): RequireBinding | undefined {
  if (!tsModule.isIdentifier(node)) return undefined;
  const binding = resolveRequireBinding(graph, node, node.text);
  return asRequireAlias(binding);
}

function asRequireAlias(
  binding: RequireBinding | undefined,
): RequireBinding | undefined {
  if (binding === undefined) return undefined;
  return binding.kind === 'require-alias' ? binding : undefined;
}

const emptyReassignedBindings: ReadonlySet<RequireBinding> = new Set();

function collectReassignedBindings(
  graph: RequireScopeGraph,
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
): Set<RequireBinding> {
  const reassigned = new Set<RequireBinding>();
  const lastToken = tsModule.SyntaxKind.LastToken;
  const visit = (node: ts.Node): void => {
    if (node.kind <= lastToken) return;
    const target = getAssignmentTarget(node, tsModule);
    if (target !== null)
      recordReassignedBinding({ graph, node: target, reassigned, tsModule });
    tsModule.forEachChild(node, visit);
  };
  visit(sourceFile);
  return reassigned;
}

export function prepareRequireBindings(
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
  targetName?: string,
): PreparedRequireBindings {
  const graph = createRequireScopeGraph(sourceFile, tsModule, targetName);
  if (!graph.hasCreateRequireImport) {
    return { graph, reassigned: emptyReassignedBindings };
  }
  const hasAlias = hasRegisteredRequireAliases(graph, sourceFile, tsModule);
  return {
    graph,
    reassigned: hasAlias
      ? collectReassignedBindings(graph, sourceFile, tsModule)
      : emptyReassignedBindings,
  };
}

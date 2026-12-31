import type ts from 'typescript';
import {
  hasRegisteredCreateRequireDeclaration,
  registerBinding,
  visitBindingNames,
} from './require-binding-declarations';

export type BindingKind = 'create-require-import' | 'normal' | 'require-alias';

export interface RequireBinding {
  declarations: ts.Node[];
  kind: BindingKind;
}

export interface LexicalScope {
  bindings: Map<string, RequireBinding>;
  parent?: LexicalScope;
  type: 'block' | 'function' | 'root' | 'static-block';
}

export interface RequireScopeGraph {
  hasCreateRequireImport: boolean;
  nodeScopes: Map<ts.Node, LexicalScope>;
  root: LexicalScope;
}

export interface PreparedRequireBindings {
  graph: RequireScopeGraph;
  reassigned: ReadonlySet<RequireBinding>;
}

function createScope(
  type: LexicalScope['type'],
  parent?: LexicalScope,
): LexicalScope {
  return { bindings: new Map(), parent, type };
}

function registerFunctionParameters(
  node: ts.SignatureDeclaration,
  scope: LexicalScope,
  tsModule: typeof ts,
  targetName?: string,
): void {
  for (const parameter of node.parameters) {
    visitBindingNames(parameter.name, tsModule, (identifier) => {
      registerBinding(scope, identifier, 'normal', targetName);
    });
  }
}

function selectNodeScope(
  node: ts.Node,
  incoming: LexicalScope,
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
  targetName?: string,
): LexicalScope {
  const { SyntaxKind } = tsModule;
  switch (node.kind) {
    case SyntaxKind.FunctionExpression: {
      const scope = createScope('function', incoming);
      const functionNode = node as ts.FunctionExpression;
      if (functionNode.name !== undefined) {
        registerBinding(scope, functionNode.name, 'normal', targetName);
      }
      registerFunctionParameters(functionNode, scope, tsModule, targetName);
      return scope;
    }
    case SyntaxKind.FunctionDeclaration:
    case SyntaxKind.ArrowFunction:
    case SyntaxKind.MethodDeclaration:
    case SyntaxKind.Constructor:
    case SyntaxKind.GetAccessor:
    case SyntaxKind.SetAccessor:
    case SyntaxKind.CallSignature:
    case SyntaxKind.ConstructSignature:
    case SyntaxKind.MethodSignature:
    case SyntaxKind.IndexSignature:
    case SyntaxKind.FunctionType:
    case SyntaxKind.ConstructorType:
    case SyntaxKind.JSDocFunctionType:
    case SyntaxKind.JSDocSignature: {
      const scope = createScope('function', incoming);
      registerFunctionParameters(
        node as ts.SignatureDeclaration,
        scope,
        tsModule,
        targetName,
      );
      return scope;
    }
    case SyntaxKind.ClassStaticBlockDeclaration: {
      return createScope('static-block', incoming);
    }
    case SyntaxKind.CatchClause: {
      const scope = createScope('block', incoming);
      const declaration = (node as ts.CatchClause).variableDeclaration;
      if (declaration !== undefined) {
        visitBindingNames(declaration.name, tsModule, (identifier) => {
          registerBinding(scope, identifier, 'normal', targetName);
        });
      }
      return scope;
    }
    case SyntaxKind.ClassExpression: {
      const scope = createScope('block', incoming);
      const name = (node as ts.ClassExpression).name;
      if (name !== undefined) {
        registerBinding(scope, name, 'normal', targetName);
      }
      return scope;
    }
    case SyntaxKind.Block:
    case SyntaxKind.CaseBlock:
    case SyntaxKind.ClassDeclaration:
    case SyntaxKind.ForStatement:
    case SyntaxKind.ForInStatement:
    case SyntaxKind.ForOfStatement:
    case SyntaxKind.ModuleBlock: {
      return node === sourceFile ? incoming : createScope('block', incoming);
    }
    default: {
      return incoming;
    }
  }
}

export function walkRequireNodes<Context>(
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
  initial: Context,
  visit: (node: ts.Node, context: Context) => Context,
): void {
  const { LastToken, Identifier } = tsModule.SyntaxKind;
  const pending: { node: ts.Node; context: Context }[] = [
    { node: sourceFile, context: initial },
  ];
  const children: ts.Node[] = [];
  const collectChild = (child: ts.Node): void => {
    if (child.kind > LastToken || child.kind === Identifier)
      children.push(child);
  };
  while (pending.length > 0) {
    const { node, context } = pending.pop()!;
    const active = visit(node, context);
    if (node.kind <= LastToken) continue;
    tsModule.forEachChild(node, collectChild);
    while (children.length > 0) {
      pending.push({ node: children.pop()!, context: active });
    }
  }
}

function buildScopeGraph(
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
  targetName?: string,
): RequireScopeGraph {
  const root = createScope('root');
  const nodeScopes = new Map<ts.Node, LexicalScope>();
  const { SyntaxKind } = tsModule;
  const identifierKind = SyntaxKind.Identifier;
  let hasCreateRequireImport = false;
  walkRequireNodes(sourceFile, tsModule, root, (node, incoming) => {
    const kind = node.kind;
    if (kind === identifierKind) {
      if (
        targetName === undefined ||
        (node as ts.Identifier).text === targetName
      ) {
        nodeScopes.set(node, incoming);
      }
      return incoming;
    }
    if (
      hasRegisteredCreateRequireDeclaration(
        node,
        incoming,
        tsModule,
        targetName,
      )
    ) {
      hasCreateRequireImport = true;
    }
    return selectNodeScope(node, incoming, sourceFile, tsModule, targetName);
  });
  return { hasCreateRequireImport, nodeScopes, root };
}

export function resolveRequireBinding(
  graph: RequireScopeGraph,
  node: ts.Node,
  name: string,
): RequireBinding | undefined {
  let scope = graph.nodeScopes.get(node);
  while (scope !== undefined) {
    const binding = scope.bindings.get(name);
    if (binding !== undefined) return binding;
    scope = scope.parent;
  }
  return undefined;
}

export function createRequireScopeGraph(
  sourceFile: ts.SourceFile,
  tsModule: typeof ts,
  targetName?: string,
): RequireScopeGraph {
  return buildScopeGraph(sourceFile, tsModule, targetName);
}

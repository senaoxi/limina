import type ts from 'typescript';
import type {
  BindingKind,
  LexicalScope,
  RequireBinding,
} from './require-binding-scope';

export function visitBindingNames(
  name: ts.BindingName,
  tsModule: typeof ts,
  visitor: (identifier: ts.Identifier) => void,
): void {
  if (name.kind === tsModule.SyntaxKind.Identifier) {
    visitor(name as ts.Identifier);
    return;
  }
  const elements = (name as ts.ArrayBindingPattern | ts.ObjectBindingPattern)
    .elements;
  for (const element of elements) {
    if (element.kind === tsModule.SyntaxKind.OmittedExpression) continue;
    visitBindingNames(element.name, tsModule, visitor);
  }
}

export function registerBinding(
  scope: LexicalScope,
  identifier: ts.Identifier,
  kind: BindingKind = 'normal',
  targetName?: string,
): RequireBinding | undefined {
  const name = identifier.text;
  if (targetName !== undefined && name !== targetName) return undefined;
  const existing = scope.bindings.get(name);
  if (existing !== undefined) {
    existing.declarations.push(identifier);
    existing.kind = 'normal';
    return existing;
  }
  const binding = { declarations: [identifier], kind };
  scope.bindings.set(name, binding);
  return binding;
}

function getFunctionScope(scope: LexicalScope): LexicalScope {
  let current = scope;
  while (current.type === 'block' && current.parent !== undefined) {
    current = current.parent;
  }
  return current;
}

function registerVariableDeclarationList(
  node: ts.VariableDeclarationList,
  scope: LexicalScope,
  tsModule: typeof ts,
  targetName?: string,
): void {
  const isBlockScoped = (node.flags & tsModule.NodeFlags.BlockScoped) !== 0;
  const target = isBlockScoped ? scope : getFunctionScope(scope);
  for (const declaration of node.declarations) {
    visitBindingNames(declaration.name, tsModule, (identifier) => {
      registerBinding(target, identifier, 'normal', targetName);
    });
  }
}

function isCreateRequireModule(
  declaration: ts.ImportDeclaration,
  tsModule: typeof ts,
): boolean {
  return (
    tsModule.isStringLiteral(declaration.moduleSpecifier) &&
    (declaration.moduleSpecifier.text === 'module' ||
      declaration.moduleSpecifier.text === 'node:module')
  );
}

function hasCreateRequireImportBindings(
  node: ts.ImportDeclaration,
  scope: LexicalScope,
  tsModule: typeof ts,
  targetName?: string,
): boolean {
  const clause = node.importClause;
  if (clause === undefined || clause.isTypeOnly) return false;
  if (clause.name !== undefined) {
    registerBinding(scope, clause.name, 'normal', targetName);
  }
  const named = clause.namedBindings;
  if (named === undefined) return false;
  if (tsModule.isNamespaceImport(named)) {
    registerBinding(scope, named.name, 'normal', targetName);
    return false;
  }
  const isModuleImport =
    targetName === undefined && isCreateRequireModule(node, tsModule);
  let hasCreateRequireImport = false;
  for (const element of named.elements) {
    if (element.isTypeOnly) continue;
    const isCreateRequire =
      isModuleImport &&
      (element.propertyName?.text ?? element.name.text) === 'createRequire';
    if (isCreateRequire) hasCreateRequireImport = true;
    registerBinding(
      scope,
      element.name,
      isCreateRequire ? 'create-require-import' : 'normal',
      targetName,
    );
  }
  return hasCreateRequireImport;
}

export function hasRegisteredCreateRequireDeclaration(
  node: ts.Node,
  scope: LexicalScope,
  tsModule: typeof ts,
  targetName?: string,
): boolean {
  const { SyntaxKind } = tsModule;
  switch (node.kind) {
    case SyntaxKind.VariableDeclarationList: {
      registerVariableDeclarationList(
        node as ts.VariableDeclarationList,
        scope,
        tsModule,
        targetName,
      );
      return false;
    }
    case SyntaxKind.FunctionDeclaration: {
      const name = (node as ts.FunctionDeclaration).name;
      if (name !== undefined)
        registerBinding(scope, name, 'normal', targetName);
      return false;
    }
    case SyntaxKind.ClassDeclaration: {
      const name = (node as ts.ClassDeclaration).name;
      if (name !== undefined)
        registerBinding(scope, name, 'normal', targetName);
      return false;
    }
    case SyntaxKind.EnumDeclaration: {
      registerBinding(
        scope,
        (node as ts.EnumDeclaration).name,
        'normal',
        targetName,
      );
      return false;
    }
    case SyntaxKind.ImportDeclaration: {
      return hasCreateRequireImportBindings(
        node as ts.ImportDeclaration,
        scope,
        tsModule,
        targetName,
      );
    }
    case SyntaxKind.ImportEqualsDeclaration: {
      const declaration = node as ts.ImportEqualsDeclaration;
      if (!declaration.isTypeOnly) {
        registerBinding(scope, declaration.name, 'normal', targetName);
      }
      return false;
    }
    default: {
      return false;
    }
  }
}

import { resolveAstroSemanticToolchain } from '#checkers';
import {
  readAnalysisFileDigest,
  readAnalysisInput,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { isPlainRecord } from '#utils/values';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { types } from 'node:util';
import { ResolverFactory } from 'oxc-resolver';
import ts from 'typescript';
import { resolveSvelteSemanticToolchain } from '../svelte-semantic/toolchain';
import { EpochInputs } from './epoch-inputs';
import { analysisHash } from './identity';
import { packageLocation } from './package-inputs';

interface ToolSelection {
  packages: [string, string][];
  entries: string[];
  files: string[];
}

export interface FrameworkTools {
  identity: string;
  files: string[];
  lookups: string[];
  realpaths: string[];
  isCurrent(): boolean;
}

function astroTransformSelection(
  paths: ReturnType<typeof resolveAstroSemanticToolchain>['paths'],
  runtimeModules: ReturnType<
    typeof resolveAstroSemanticToolchain
  >['runtimeModules'],
): { packagePair: [string, string]; wasmFile: string } {
  if (paths.astro2tsx !== undefined) {
    const astro2tsx = runtimeModules.find(
      (entry) => entry.specifier === '@astrojs/astro2tsx',
    );
    if (astro2tsx === undefined)
      throw new Error('Unobserved Astro astro2tsx entry.');
    return {
      packagePair: [paths.languageServer, paths.astro2tsx],
      wasmFile: path.resolve(
        path.dirname(astro2tsx.file),
        'astro2tsx.wasm32-wasi.wasm',
      ),
    };
  }
  if (paths.compiler === undefined)
    throw new Error('Unobserved Astro compiler manifest.');
  const compiler = runtimeModules.find(
    (entry) => entry.specifier === '@astrojs/compiler/sync',
  );
  if (compiler === undefined)
    throw new Error('Unobserved Astro compiler entry.');
  return {
    packagePair: [paths.languageServer, paths.compiler],
    wasmFile: path.resolve(path.dirname(compiler.file), '../astro.wasm'),
  };
}

function astroTools(root: string): ToolSelection {
  const { paths, runtimeModules } = resolveAstroSemanticToolchain(root);
  const transform = astroTransformSelection(paths, runtimeModules);
  const project = path.join(root, 'package.json');
  return {
    packages: [
      [project, paths.astro],
      [project, paths.check],
      [project, paths.leafTypeScript],
      [paths.check, paths.languageServer],
      [paths.check, paths.typeScript],
      transform.packagePair,
      [paths.languageServer, paths.languageCore],
      [paths.languageServer, paths.volarKit],
      [paths.languageServer, paths.vscodeUri],
      [paths.volarKit, paths.volarTypeScript],
      [paths.volarKit, paths.kitTypeScript],
    ],
    entries: runtimeModules.map((entry) => entry.file),
    // Both Astro transform backends open their WASM binary outside require().
    files: [
      ...Object.values(paths).filter(
        (value): value is string => value !== undefined,
      ),
      transform.wasmFile,
    ],
  };
}

function svelteTools(root: string): ToolSelection {
  const { compilerPath, transformPath, typeScriptPath } =
    resolveSvelteSemanticToolchain(root);
  const entries = [compilerPath, transformPath, typeScriptPath];
  const project = path.join(root, 'package.json');
  return {
    entries,
    files: [],
    packages: entries.map((entry) => [project, entry]),
  };
}

interface QualifiedPackageInfo {
  readonly location: string;
  readonly manifest: string;
  readonly name: string;
}

function resolvePackageInfo(
  file: string,
  files?: Set<string>,
): QualifiedPackageInfo | undefined {
  const normalized = normalizeAbsolutePath(file);
  const location = packageLocation(normalized);
  if (location !== undefined) {
    return {
      location,
      manifest: normalizeAbsolutePath(path.join(location, 'package.json')),
      name: location.slice(
        location.lastIndexOf('/node_modules/') + '/node_modules/'.length,
      ),
    };
  }
  let directory = path.dirname(normalized);
  let previous = '';
  while (directory !== previous) {
    const manifest = path.join(directory, 'package.json');
    if (ts.sys.fileExists(manifest)) {
      const normalizedManifest = normalizeAbsolutePath(manifest);
      files?.add(normalizedManifest);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(manifest, 'utf8'));
      } catch {
        return undefined;
      }
      if (
        isPlainRecord(parsed) &&
        typeof parsed.name === 'string' &&
        parsed.name.length > 0
      ) {
        return {
          location: normalizeAbsolutePath(directory),
          manifest: normalizedManifest,
          name: parsed.name,
        };
      }
    }
    previous = directory;
    directory = path.dirname(directory);
  }
  return undefined;
}

function hasQualifiedPackage(
  parent: string,
  file: string,
  lookups: Set<string>,
  files: Set<string>,
  realpaths: Set<string>,
): boolean {
  const target = resolvePackageInfo(file, files);
  if (target === undefined) return false;
  files.add(target.manifest);
  if (normalizeAbsolutePath(parent) === target.manifest) return true;
  const owner = resolvePackageInfo(parent);
  if (owner !== undefined && target.location === owner.location) return true;
  const directories = createRequire(parent).resolve.paths(target.name) ?? [];
  for (const directory of directories) {
    const candidate = path.join(directory, target.name, 'package.json');
    lookups.add(candidate);
    if (!ts.sys.fileExists(candidate)) continue;
    if (
      normalizeAbsolutePath(realpathSync.native(candidate)) !== target.manifest
    )
      return false;
    realpaths.add(candidate);
    return true;
  }
  return false;
}

function isEsmPackageFile(file: string): boolean {
  if (file.endsWith('.mjs')) return true;
  if (file.endsWith('.cjs')) return false;
  let directory = path.dirname(normalizeAbsolutePath(file));
  let previous = '';
  while (directory !== previous) {
    const manifest = path.join(directory, 'package.json');
    if (ts.sys.fileExists(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as {
          type?: unknown;
        };
        return parsed.type === 'module';
      } catch {
        return false;
      }
    }
    previous = directory;
    directory = path.dirname(directory);
  }
  return false;
}

function staticModuleSpecifier(node: ts.Node): ts.Expression | undefined {
  return ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
    ? node.moduleSpecifier
    : undefined;
}

function readStaticEsmSpecifiers(file: string): string[] | undefined {
  const sourceFile = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const specifiers: string[] = [];
  let isUnsupported = false;
  const visit = (node: ts.Node): void => {
    if (isUnsupported) return;
    const moduleSpecifier = staticModuleSpecifier(node);
    if (moduleSpecifier !== undefined) {
      if (!ts.isStringLiteral(moduleSpecifier)) {
        isUnsupported = true;
        return;
      }
      specifiers.push(moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      isUnsupported = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return isUnsupported ||
    specifiers.some(
      (specifier) => specifier === 'module' || specifier === 'node:module',
    )
    ? undefined
    : specifiers;
}

interface ModuleWalkState {
  children: Map<string, string[]>;
  esmPending: string[];
  esmResolver?: ResolverFactory;
  files: Set<string>;
  loadedModules: Map<NodeJS.Module, NodeJS.Module[]>;
  lookups: Set<string>;
  modules: NodeJS.Require['cache'];
  pending: string[];
  realpaths: Set<string>;
}

function collectEsmImports(
  file: string,
  state: ModuleWalkState,
): string[] | undefined {
  if (file.endsWith('.json')) return [];
  const specifiers = readStaticEsmSpecifiers(file);
  if (specifiers === undefined) return undefined;
  state.esmResolver ??= new ResolverFactory({
    conditionNames: ['node', 'import'],
    mainFields: [],
  });
  const imports = new Set<string>();
  for (const specifier of specifiers) {
    if (isBuiltin(specifier)) continue;
    const resolved = state.esmResolver.sync(path.dirname(file), specifier);
    if (resolved.path === undefined) return undefined;
    const target = path.normalize(realpathSync.native(resolved.path));
    if (
      target.endsWith('.node') ||
      !hasQualifiedPackage(
        file,
        target,
        state.lookups,
        state.files,
        state.realpaths,
      )
    )
      return undefined;
    imports.add(target);
    const cached = state.modules[target];
    if (
      cached?.loaded &&
      !types.isModuleNamespaceObject(cached.exports) &&
      !target.endsWith('.json')
    ) {
      state.pending.push(target);
    } else if (target.endsWith('.json') || isEsmPackageFile(target)) {
      state.esmPending.push(target);
    } else {
      state.pending.push(target);
    }
  }
  return [...imports].sort(compareCodeUnits);
}

function isWalkedLoadedClosure(state: ModuleWalkState): boolean {
  while (state.pending.length > 0 || state.esmPending.length > 0) {
    if (state.pending.length > 0) {
      const file = state.pending.pop()!;
      if (state.children.has(file)) continue;
      const loaded = state.modules[file];
      if (!loaded?.loaded || file.endsWith('.node')) return false;
      if (types.isModuleNamespaceObject(loaded.exports)) {
        state.loadedModules.set(loaded, [...loaded.children]);
        state.esmPending.push(file);
        continue;
      }
      const imports = loaded.children
        .map((child) => child.filename)
        .sort(compareCodeUnits);
      if (
        imports.some(
          (child) =>
            !hasQualifiedPackage(
              file,
              child,
              state.lookups,
              state.files,
              state.realpaths,
            ),
        )
      )
        return false;
      state.children.set(file, imports);
      state.loadedModules.set(loaded, [...loaded.children]);
      state.files.add(file);
      state.pending.push(...imports);
      continue;
    }
    const file = state.esmPending.pop()!;
    if (state.children.has(file)) continue;
    if (file.endsWith('.node')) return false;
    const imports = collectEsmImports(file, state);
    if (imports === undefined) return false;
    state.children.set(file, imports);
    state.files.add(file);
  }
  return true;
}

/**
Only an eligible current project can select executable toolchain modules.
The persisted graph stores their fingerprint and physical read receipts.
*/
export function readFrameworkTools(
  family: 'astro' | 'svelte',
  packageRoot: string,
): FrameworkTools | undefined {
  try {
    const selected =
      family === 'astro' ? astroTools(packageRoot) : svelteTools(packageRoot);
    const modules = createRequire(path.join(packageRoot, 'package.json')).cache;
    const files = new Set([
      ...selected.files,
      path.join(packageRoot, 'package.json'),
    ]);
    const lookups = new Set<string>();
    const realpaths = new Set<string>();
    if (
      selected.packages.some(
        ([parent, file]) =>
          !hasQualifiedPackage(parent, file, lookups, files, realpaths),
      )
    )
      return undefined;
    const state: ModuleWalkState = {
      children: new Map<string, string[]>(),
      esmPending: [],
      files,
      loadedModules: new Map<NodeJS.Module, NodeJS.Module[]>(),
      lookups,
      modules,
      pending: selected.entries.map((file) => path.normalize(file)),
      realpaths,
    };
    if (!isWalkedLoadedClosure(state)) return undefined;
    const installation = {
      files: [...files].sort(compareCodeUnits),
      lookups: [...lookups].sort(compareCodeUnits),
      realpaths: [...realpaths].sort(compareCodeUnits),
    };
    return {
      ...installation,
      // A framework may require another transform while preparing a component.
      // Previously qualified file and lookup receipts cover the original closure.
      isCurrent: () =>
        state.loadedModules
          .entries()
          .every(
            ([loaded, previous]) =>
              modules[loaded.filename] === loaded &&
              loaded.children.length === previous.length &&
              previous.every(
                (child, index) => child === loaded.children[index],
              ),
          ),
      identity: analysisHash([
        family,
        selected,
        Object.fromEntries(state.children),
        installation,
      ]),
    };
  } catch {
    return undefined;
  }
}

function canReplayToolDigests(
  tools: FrameworkTools,
  previous: EpochInputs,
): boolean {
  const digests = previous
    .snapshot()
    ?.filter((read) => read.descriptor.kind === 'file-digest');
  if (
    digests?.length !== tools.files.length ||
    digests.some((read, index) => read.path !== tools.files[index])
  )
    return false;
  const verified = new EpochInputs();
  if (!verified.validateSynchronous(digests)) return false;
  verified.publish();
  return true;
}

export function observeFrameworkTools(
  tools: FrameworkTools,
  previous?: EpochInputs,
): void {
  for (const file of tools.lookups)
    readAnalysisInput(file, () => ts.sys.fileExists(file), 'file');
  if (ts.sys.realpath !== undefined) {
    const { realpath } = ts.sys;
    for (const file of tools.realpaths)
      readAnalysisInput(file, () => realpath(file), 'realpath');
  }
  if (previous && canReplayToolDigests(tools, previous)) return;
  for (const file of tools.files) readAnalysisFileDigest(file);
}

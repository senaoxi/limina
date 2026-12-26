import ts from 'typescript';
import { nativeCompilerApi } from './native-program-api';

interface LibraryCatalogApi {
  getLibraryNameFromLibFileName(fileName: string): string;
  getInferredLibraryNameResolveFrom(
    options: ts.CompilerOptions,
    currentDirectory: string,
    fileName: string,
  ): string;
  combinePaths(directory: string, fileName: string): string;
  forEachAncestorDirectory(
    directory: string,
    callback: (directory: string) => true | undefined,
  ): true | undefined;
}

export function libraryCatalog(
  compiler: typeof ts,
): LibraryCatalogApi | undefined {
  if (compiler !== ts || !['5.9.3', '6.0.3'].includes(compiler.version))
    return undefined;
  const api = compiler as typeof ts & Partial<LibraryCatalogApi>;
  return typeof api.getLibraryNameFromLibFileName === 'function' &&
    typeof api.getInferredLibraryNameResolveFrom === 'function' &&
    typeof api.combinePaths === 'function' &&
    typeof api.forEachAncestorDirectory === 'function'
    ? (api as LibraryCatalogApi)
    : undefined;
}

interface Scope {
  directories: Set<string>;
  files: Set<string>;
}

const systemDirectoryExists = ts.sys.directoryExists;
const systemFileExists = ts.sys.fileExists;
const lookupCatalogs = new Map<string, Map<string, Scope>>();

// Let the selected compiler enumerate its own Node10 candidates, including
// sibling files and @types. Only the shape survives, never a filesystem result.
function lookupScopes(names: string[]): Map<string, Scope> | undefined {
  const key = JSON.stringify(names);
  const known = lookupCatalogs.get(key);
  if (known !== undefined) return known;
  const scopes = new Map<string, Scope>();
  let isComplete = true;
  const host: ts.ModuleResolutionHost = {
    fileExists(file) {
      const [, root, scope, entry, ...rest] = file.split('/');
      if (root !== 'node_modules' || !scope || !entry) {
        isComplete = false;
        return false;
      }
      const candidates = scopes.get(scope) ?? {
        files: new Set<string>(),
        directories: new Set<string>(),
      };
      scopes.set(scope, candidates);
      if (rest.length > 0) candidates.directories.add(entry);
      else candidates.files.add(entry);
      return false;
    },
    readFile(): string | undefined {
      isComplete = false;
      return undefined;
    },
  };
  const api = nativeCompilerApi(ts);
  const cache = ts.createModuleResolutionCache('/', (file) => file);
  for (const name of names) {
    const result = api.resolveLibrary(name, '/lookup.ts', {}, host, cache);
    if (!isComplete || result.resolvedModule) return undefined;
  }
  if (scopes.size === 0) return undefined;
  lookupCatalogs.set(key, scopes);
  return scopes;
}

export function areLibraryReplacementsAbsent(
  catalog: LibraryCatalogApi,
  host: ts.ModuleResolutionHost,
  cwd: string,
  names: string[],
  absentRoots?: Set<string>,
): boolean {
  if (
    ts.sys.fileExists !== systemFileExists ||
    ts.sys.directoryExists !== systemDirectoryExists
  )
    return false;
  const scopes = lookupScopes(names);
  const directoryExists = host.directoryExists?.bind(host);
  if (!scopes || !directoryExists) return false;
  // A missing parent proves every candidate below it absent. A possible
  // package, manifest redirect or file requires the real per-name resolver.
  return !catalog.forEachAncestorDirectory(
    cwd,
    (ancestor): true | undefined => {
      const modules = catalog.combinePaths(ancestor, 'node_modules');
      if (!absentRoots?.has(modules) && directoryExists(modules)) {
        for (const [scope, candidates] of scopes) {
          const folder = catalog.combinePaths(modules, scope);
          if (!directoryExists(folder)) continue;
          for (const entry of candidates.directories)
            if (directoryExists(catalog.combinePaths(folder, entry)))
              return true;
          for (const entry of candidates.files)
            if (host.fileExists(catalog.combinePaths(folder, entry)))
              return true;
        }
      }
      absentRoots?.add(modules);
      return undefined;
    },
  );
}

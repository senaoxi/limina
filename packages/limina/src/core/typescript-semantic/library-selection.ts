import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import type ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import { recordBatchProgram } from '../analysis-cache/batch-observation';
import { analysisHash } from '../analysis-cache/identity';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import { observeWork, profileContextScope } from '../analysis-profile';
import { traceProgramCreation } from '../incremental-program';
import { areLibraryReplacementsAbsent, libraryCatalog } from './library-lookup';
import { nativeLibraryFileNames } from './native-library-api';
import {
  nativeCompilerApi,
  type NativeLibraryHost,
  type NativeObservedProgram,
} from './native-program-api';
import { observedResolutionHost } from './observed-resolution-host';
import { withVirtualResolutionFiles } from './virtual-resolution-host';

export interface LibrarySelection {
  fileName: string;
  libraryName: string;
  target: string;
  replacement: boolean;
}
export interface LibrarySelectionInput {
  kind: 'source' | 'projection';
  compiler: typeof ts;
  configPath: string;
  libReplacement: boolean | undefined;
  cache?: NativeAnalysisCache;
  files?: ReadonlyMap<string, string>;
  preparationCatalog?: true;
  // Only shared within one synchronous recheck of the same physical view.
  absentRoots?: Set<string>;
  profile?: { sourceConfigPath: string; checker: string };
}

function resolveLibrary(
  input: LibrarySelectionInput,
  host: ts.ModuleResolutionHost,
  request: Parameters<NativeLibraryHost['resolveLibrary']>,
): ts.ResolvedModuleWithFailedLookupLocations {
  const [name, from, options] = request;
  const resolve = (host: ts.ModuleResolutionHost) =>
    nativeCompilerApi(input.compiler).resolveLibrary(
      name,
      from,
      options,
      host,
      input.compiler.createModuleResolutionCache(
        path.dirname(from),
        (file) => file,
      ),
    );
  const configPaths = input.cache?.configClosures.get(input.configPath) ?? [
    input.configPath,
  ];
  return input.kind === 'projection' ||
    input.cache === undefined ||
    input.files?.size
    ? resolve(host)
    : input.cache.query({
        contextId: analysisHash(['library-selection', input.compiler.version]),
        file: input.configPath,
        identity: {
          name,
          from,
          libReplacement: input.libReplacement,
          configPaths,
        },
        configPaths,
        retain: true,
        host,
        resolve,
      });
}

/**
 * Query the compiler's finite library catalog, not a source dependency graph.
 * Replacement resolution depends on config location and libReplacement; TS
 * supplies its version-specific default, library names, and fallback targets.
 * No library or user source is loaded, checked, or promoted into Native facts.
 */
export function collectLibrarySelections(
  input: LibrarySelectionInput,
): LibrarySelection[] {
  const { compiler, configPath } = input;
  const libraryFiles = nativeLibraryFileNames(compiler);
  const options: ts.CompilerOptions = {
    configFilePath: configPath,
    libReplacement: input.libReplacement,
    lib: libraryFiles,
    types: [],
  };
  // Source reads establish freshness. Candidate reads are revalidated against
  // staged/materialized bindings, not retained as pre-materialization FS facts.
  const host = withVirtualResolutionFiles(
    input.kind === 'source'
      ? observedResolutionHost(compiler, configPath)
      : {
          ...compiler.sys,
          getCurrentDirectory: () => path.dirname(configPath),
        },
    input.files,
  );
  const baseHost = { ...compiler.createCompilerHost(options), ...host };
  const catalog = input.preparationCatalog
    ? libraryCatalog(compiler)
    : undefined;
  if (catalog !== undefined && baseHost.getDefaultLibLocation) {
    // pathForLibFileWorker changed the default from enabled to disabled in TS 6.
    if (!(options.libReplacement ?? compiler.version === '5.9.3')) return [];
    const directory = baseHost.getDefaultLibLocation();
    const cwd = baseHost.getCurrentDirectory();
    const names = libraryFiles.map((file) =>
      catalog.getLibraryNameFromLibFileName(file),
    );
    const areAbsent =
      !input.files?.size &&
      areLibraryReplacementsAbsent(
        catalog,
        host,
        cwd,
        names,
        input.absentRoots,
      );
    return libraryFiles.map((fileName, index) => {
      const libraryName = names[index]!;
      const resolvedModule = areAbsent
        ? undefined
        : resolveLibrary(input, host, [
            libraryName,
            catalog.getInferredLibraryNameResolveFrom(options, cwd, fileName),
            options,
            fileName,
          ]).resolvedModule;
      return {
        fileName,
        libraryName,
        target: normalizeAbsolutePath(
          resolvedModule?.resolvedFileName ??
            catalog.combinePaths(directory, fileName),
        ),
        replacement: resolvedModule !== undefined,
      };
    });
  }
  const names = new Map<string, string>();
  const probe = path.join(path.dirname(configPath), '__library_selection__.ts');
  const compilerHost: NativeLibraryHost = {
    ...baseHost,
    useCaseSensitiveFileNames: () => compiler.sys.useCaseSensitiveFileNames,
    getSourceFile: (file) =>
      file === probe
        ? compiler.createSourceFile(file, '', compiler.ScriptTarget.Latest)
        : undefined,
    resolveLibrary: (...request) => {
      names.set(request[3], request[0]);
      return resolveLibrary(input, host, request);
    },
  };
  const observer = currentProfile();
  const scope =
    input.profile === undefined
      ? undefined
      : profileContextScope(observer, {
          instance: input,
          configPath: input.profile.sourceConfigPath,
          checker: input.profile.checker,
          provider: 'typescript',
          role: `library-${input.kind}`,
        });
  const program = observeWork(
    observer,
    'library-selection-program-create',
    () => {
      recordBatchProgram();
      return traceProgramCreation(
        () => ({
          category: 'library',
          config: input.profile?.sourceConfigPath ?? configPath,
          role: input.kind,
          pass: 1,
          roots: [probe],
        }),
        () =>
          compiler.createProgram({
            rootNames: [probe],
            options,
            host: compilerHost,
          }),
      );
    },
    scope,
  ) as NativeObservedProgram;
  return [...names].map(([fileName, libraryName]) => {
    const selection = program.resolvedLibReferences?.get(fileName);
    if (selection === undefined)
      throw new Error(`Compiler library selection unavailable: ${fileName}`);
    return {
      fileName,
      libraryName,
      target: normalizeAbsolutePath(selection.actual),
      replacement: selection.resolution.resolvedModule !== undefined,
    };
  });
}

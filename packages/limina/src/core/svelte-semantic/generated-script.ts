import { normalizeAbsolutePath } from '#utils/path';
import { TraceMap } from '@jridgewell/trace-mapping';
import path from 'node:path';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import { copyVirtualFiles } from '../../domain/artifacts/virtual-files';
import { observeWork, profileContextScope } from '../analysis-profile';
import {
  type FrameworkCompilerRequest,
  FrameworkCompilerRequests,
} from '../framework-semantic/compiler-requests';
import type { FrameworkRuntimeModuleResolver } from '../framework-semantic/runtime-dependencies';
import { buildLineStarts } from '../import-analysis/records';
import { TypeScriptInclusionLedger } from '../typescript-semantic/admission';
import {
  observeNativeHostInputs,
  observePhysicalTypeScriptReads,
} from '../typescript-semantic/native-host-inputs';
import { NativeObservationError } from '../typescript-semantic/native-observation-failure';
import { observedResolutionHost } from '../typescript-semantic/observed-resolution-host';
import { getCompilerReferenceForModuleQuery } from '../typescript-semantic/reference-redirect';
import { resolveModuleWithOrigin } from '../typescript-semantic/resolution-origin';
import { runtimeModuleResolutionMode } from '../typescript-semantic/runtime-module-queries';
import {
  type ParsedSupportSourceFile,
  prepareTypeScriptSupportInputs,
} from '../typescript-semantic/support-inputs';
import { withVirtualResolutionFiles } from '../typescript-semantic/virtual-resolution-host';
import { createWorkspaceSourceBoundary } from '../typescript-semantic/workspace-source-boundary';
import { createSvelteResolutionHost } from './module-resolution';
import type { SvelteSemanticToolchain } from './toolchain';
import type { SvelteSemanticProject } from './types';

export interface GeneratedSemanticScript {
  resolutionHost: ts.ModuleResolutionHost;
  resolutionCache: ts.ModuleResolutionCache;
  filePath: string;
  lineStarts: readonly number[];
  sourceFile: ts.SourceFile;
  trace: TraceMap;
}

export interface SvelteBoundedProgram {
  compilerRequests: FrameworkCompilerRequests;
  program: ts.Program;
  resolveRuntimeModule: FrameworkRuntimeModuleResolver;
}

export interface SvelteSharedResolution {
  cache: ts.ModuleResolutionCache;
  host: ts.ModuleResolutionHost;
}

export function createSvelteSharedResolution(
  project: SvelteSemanticProject,
  toolchain: SvelteSemanticToolchain,
): SvelteSharedResolution {
  return {
    host: withVirtualResolutionFiles(
      createSvelteResolutionHost(toolchain.tsModule),
      project.virtualFiles,
    ),
    cache: toolchain.tsModule.createModuleResolutionCache(
      path.dirname(project.configPath),
      (fileName) => fileName,
      project.options,
    ),
  };
}

export function createGeneratedSemanticScript(options: {
  filePath: string;
  generated: Pick<
    ReturnType<SvelteSemanticToolchain['transform']>,
    'code' | 'map'
  >;
  resolution?: SvelteSharedResolution;
  toolchain: SvelteSemanticToolchain;
  project: SvelteSemanticProject;
}): GeneratedSemanticScript {
  const filePath = `${options.filePath}.tsx`;
  const resolution =
    options.resolution ??
    createSvelteSharedResolution(options.project, options.toolchain);
  const sourceFile = options.toolchain.tsModule.createSourceFile(
    filePath,
    options.generated.code,
    options.toolchain.tsModule.ScriptTarget.Latest,
    true,
    options.toolchain.tsModule.ScriptKind.TSX,
  );
  sourceFile.impliedNodeFormat =
    options.toolchain.tsModule.getImpliedNodeFormatForFile(
      filePath as ts.Path,
      undefined,
      observedResolutionHost(
        options.toolchain.tsModule,
        options.project.configPath,
      ),
      options.project.options,
    );
  return {
    resolutionHost: resolution.host,
    resolutionCache: resolution.cache,
    filePath,
    lineStarts: buildLineStarts(options.generated.code),
    sourceFile,
    trace: new TraceMap({ ...options.generated.map, version: 3 as const }),
  };
}

function consumeCachedSourceFile(
  parsedSourceFiles: Map<string, ParsedSupportSourceFile>,
  fileName: string,
  languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions,
): ts.SourceFile | undefined {
  const cached = parsedSourceFiles.get(fileName);
  if (cached === undefined) return undefined;
  const requestedLanguageVersion =
    typeof languageVersionOrOptions === 'number'
      ? languageVersionOrOptions
      : languageVersionOrOptions.languageVersion;
  const requestedFormat =
    typeof languageVersionOrOptions === 'number'
      ? undefined
      : languageVersionOrOptions.impliedNodeFormat;
  if (
    cached.languageVersion !== requestedLanguageVersion ||
    cached.impliedNodeFormat !== requestedFormat ||
    (typeof languageVersionOrOptions !== 'number' &&
      (languageVersionOrOptions.jsDocParsingMode !== undefined ||
        languageVersionOrOptions.setExternalModuleIndicator !== undefined))
  )
    return undefined;
  parsedSourceFiles.delete(fileName);
  return cached.sourceFile;
}

function createOverlayHost(options: {
  generatedScripts?: ReadonlyMap<string, GeneratedSemanticScript>;
  parsedSourceFiles?: Map<string, ParsedSupportSourceFile>;
  physicalRequestRoots?: ReadonlySet<string>;
  project: SvelteSemanticProject;
  toolchain: SvelteSemanticToolchain;
}): ts.CompilerHost {
  const tsModule = options.toolchain.tsModule;
  const generatedScripts = options.generatedScripts;
  const physical = tsModule.createCompilerHost(options.project.options, true);
  observeNativeHostInputs(physical, tsModule === ts);
  if (tsModule === ts)
    observePhysicalTypeScriptReads(physical, options.project.virtualFiles);
  const host = withVirtualResolutionFiles(
    physical,
    options.project.virtualFiles,
  );
  if (options.project.references !== undefined)
    (
      host as ts.CompilerHost & {
        useSourceOfProjectReferenceRedirect(): boolean;
      }
    ).useSourceOfProjectReferenceRedirect = () => true;
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  const componentHost = createSvelteResolutionHost(tsModule);
  host.fileExists = (fileName) =>
    generatedScripts?.has(normalizeAbsolutePath(fileName)) === true ||
    fileExists(fileName) ||
    componentHost.fileExists(fileName);
  host.readFile = (fileName) =>
    generatedScripts?.get(normalizeAbsolutePath(fileName))?.sourceFile.text ??
    readFile(fileName);
  host.getSourceFile = (...arguments_) => {
    const name = normalizeAbsolutePath(arguments_[0]);
    const generated = generatedScripts?.get(name);
    if (generated !== undefined) return generated.sourceFile;
    let text = options.project.virtualFiles?.get(name);
    if (text === undefined) {
      if (!options.physicalRequestRoots?.has(name)) {
        const cached =
          options.parsedSourceFiles === undefined
            ? undefined
            : consumeCachedSourceFile(
                options.parsedSourceFiles,
                arguments_[0],
                arguments_[1],
              );
        return cached ?? getSourceFile(...arguments_);
      }
      // TypeScript's default getSourceFile turns read failures into empty source.
      text = readFile(name);
    }
    return text === undefined
      ? undefined
      : tsModule.createSourceFile(name, text, arguments_[1], true);
  };
  return host;
}

export function nativeSvelteRequestRoots(
  project: SvelteSemanticProject,
): Set<string> {
  return new Set(
    project.fileNames.filter(
      (file) => /\.[cm]?[jt]sx?$/iu.test(file) && !/\.d\.[cm]?ts$/iu.test(file),
    ),
  );
}

/** Native roots in a Svelte execution view still issue real Compiler requests.
 * The component host qualifies source associations without loading foreign
 * implementations into the bounded Program. */
export function observeSvelteNativeComponentRequests(
  project: SvelteSemanticProject,
  toolchain: SvelteSemanticToolchain,
  getSharedProgram?: () => SvelteBoundedProgram,
): FrameworkCompilerRequest[] {
  if (project.options.noResolve) return [];
  const physicalRequestRoots = nativeSvelteRequestRoots(project);
  const roots = [...physicalRequestRoots];
  let shared: SvelteBoundedProgram | undefined;
  const requests: FrameworkCompilerRequest[] = [];
  for (const file of roots) {
    let bounded: SvelteBoundedProgram;
    if (project.virtualFiles?.has(file)) {
      // This importer uses physical source. Its peers still see their overlays.
      const virtualFiles = copyVirtualFiles(project.virtualFiles);
      virtualFiles.delete(file);
      bounded = createBoundedProgram({
        project: { ...project, virtualFiles },
        toolchain,
        physicalRequestRoots,
      });
    } else {
      shared ??=
        getSharedProgram?.() ??
        createBoundedProgram({
          project,
          toolchain,
          physicalRequestRoots,
        });
      bounded = shared;
    }
    const source = bounded.program.getSourceFile(file);
    // Package-ID redirects can expose another root's AST under this filename.
    if (
      source === undefined ||
      normalizeAbsolutePath(source.fileName) !== file ||
      ('redirectInfo' in source && source.redirectInfo !== undefined)
    )
      throw new NativeObservationError(
        'unsupported',
        `Svelte execution Program lacks the physical root: ${file}`,
      );
    for (const request of bounded.compilerRequests.collect(
      bounded.program,
      source,
    ))
      if (request.role === 'import' && request.raw !== undefined)
        requests.push(request);
  }
  return requests;
}

export function createBoundedProgram(options: {
  generated?: GeneratedSemanticScript;
  generatedScripts?: readonly GeneratedSemanticScript[];
  physicalRequestRoots?: ReadonlySet<string>;
  project: SvelteSemanticProject;
  toolchain: SvelteSemanticToolchain;
}): SvelteBoundedProgram {
  const scripts =
    options.generatedScripts ??
    (options.generated === undefined ? [] : [options.generated]);
  const generatedScripts =
    scripts.length === 0
      ? undefined
      : new Map(
          scripts.map((script) => [
            normalizeAbsolutePath(script.filePath),
            script,
          ]),
        );
  const nativeRoots = options.project.fileNames.filter(
    (fileName) => !/\.(?:astro|svelte|vue)$/iu.test(fileName),
  );
  const project = {
    configPath: options.project.configPath,
    fileNames: [...nativeRoots, ...scripts.map((script) => script.filePath)],
    options: options.project.options,
    workspaceSourceBoundary: createWorkspaceSourceBoundary([]),
  };
  const tsModule = options.toolchain.tsModule;
  const compilerRequests = new FrameworkCompilerRequests(
    tsModule,
    project.configPath,
  );
  const admission = new TypeScriptInclusionLedger(project, tsModule);
  const parsedSourceFiles = new Map<string, ParsedSupportSourceFile>();
  const raw = createOverlayHost({
    ...options,
    generatedScripts,
    parsedSourceFiles,
  });
  const resolutionCache = tsModule.createModuleResolutionCache(
    raw.getCurrentDirectory(),
    (fileName) => raw.getCanonicalFileName(fileName),
    project.options,
  );
  const resolve = (
    specifier: string,
    containingFile: string,
    compilerOptions: ts.CompilerOptions,
    redirect: ts.ResolvedProjectReference | undefined,
    mode: ts.ResolutionMode,
  ) =>
    resolveModuleWithOrigin(
      tsModule,
      specifier,
      containingFile,
      compilerOptions,
      raw,
      resolutionCache,
      redirect,
      mode,
    );
  const host: ts.CompilerHost = {
    ...raw,
    getSourceFile: (...arguments_) => {
      const file = arguments_[0];
      const isAllowed =
        (file.endsWith('.json') &&
          options.project.virtualFiles?.has(normalizeAbsolutePath(file))) ||
        isAdmittedSource(admission, file);
      return isAllowed ? raw.getSourceFile(...arguments_) : undefined;
    },
    resolveModuleNameLiterals: (...arguments_) => {
      const [
        literals,
        containingFile,
        redirected,
        compilerOptions,
        sourceFile,
      ] = arguments_;
      return literals.map((literal) => {
        const result = resolve(
          literal.text,
          containingFile,
          compilerOptions,
          redirected,
          tsModule.getModeForUsageLocation(
            sourceFile,
            literal,
            compilerOptions,
          ),
        );
        compilerRequests.observe({
          source: sourceFile,
          literal,
          options: compilerOptions,
          redirect: redirected,
          result,
        });
        const target = result.resolvedModule;
        if (
          target === undefined ||
          admission.allowModuleTarget(target, containingFile)
        )
          return result;
        admission.exclude(target.resolvedFileName);
        return { ...result, resolvedModule: undefined };
      });
    },
  };
  let program: ts.Program;
  const observer = currentProfile();
  const scope =
    observer === undefined
      ? undefined
      : profileContextScope(observer, {
          instance: scripts.length === 1 ? scripts[0]! : options.project,
          configPath: project.configPath,
          checker: 'svelte-check',
          provider: 'svelte',
          role: scripts.length === 0 ? 'source' : 'component',
        });
  let pass = 0;
  do {
    prepareTypeScriptSupportInputs({
      admission,
      host: raw,
      moduleResolutionCache: resolutionCache,
      parsedSourceFiles,
      project,
      tsModule,
    });
    admission.beginProgram();
    const request = {
      host,
      options: project.options,
      rootNames: project.fileNames,
      projectReferences:
        options.project.references === undefined
          ? undefined
          : [...options.project.references],
    };
    program =
      observer === undefined
        ? tsModule.createProgram(request)
        : observeWork(
            observer,
            'svelte-program-create',
            () => tsModule.createProgram(request),
            scope,
            ++pass,
            'computed',
          );
    parsedSourceFiles.clear();
    if (admission.hasExcluded())
      prepareTypeScriptSupportInputs({
        admission,
        host: raw,
        moduleResolutionCache: resolutionCache,
        parsedSourceFiles,
        project,
        tsModule,
      });
  } while (admission.needsProgramRebuild());
  const bounded: SvelteBoundedProgram = {
    compilerRequests,
    program,
    resolveRuntimeModule(source, literal, occurrence) {
      const redirect = getCompilerReferenceForModuleQuery(
        program,
        source,
        tsModule,
        raw.realpath,
      );
      const compilerOptions =
        redirect?.commandLine.options ?? program.getCompilerOptions();
      const mode = runtimeModuleResolutionMode({
        compiler: tsModule,
        source,
        literal,
        options: compilerOptions,
        occurrence,
      });
      return {
        mode,
        resolved: resolve(
          literal.text,
          source.fileName,
          compilerOptions,
          redirect,
          mode,
        ).resolvedModule,
      };
    },
  };
  return bounded;
}

function isAdmittedSource(
  admission: TypeScriptInclusionLedger,
  file: string,
): boolean {
  const isAllowed = admission.has(file) || admission.allowDefaultLib(file);
  if (!isAllowed) admission.exclude(file);
  return isAllowed;
}

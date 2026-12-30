import { normalizeAbsolutePath } from '#utils/path';
import { TraceMap } from '@jridgewell/trace-mapping';
import path from 'node:path';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import { copyVirtualFiles } from '../../domain/artifacts/virtual-files';
import { recordBatchProgram } from '../analysis-cache/batch-observation';
import { trackCompilerHostReads } from '../analysis-cache/framework-program-reads';
import { observeWork, profileContextScope } from '../analysis-profile';
import {
  type FrameworkCompilerRequest,
  FrameworkCompilerRequests,
} from '../framework-semantic/compiler-requests';
import type { FrameworkRuntimeModuleResolver } from '../framework-semantic/runtime-dependencies';
import { buildLineStarts, type ImportRecord } from '../import-analysis/records';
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
  createSupportDirectiveReader,
  prepareTypeScriptSupportInputs,
} from '../typescript-semantic/support-inputs';
import {
  type VirtualResolutionInputs,
  withVirtualResolutionFiles,
} from '../typescript-semantic/virtual-resolution-host';
import { createWorkspaceSourceBoundary } from '../typescript-semantic/workspace-source-boundary';
import {
  getOrCreateSharedLibrarySourceFile,
  tryGetStampedSharedLibrarySourceFile,
} from './library-source-cache';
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
  canReuseNativeRequest(occurrence: ImportRecord): boolean;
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
  overlayReads?: VirtualResolutionInputs,
): SvelteSharedResolution {
  return {
    host: withVirtualResolutionFiles(
      createSvelteResolutionHost(toolchain.tsModule),
      project.virtualFiles,
      [],
      { overlay: overlayReads },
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

function createOverlayHost(options: {
  overlayReads?: VirtualResolutionInputs;
  generatedScripts?: ReadonlyMap<string, GeneratedSemanticScript>;
  project: SvelteSemanticProject;
  toolchain: SvelteSemanticToolchain;
}): { host: ts.CompilerHost; usedGeneratedLookup: boolean } {
  const tsModule = options.toolchain.tsModule;
  const generatedScripts = options.generatedScripts;
  const physical = tsModule.createCompilerHost(options.project.options, true);
  observeNativeHostInputs(physical, tsModule === ts);
  if (tsModule === ts)
    observePhysicalTypeScriptReads(physical, options.project.virtualFiles);
  const host = withVirtualResolutionFiles(
    physical,
    options.project.virtualFiles,
    [],
    { overlay: options.overlayReads },
  );
  if (options.project.references !== undefined)
    (
      host as ts.CompilerHost & {
        useSourceOfProjectReferenceRedirect(): boolean;
      }
    ).useSourceOfProjectReferenceRedirect = () => true;
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const defaultLibraryDirectory = normalizeAbsolutePath(
    path.dirname(tsModule.getDefaultLibFilePath(options.project.options)),
  );
  const componentHost = createSvelteResolutionHost(tsModule);
  const overlay = { host, usedGeneratedLookup: false };
  const trackGeneratedLookup = (fileName: string) => {
    const script = generatedScripts?.get(normalizeAbsolutePath(fileName));
    if (script !== undefined) overlay.usedGeneratedLookup = true;
    return script;
  };
  host.fileExists = (fileName) =>
    trackGeneratedLookup(fileName) !== undefined ||
    fileExists(fileName) ||
    componentHost.fileExists(fileName);
  host.readFile = (fileName) =>
    trackGeneratedLookup(fileName)?.sourceFile.text ?? readFile(fileName);
  host.getSourceFile = (
    fileName,
    languageVersionOrOptions,
    _onError,
    shouldCreateNewSourceFile,
  ) => {
    const name = normalizeAbsolutePath(fileName);
    const generated = generatedScripts?.get(name);
    if (generated !== undefined) return generated.sourceFile;
    const isVirtual = options.project.virtualFiles?.has(name);
    if (options.overlayReads === undefined) {
      const stamped = tryGetStampedSharedLibrarySourceFile({
        compilerOptions: options.project.options,
        defaultLibraryDirectory,
        fileName: name,
        isVirtual,
        languageVersionOrOptions,
        shouldCreateNewSourceFile,
        shouldSetParentNodes: true,
        tsModule,
      });
      if (stamped !== undefined) return stamped;
    }
    // TypeScript's default getSourceFile turns read failures into empty source.
    const text = readFile(name);
    return text === undefined
      ? undefined
      : getOrCreateSharedLibrarySourceFile({
          compilerOptions: options.project.options,
          defaultLibraryDirectory,
          fileName: name,
          isVirtual,
          languageVersionOrOptions,
          shouldCreateNewSourceFile,
          shouldSetParentNodes: true,
          text,
          tsModule,
        });
  };
  return overlay;
}

function physicalRoot(
  program: ts.Program,
  file: string,
): ts.SourceFile | undefined {
  const source = program.getSourceFile(file);
  // Package-ID redirects can expose another root's AST under this filename.
  return source === undefined ||
    normalizeAbsolutePath(source.fileName) !== file ||
    ('redirectInfo' in source && source.redirectInfo !== undefined)
    ? undefined
    : source;
}

function nativeSvelteRequestRoots(project: SvelteSemanticProject): Set<string> {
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
  const roots = nativeSvelteRequestRoots(project);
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
      });
    } else {
      shared ??=
        getSharedProgram?.() ??
        createBoundedProgram({
          project,
          toolchain,
        });
      bounded = shared;
    }
    const source = physicalRoot(bounded.program, file);
    if (source === undefined)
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
  onUntrackedRead?: () => void;
  overlayReads?: VirtualResolutionInputs;
  generated?: GeneratedSemanticScript;
  generatedScripts?: readonly GeneratedSemanticScript[];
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
  const overlay = createOverlayHost({
    ...options,
    generatedScripts,
  });
  const raw = overlay.host;
  if (options.onUntrackedRead)
    trackCompilerHostReads(raw, options.onUntrackedRead);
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
  const support = {
    admission,
    host: raw,
    moduleResolutionCache: resolutionCache,
    project,
    tsModule,
  };
  const admitDirectives = createSupportDirectiveReader(support);
  const host: ts.CompilerHost = {
    ...raw,
    getSourceFile: (...arguments_) => {
      const file = arguments_[0];
      const json = file.endsWith('.json') && normalizeAbsolutePath(file);
      const staged = json && options.project.virtualFiles?.has(json);
      if (json) options.overlayReads?.files.set(json, staged === true);
      const isAllowed = staged || isAdmittedSource(admission, file);
      const source = isAllowed ? raw.getSourceFile(...arguments_) : undefined;
      if (source !== undefined) {
        admission.beginProgramInput(file);
        admitDirectives(source);
      }
      return source;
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
    recordBatchProgram();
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
    // A later reference can grant a previously masked implementation.
    if (admission.hasExcluded()) prepareTypeScriptSupportInputs(support);
    if (!admission.needsProgramRebuild()) break;
    compilerRequests.dispose();
  } while (true);
  const hasShadowedInput =
    generatedScripts !== undefined &&
    (nativeRoots.some((file) => generatedScripts.has(file)) ||
      scripts.some((script) => admission.isSupportInput(script.filePath)));
  const bounded: SvelteBoundedProgram = {
    canReuseNativeRequest(occurrence) {
      const file = occurrence.filePath;
      if (
        hasShadowedInput ||
        overlay.usedGeneratedLookup ||
        generatedScripts?.has(file) ||
        options.project.virtualFiles?.has(file) ||
        !compilerRequests.isRoot(program, file, raw.getCanonicalFileName)
      )
        return false;
      const source = physicalRoot(program, file);
      return (
        source !== undefined &&
        compilerRequests.sourceImport(program, source, occurrence)?.raw
          ?.resolvedModule !== undefined
      );
    },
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

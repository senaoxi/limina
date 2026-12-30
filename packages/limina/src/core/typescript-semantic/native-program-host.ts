import { normalizeAbsolutePath } from '#utils/path';
import path from 'node:path';
import ts from 'typescript';
import {
  currentIncrementalTrace,
  type IncrementalTrace,
} from '../../application/analysis/incremental-trace';
import { currentProfile } from '../../application/analysis/observability';
import type { CompilerTraceEvent } from '../../profiling/incremental-compiler';
import type { TracedSiblingResolution } from '../analysis-cache/resolution-queries';
import type {
  BoundedResolutionQueries,
  CallbackRequest,
} from './bounded-resolution-queries';
import type { TypeScriptSemanticProject } from './contracts';
import {
  type NativeHostFailures,
  readNativeSource,
  recordNativeConfigFailure,
} from './native-host-failures';
import {
  isStockTypeScriptSys,
  observeNativeHostInputs,
  observeNativeRootSourceReads,
} from './native-host-inputs';
import {
  nativeCompilerApi,
  type NativeLibraryHost,
  nativeTypeReferenceMode,
} from './native-program-api';
import type { NativeProgramFrontier } from './native-program-frontier';
import type { NativeProgramLoads } from './native-program-loads';
import type { NativeProgramRequests } from './native-program-requests';
import { parseTypeScriptProjectConfig } from './project-references';
import {
  resolveModuleWithOrigin,
  resolveTypeWithOrigin,
} from './resolution-origin';
import { withVirtualResolutionFiles } from './virtual-resolution-host';

export interface NativeProgramHost extends ts.CompilerHost {
  resolveRuntimeModule(
    request: ModuleQuery,
    host: ts.ModuleResolutionHost,
  ): ts.ResolvedModuleWithFailedLookupLocations;
}

interface ModuleQuery {
  file: string;
  name: string;
  mode: ts.ResolutionMode;
  effective: ts.CompilerOptions;
  redirect: ts.ResolvedProjectReference | undefined;
}

interface HostInputs extends NativeHostFailures {
  queries?: BoundedResolutionQueries;
  loads: NativeProgramLoads;
  project: TypeScriptSemanticProject;
  compiler: typeof ts;
  frontier: NativeProgramFrontier;
  requests: NativeProgramRequests;
  configReads: string[];
  collectSyntaxParents?: boolean;
  syntaxFiles?: ReadonlySet<string>;
}

export function nativeProgramSourceConfig(
  project: TypeScriptSemanticProject,
): string {
  return (
    project.declarationContextValidation?.sourceConfig ??
    project.sourceConfigPath ??
    project.configPath
  );
}

type NativeResolution =
  | ts.ResolvedModuleWithFailedLookupLocations
  | ts.ResolvedTypeReferenceDirectiveWithFailedLookupLocations;

function resolutionResult(
  trace: IncrementalTrace,
  raw: NativeResolution | undefined,
): Extract<CompilerTraceEvent, { kind: 'resolution-callback' }>['result'] {
  if (raw === undefined) return { status: 'failed' };
  const path =
    'resolvedModule' in raw
      ? raw.resolvedModule?.resolvedFileName
      : raw.resolvedTypeReferenceDirective?.resolvedFileName;
  return path === undefined
    ? { status: 'unresolved' }
    : { status: 'resolved', path: trace.path(path) };
}

function resolutionTrace(
  trace: IncrementalTrace,
  started: number | undefined,
  project: TypeScriptSemanticProject,
  request: CallbackRequest | ModuleQuery,
  raw: NativeResolution | undefined,
) {
  return {
    durationUs: trace.elapsed(started),
    config: trace.path(nativeProgramSourceConfig(project)),
    importer: trace.path(request.file),
    query: trace.key(request.name),
    mode:
      request.mode === undefined
        ? 'default'
        : request.mode === ts.ModuleKind.CommonJS
          ? 'require'
          : 'import',
    result: resolutionResult(trace, raw),
  } as const;
}

function resolveCallback<T extends NativeResolution>(
  input: HostInputs,
  host: ts.CompilerHost,
  request: CallbackRequest,
  resolve: (host: ts.ModuleResolutionHost) => T,
  siblingCache?: Map<string, TracedSiblingResolution>,
): T {
  const trace = currentIncrementalTrace();
  let calls = 0;
  const run = trace
    ? (observed: ts.ModuleResolutionHost) => {
        calls++;
        return resolve(observed);
      }
    : resolve;
  const started = trace?.now();
  let raw: T | undefined;
  try {
    raw =
      input.queries === undefined
        ? run(host)
        : input.queries.resolve(
            host,
            request,
            input.frontier,
            run,
            trace === undefined ? siblingCache : undefined,
          );
    return raw;
  } finally {
    trace?.emit({
      kind: 'resolution-callback',
      ...resolutionTrace(trace, started, input.project, request, raw),
      channel: request.channel,
      calls,
      answer:
        raw === undefined
          ? 'failed'
          : input.queries === undefined
            ? 'direct'
            : calls === 0
              ? 'receipt'
              : 'computed',
    });
  }
}

function attachModuleResolver(
  host: NativeProgramHost,
  input: HostInputs,
  cache: ts.ModuleResolutionCache,
  siblingResolutions?: Map<string, TracedSiblingResolution>,
): void {
  host.resolveModuleNameLiterals = (...arguments_) => {
    const [literals, from, redirect, effective, source] = arguments_;
    const sourceOptions = redirect?.commandLine.options ?? effective;
    input.requests.optionsBySource.set(source, sourceOptions);
    const activeSiblingCache =
      siblingResolutions !== undefined &&
      effective.traceResolution !== true &&
      sourceOptions.traceResolution !== true
        ? siblingResolutions
        : undefined;
    return literals.map((literal) => {
      const mode = input.compiler.getModeForUsageLocation(
        source,
        literal,
        sourceOptions,
      );
      const raw = resolveCallback(
        input,
        host,
        {
          channel: 'module',
          file: from,
          name: literal.text,
          mode,
          effective,
          redirect,
          source,
        },
        (observed) =>
          resolveNativeModule(
            input,
            'compiler',
            { file: from, name: literal.text, effective, redirect, mode },
            observed,
            input.queries ? undefined : cache,
          ),
        activeSiblingCache,
      );
      if (!sourceOptions.noResolve)
        input.loads.resolved(raw.resolvedModule?.resolvedFileName);
      input.requests.moduleCallback({ source, literal, mode, raw, redirect });
      return raw;
    });
  };
}

function resolveNativeModule(
  input: HostInputs,
  origin: 'compiler' | 'runtime',
  request: ModuleQuery,
  host: ts.ModuleResolutionHost,
  cache?: ts.ModuleResolutionCache,
) {
  // Count resolver executions, excluding compiler callbacks answered from
  // validated query receipts, library imports and type directives.
  currentProfile()?.metric(
    'native.module-resolution.calls',
    ['invocation'],
    'calls',
    1,
  );
  const trace = currentIncrementalTrace();
  const work = trace && { typescriptCalls: 0 };
  const started = trace?.now();
  let raw: ts.ResolvedModuleWithFailedLookupLocations | undefined;
  try {
    raw = resolveModuleWithOrigin(
      input.compiler,
      request.name,
      request.file,
      request.effective,
      host,
      cache,
      request.redirect,
      request.mode,
      work,
    );
    return raw;
  } finally {
    if (trace && work)
      trace.emit({
        kind: 'native-module-resolution',
        ...resolutionTrace(trace, started, input.project, request, raw),
        origin,
        typescriptCalls: work.typescriptCalls,
      });
  }
}

function configuredTypeField(
  reference: ts.FileReference | string,
  options: ts.CompilerOptions,
) {
  const names = options.types ?? [];
  return configuredTypeIndex(reference, names);
}

function configuredTypeIndex(
  reference: ts.FileReference | string,
  names: readonly string[],
) {
  return typeof reference === 'string' && names.includes(reference)
    ? `types[${names.indexOf(reference)}]`
    : undefined;
}

function attachTypeResolver(host: ts.CompilerHost, input: HostInputs): void {
  host.resolveTypeReferenceDirectiveReferences = (...arguments_) => {
    const [references, from, redirect, effective, source] = arguments_;
    recordSourceOptions(input, source, { redirect, effective });
    return references.map((reference) => {
      const mode = nativeTypeReferenceMode(
        input.compiler,
        reference,
        source,
        redirect?.commandLine.options ?? effective,
      );
      const name =
        typeof reference === 'string' ? reference : reference.fileName;
      const raw = resolveCallback(
        input,
        host,
        {
          channel: 'type',
          file: from,
          name,
          mode,
          effective,
          redirect,
          source,
        },
        (observed) =>
          resolveTypeWithOrigin(
            input.compiler,
            name,
            from,
            effective,
            observed,
            redirect,
            undefined,
            mode,
          ),
      );
      grantType(input, raw);
      input.requests.typeCallback({
        reference,
        source,
        mode,
        raw,
        redirect,
        configField: configuredTypeField(reference, effective),
      });
      return raw;
    });
  };
}

function recordSourceOptions(
  input: HostInputs,
  source: ts.SourceFile | undefined,
  options: {
    redirect: ts.ResolvedProjectReference | undefined;
    effective: ts.CompilerOptions;
  },
): void {
  if (source !== undefined)
    input.requests.optionsBySource.set(
      source,
      options.redirect === undefined
        ? options.effective
        : options.redirect.commandLine.options,
    );
}

function attachLibraryResolver(
  host: ts.CompilerHost,
  input: HostInputs,
  cache: ts.ModuleResolutionCache,
): void {
  (host as NativeLibraryHost).resolveLibrary = (...arguments_) => {
    const [name, from, effective, libraryFileName] = arguments_;
    const raw = resolveCallback(
      input,
      host,
      { channel: 'library', file: from, name, effective, libraryFileName },
      (observed) =>
        nativeCompilerApi(input.compiler).resolveLibrary(
          name,
          from,
          effective,
          observed,
          input.queries
            ? input.compiler.createModuleResolutionCache(
                path.dirname(from),
                host.getCanonicalFileName,
                effective,
              )
            : cache,
        ),
    );
    grantLibrary(input, { effective, libraryFileName }, raw);
    input.requests.record({
      position: -1,
      channel: 'library',
      name: libraryFileName,
      target: raw.resolvedModule?.resolvedFileName,
      external: raw.resolvedModule?.isExternalLibraryImport,
      redirects: [name],
    });
    return raw;
  };
}

function referenceConfig(input: HostInputs, configPath: string) {
  input.configReads.push(normalizeAbsolutePath(configPath));
  const parsed = parseTypeScriptProjectConfig({
    configPath,
    tsModule: input.compiler,
    virtualFiles: input.project.virtualFiles,
  });
  const config = parsed?.options.configFile as
    | ts.TsConfigSourceFile
    | undefined;
  if (config?.extendedSourceFiles !== undefined)
    input.configReads.push(...config.extendedSourceFiles);
  recordNativeConfigFailure(input, configPath, parsed);
  return parsed;
}

function isExternalLibrarySource(
  fileName: string,
  defaultLibraryPrefix: string,
): boolean {
  const normalized = normalizeAbsolutePath(fileName);
  return (
    normalized.includes('/node_modules/') ||
    normalized.startsWith(defaultLibraryPrefix)
  );
}

export function createNativeProgramHost(input: HostInputs): NativeProgramHost {
  const base = input.compiler.createCompilerHost(input.project.options);
  const canUsePassCache = input.compiler === ts && isStockTypeScriptSys();
  const resolutionReadCache = canUsePassCache
    ? new Map<string, string | undefined>()
    : undefined;
  const siblingResolutions =
    canUsePassCache && input.queries !== undefined
      ? new Map<string, TracedSiblingResolution>()
      : undefined;
  // Only physical fallbacks belong to the filesystem epoch. Staged answers
  // are bound to the candidate plan and may materialize during this command.
  observeNativeHostInputs(base, input.compiler === ts, resolutionReadCache);
  if (input.project.virtualFiles !== undefined)
    Object.assign(
      base,
      withVirtualResolutionFiles(
        base,
        input.project.virtualFiles,
        [],
        input.compiler === ts &&
          input.project.stagedOutputIdentity !== undefined
          ? { observeStaged: true }
          : undefined,
      ),
    );
  const readFile = base.readFile;
  // The stock bounded Program owns its root source bytes. The resolution host
  // and staged source views keep their independent readers.
  if (
    input.compiler === ts &&
    input.project.admissionMode === 'coverage-bounded'
  )
    observeNativeRootSourceReads(
      base,
      input.frontier.isProjectRoot,
      input.project.virtualFiles,
    );
  const parentBase =
    input.collectSyntaxParents === true
      ? input.compiler.createCompilerHost(input.project.options, true)
      : undefined;
  if (parentBase !== undefined) {
    parentBase.readFile = base.readFile;
  }
  const defaultLibraryPrefix =
    parentBase === undefined
      ? ''
      : `${normalizeAbsolutePath(
          path.dirname(
            input.compiler.getDefaultLibFilePath(input.project.options),
          ),
        )}/`;
  const sourceHostFor = (fileName: string): ts.CompilerHost =>
    parentBase !== undefined &&
    input.syntaxFiles?.has(normalizeAbsolutePath(fileName)) !== false &&
    !isExternalLibrarySource(fileName, defaultLibraryPrefix)
      ? parentBase
      : base;
  const host: NativeProgramHost = {
    ...base,
    readFile,
    resolveRuntimeModule: (request, resolutionHost) =>
      resolveNativeModule(input, 'runtime', request, resolutionHost),
    getSourceFile: (...arguments_) =>
      input.loads.allow(arguments_[0])
        ? readNativeSource(input, arguments_[0], () =>
            observeSource(
              input,
              base,
              sourceHostFor(arguments_[0]).getSourceFile(...arguments_),
            ),
          )
        : undefined,
    getParsedCommandLine: (configPath) => referenceConfig(input, configPath),
  };
  if (base.getSourceFileByPath !== undefined)
    host.getSourceFileByPath = (...arguments_) =>
      input.loads.allow(arguments_[0])
        ? readNativeSource(input, arguments_[0], () =>
            observeSource(
              input,
              base,
              (
                sourceHostFor(arguments_[0]).getSourceFileByPath ??
                base.getSourceFileByPath!
              )(...arguments_),
            ),
          )
        : undefined;
  const cache = input.compiler.createModuleResolutionCache(
    path.dirname(input.project.configPath),
    host.getCanonicalFileName,
    input.project.options,
  );
  attachModuleResolver(host, input, cache, siblingResolutions);
  attachTypeResolver(host, input);
  attachLibraryResolver(host, input, cache);
  return host;
}

function observeSource(
  input: HostInputs,
  host: ts.CompilerHost,
  source: ts.SourceFile | undefined,
) {
  if (source !== undefined) input.loads.source(source, host, input.requests);
  return source;
}

function grantType(
  input: HostInputs,
  raw: ts.ResolvedTypeReferenceDirectiveWithFailedLookupLocations | undefined,
): void {
  input.loads.resolved(raw?.resolvedTypeReferenceDirective?.resolvedFileName);
}
function grantLibrary(
  input: HostInputs,
  library: { effective: ts.CompilerOptions; libraryFileName: string },
  raw: ts.ResolvedModuleWithFailedLookupLocations,
): void {
  const { effective, libraryFileName } = library;
  const directory = path.dirname(
    input.compiler.getDefaultLibFilePath(effective),
  );
  input.loads.grantLibrary(
    raw.resolvedModule?.resolvedFileName ??
      path.join(directory, libraryFileName),
    raw.resolvedModule !== undefined,
  );
}

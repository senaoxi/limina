import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import { analysisHash, nativeContextId } from '../analysis-cache/identity';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import type { TracedSiblingResolution } from '../analysis-cache/resolution-queries';
import { effectiveCompilerOptions } from './compiler-options';
import type { TypeScriptSemanticProject } from './contracts';
import { nativeSourceTextVersion } from './native-file-identity';
import type { NativeProgramFrontier } from './native-program-frontier';
import { retainSourceSpecifier } from './source-file-literals';
export type CallbackRequest = {
  name: string;
  file: string;
  effective: ts.CompilerOptions;
} & (
  | {
      channel: 'module' | 'type';
      mode?: ts.ResolutionMode;
      redirect?: ts.ResolvedProjectReference;
      source?: ts.SourceFile;
    }
  | {
      channel: 'library';
      libraryFileName: string;
      mode?: never;
      redirect?: never;
      source?: never;
    }
);

type BoundedQueryOrigin =
  | { kind: 'source'; version: string }
  | { kind: 'library'; libraryFileName: string }
  | { kind: 'compiler' };

function formatLocations(
  source?: ts.SourceFile,
): readonly string[] | undefined {
  return (
    source as
      | (ts.SourceFile & { packageJsonLocations?: readonly string[] })
      | undefined
  )?.packageJsonLocations;
}

const owned = new WeakSet<object>();

function rawContainingDirectory(filePath: string): string {
  const slashIndex = Math.max(
    filePath.lastIndexOf('/'),
    filePath.lastIndexOf('\\'),
  );
  return slashIndex === -1 ? '' : filePath.slice(0, slashIndex);
}

export function isBoundedQueryIdentity(value: unknown): boolean {
  return Array.isArray(value) && owned.has(value);
}

export class BoundedResolutionQueries {
  readonly #cache: NativeAnalysisCache;
  readonly #contextId: string;
  readonly #ownerClosure: readonly string[];
  readonly #closures = new WeakMap<
    ts.CompilerOptions,
    Map<ts.ResolvedProjectReference | undefined, string[]>
  >();
  readonly #origins = {
    module: new WeakMap<ts.SourceFile, BoundedQueryOrigin>(),
    type: new WeakMap<ts.SourceFile, BoundedQueryOrigin>(),
  };
  readonly #options = new WeakMap<ts.CompilerOptions, string>();
  readonly ids: Set<string> = new Set<string>();
  constructor(cache: NativeAnalysisCache, project: TypeScriptSemanticProject) {
    this.#cache = cache;
    this.#contextId = nativeContextId(project);
    const owner = project.sourceConfigPath ?? project.configPath;
    this.#ownerClosure = cache.configClosures.get(owner) ?? [owner];
  }
  #sourceVersion(source: ts.SourceFile, channel: 'module' | 'type'): string {
    const inputs = this.#cache.inputs;
    const content = inputs.observe(source.fileName, 'content');
    const binding = inputs.observe(source.fileName, 'binding');
    this.#cache.increment('resolutionSourceHashes');
    // The Program must reread edited text and issue the callback again. The
    // module resolver sees the current request and format, not occurrence
    // positions or the rest of the importer's text.
    return analysisHash(
      channel === 'module'
        ? [
            'module-callback-v1',
            source.fileName,
            binding.expectedVersion,
            source.impliedNodeFormat,
            formatLocations(source),
          ]
        : [
            nativeSourceTextVersion(source.text, source),
            content.expectedVersion,
            binding.expectedVersion,
          ],
    );
  }
  #optionsId(options: ts.CompilerOptions): string {
    let id = this.#options.get(options);
    if (id === undefined) {
      id = analysisHash(effectiveCompilerOptions(options));
      this.#options.set(options, id);
    }
    return id;
  }
  #origin(request: CallbackRequest): BoundedQueryOrigin {
    if (request.channel === 'library')
      return { kind: 'library', libraryFileName: request.libraryFileName };
    if (request.source === undefined) return { kind: 'compiler' };
    const origins = this.#origins[request.channel];
    let origin = origins.get(request.source);
    if (origin === undefined) {
      origin = {
        kind: 'source',
        version: this.#sourceVersion(request.source, request.channel),
      };
      origins.set(request.source, origin);
    }
    return origin;
  }
  #configPaths(request: CallbackRequest): string[] {
    const byRedirect =
      this.#closures.get(request.effective) ??
      new Map<ts.ResolvedProjectReference | undefined, string[]>();
    const prior = byRedirect.get(request.redirect);
    if (prior !== undefined) return prior;
    const configPaths = [
      ...new Set([
        ...this.#ownerClosure,
        ...((request.effective.configFile as ts.TsConfigSourceFile | undefined)
          ?.extendedSourceFiles ?? []),
        ...(request.redirect
          ? [
              request.redirect.sourceFile.fileName,
              ...((request.redirect.sourceFile as ts.TsConfigSourceFile)
                .extendedSourceFiles ?? []),
            ]
          : []),
      ]),
    ];
    byRedirect.set(request.redirect, configPaths);
    this.#closures.set(request.effective, byRedirect);
    return configPaths;
  }
  resolve<T>(
    host: ts.ModuleResolutionHost,
    request: CallbackRequest,
    frontier: NativeProgramFrontier,
    resolve: (host: ts.ModuleResolutionHost) => T,
    siblingCache?: Map<string, TracedSiblingResolution>,
  ): T {
    const redirected = request.redirect?.commandLine.options;
    const configPaths = this.#configPaths(request);
    const effectiveOptions = this.#optionsId(request.effective);
    const redirectedOptions = redirected ? this.#optionsId(redirected) : null;
    const redirectedConfig = request.redirect?.sourceFile.fileName ?? null;
    const identity = [
      request.channel,
      retainSourceSpecifier(request.name, request.source),
      {
        mode: request.mode ?? null,
        effectiveOptions,
        redirectedOptions,
        redirectedConfig,
        origin: this.#origin(request),
        configPaths,
      },
    ];
    owned.add(identity);
    const siblingReuse =
      siblingCache !== undefined && request.channel === 'module'
        ? {
            cache: siblingCache,
            key: JSON.stringify([
              rawContainingDirectory(request.file),
              request.name,
              request.mode ?? null,
              effectiveOptions,
              redirectedOptions,
              redirectedConfig,
            ]),
          }
        : undefined;
    return this.#cache.query({
      contextId: this.#contextId,
      file: normalizeAbsolutePath(request.file),
      identity,
      // TypeScript can determine the importer's implied format before it calls the resolver.
      formatManifests: formatLocations(request.source),
      host,
      resolve,
      receipts: this.ids,
      ...(siblingReuse !== undefined && { siblingReuse }),
      owners: (target) => {
        const { coverage } = frontier.inspect(target);
        return coverage.completeness === 'complete' &&
          (coverage.state === 'unique' || coverage.state === 'uncovered')
          ? coverage.members.map((member) => member.configId)
          : undefined;
      },
      configPaths,
    });
  }
}

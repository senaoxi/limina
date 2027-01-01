import { normalizeAbsolutePath } from '#utils/path';
import ts from 'typescript';
import { freezeNativeData } from '../../domain/analysis/native-evidence-freeze';
import { effectiveCompilerOptions } from './compiler-options';
import type { FileDependencyFacts } from './file-dependency-facts';
import {
  nativeFingerprint,
  nativeSourceTextVersion,
} from './native-file-identity';
import { unqualifiedNativeLoads } from './native-load-qualification';
import type { NativeObservationAdapter } from './native-observation-adapter';
import {
  nativeCompilerApi,
  type NativeObservedProgram,
  nativeProgramSource,
} from './native-program-api';
import {
  captureNativeInclusions,
  type NativeInclusions,
} from './native-program-inclusions';
import type { NativeRequestRecord } from './native-program-records';
import type { NativeModuleObservation } from './native-program-requests';

const liveInventories = new WeakSet<NativeContextInventory>();
export function isLiveNativeInventory(
  inventory: NativeContextInventory | undefined,
): boolean {
  return inventory !== undefined && liveInventories.has(inventory);
}
export interface NativeModulePremises {
  readonly requestId: string;
  readonly sourceFingerprint: string;
  readonly sourceLoadGap?: string;
  readonly role: 'import' | 'augmentation';
  readonly mode?: ts.ResolutionMode;
  readonly options?: ts.CompilerOptions;
  readonly sourceIsDeclaration: boolean;
  readonly sourceIsExternal: boolean;
  readonly excludedDocumentation: boolean;
  readonly ownAmbient: boolean;
  readonly targetExtension?: string;
}

export interface NativePathPremises {
  readonly requestId: string;
  readonly sourceIsExternal: boolean;
  readonly sourceLoadGap?: string;
}

export interface NativeInventoryPremises {
  readonly unqualified: ReadonlySet<string>;
  readonly paths: ReadonlyMap<string, NativePathPremises>;
  readonly modules?: readonly ReturnType<typeof observeModulePremises>[];
}

export interface NativeContextInventory {
  readonly modules: readonly NativeModulePremises[];
  readonly paths: readonly NativePathPremises[];
  readonly inclusions?: NativeInclusions;
  readonly members: readonly string[];
  readonly syntax: readonly {
    readonly file: string;
    readonly fingerprint: string;
  }[];
  readonly occurrences: readonly {
    readonly requestId: string;
    readonly fingerprint: string;
  }[];
  readonly loads: readonly {
    readonly requestId: string;
    readonly target: string;
    readonly source: string;
  }[];
  readonly roots: readonly {
    readonly root: string;
    readonly source: string;
  }[];
}

function snapshotRequestResults(
  snapshot: NativeObservationAdapter['snapshot'],
) {
  const resolutions = new Map(
    snapshot.resolutions.map((resolution) => [
      resolution.requestId,
      resolution,
    ]),
  );
  return snapshot.requests.map((request) => ({
    request,
    resolution: resolutions.get(request.id)!,
  }));
}

/** Capture while the actual Program/AST exists, never from restored projections.
 * Fingerprints retain exact UTF-16 ranges, kind, ordinal and synthetic metadata.
 * Load aliases preserve the SourceFile returned by the compiler for redirects.
 */
export function captureNativeContextInventory(
  adapter: NativeObservationAdapter,
  entries: readonly NativeRequestRecord[],
  syntax: ReadonlyMap<string, FileDependencyFacts>,
): NativeContextInventory {
  const premises = adapter.takeInventoryPremises();
  const unqualified =
    premises?.unqualified ??
    unqualifiedNativeLoads(
      adapter.program as NativeObservedProgram,
      snapshotRequestResults(adapter.snapshot),
      adapter.frontier.fileKey,
    );
  const inclusions = captureNativeInclusions(
    adapter.program,
    adapter.snapshot.requests,
    ts,
  );
  const inventory = freezeNativeData({
    modules: captureModules(adapter, unqualified, premises?.modules),
    paths: adapter.snapshot.requests
      .filter((request) => request.channel === 'path-directive')
      .map(
        (request) =>
          premises?.paths.get(request.id) ??
          capturePathPremises(
            request.id,
            request.sourceFile === null
              ? undefined
              : adapter.program.getSourceFile(request.sourceFile.lexicalPath),
            adapter.program,
            unqualified,
          ),
      ),
    ...(inclusions !== undefined && { inclusions }),
    members: adapter.program
      .getSourceFiles()
      .map((source) => normalizeAbsolutePath(source.fileName)),
    syntax: [...syntax].map(([file, facts]) => ({
      file,
      fingerprint: nativeFingerprint(facts),
    })),
    occurrences: entries.map(({ request, record }) => ({
      requestId: request.id,
      fingerprint: nativeFingerprint([request, record]),
    })),
    loads: loadedSources(adapter),
    roots: [...new Set(adapter.program.getRootFileNames())].flatMap((root) => {
      const source = adapter.program.getSourceFile(root);
      return source === undefined
        ? []
        : [{ root, source: normalizeAbsolutePath(source.fileName) }];
    }),
  });
  liveInventories.add(inventory);
  return inventory;
}

export function capturePathPremises(
  requestId: string,
  source: ts.SourceFile | undefined,
  program: ts.Program,
  unqualified: ReadonlySet<string>,
): NativePathPremises {
  const sourceLoadGap =
    source === undefined
      ? 'path-source-unavailable'
      : unqualified.has(source.fileName)
        ? 'path-fallback-source-classification-unavailable'
        : undefined;
  return {
    requestId,
    sourceIsExternal:
      source !== undefined && program.isSourceFileFromExternalLibrary(source),
    ...(sourceLoadGap !== undefined && { sourceLoadGap }),
  };
}

function loadedSources(adapter: NativeObservationAdapter) {
  return adapter.snapshot.resolutions
    .filter(
      (resolution) =>
        resolution.compilerLoad === 'loaded' && resolution.target !== null,
    )
    .flatMap((resolution) => {
      const target = resolution.target!.lexicalPath;
      const source = adapter.program.getSourceFile(target);
      return source === undefined
        ? []
        : [
            {
              requestId: resolution.requestId,
              target,
              source: normalizeAbsolutePath(source.fileName),
            },
          ];
    });
}

export function memoizeCompilerOptions(
  project: typeof effectiveCompilerOptions,
) {
  const options = new Map<ts.CompilerOptions, ts.CompilerOptions>();
  return (raw: ts.CompilerOptions): ts.CompilerOptions => {
    let retained = options.get(raw);
    if (retained === undefined) {
      retained = project(raw);
      options.set(raw, retained);
    }
    return retained;
  };
}

function captureModules(
  adapter: NativeObservationAdapter,
  unqualified: ReadonlySet<string>,
  prior: NativeInventoryPremises['modules'],
): NativeModulePremises[] {
  const publish = memoizeCompilerOptions(freezeNativeData);
  const capture =
    prior === undefined
      ? memoizeCompilerOptions(effectiveCompilerOptions)
      : undefined;
  return adapter.modules.map((observation, index) => {
    const { source, requestId } = observation;
    const sourceFingerprint = nativeSourceTextVersion(source.text, source);
    const target = observation.raw?.resolvedModule;
    const premises =
      prior?.[index] ??
      observeModulePremises(
        observation,
        adapter.program as NativeObservedProgram,
        ts,
        capture,
      );
    return {
      requestId,
      sourceFingerprint,
      ...premises,
      ...(premises.options !== undefined && {
        options: publish(premises.options),
      }),
      ...(target !== undefined && { targetExtension: target.extension }),
      ...(unqualified.has(source.fileName) && {
        sourceLoadGap: 'path-fallback-source-classification-unavailable',
      }),
    };
  });
}

export function observeModulePremises(
  observation: NativeModuleObservation,
  program: NativeObservedProgram,
  compiler: typeof ts,
  captureOptions: typeof effectiveCompilerOptions = effectiveCompilerOptions,
): Omit<
  NativeModulePremises,
  'requestId' | 'sourceFingerprint' | 'targetExtension'
> {
  const options = program.getCompilerOptionsForFile(observation.source);
  return {
    role: observation.role,
    ...(observation.mode !== undefined && { mode: observation.mode }),
    ...(options !== undefined && {
      options: captureOptions(options),
    }),
    sourceIsDeclaration: observation.source.isDeclarationFile,
    sourceIsExternal: program.isSourceFileFromExternalLibrary(
      observation.source,
    ),
    excludedDocumentation:
      (observation.literal.flags & 16_777_216) !== 0 &&
      !nativeCompilerApi(compiler).isInJSFile(observation.literal),
    ownAmbient: nativeProgramSource(
      observation.source,
    ).ambientModuleNames.includes(observation.literal.text),
  };
}

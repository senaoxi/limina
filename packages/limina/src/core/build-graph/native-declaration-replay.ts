import { normalizeAbsolutePath } from '#utils/path';
import ts from 'typescript';
import type {
  DeclarationCandidateRequest,
  DeclarationContextDecision,
} from '../../domain/analysis/declaration-context';
import type {
  NativeEvidenceSnapshot,
  NativeRequest,
} from '../../domain/analysis/native-evidence';
import type {
  DeclarationCandidateInput,
  DeclarationCandidateObservation,
} from '../declaration-governance/candidate';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import {
  nativeCompilerApi,
  nativeTypeReferenceMode,
} from '../typescript-semantic/native-program-api';
import { observedResolutionHost } from '../typescript-semantic/observed-resolution-host';
import { withVirtualResolutionFiles } from '../typescript-semantic/virtual-resolution-host';
import type { ConsumerDeclarationProject } from './declaration-consumer-requests';
import type { NativeAnalysisEvidence } from './native-analysis-evidence';
import {
  nativeAnalysisContexts,
  readNativeAnalysisSnapshot,
} from './native-analysis-payload';

type Mapping = DeclarationCandidateObservation['mappings'][number];
type Replay = Pick<
  DeclarationCandidateObservation,
  'sources' | 'requests' | 'mappings'
>;

interface ReplayInput {
  candidate: DeclarationCandidateInput;
  seeds: readonly DeclarationContextDecision[];
  selected: ReadonlyMap<string, ConsumerDeclarationProject>;
  nativeEvidence: readonly NativeAnalysisEvidence[];
  lookupMapping(file: string): Mapping | undefined;
  fileKey(file: string): string;
}

type SourceFormat =
  | ts.ResolutionMode
  | { impliedNodeFormat: ts.ResolutionMode; packageJsonScope?: unknown };
interface SourceFormatApi {
  getImpliedNodeFormatForFileWorker(
    file: string,
    cache: undefined,
    host: ts.ModuleResolutionHost,
    options: ts.CompilerOptions,
  ): SourceFormat;
  getEmitScriptTarget(options: ts.CompilerOptions): ts.ScriptTarget;
  getSetExternalModuleIndicator(
    options: ts.CompilerOptions,
  ): ts.CreateSourceFileOptions['setExternalModuleIndicator'];
}

interface SourceInventory {
  contextId: string;
  loaded: ReadonlySet<string>;
  requestsByFile: ReadonlyMap<string, NativeRequest[]>;
  requestsById: ReadonlyMap<string, NativeRequest>;
  resolutions: ReadonlyMap<
    string,
    NativeEvidenceSnapshot['resolutions'][number]
  >;
}
interface ReplayScope {
  input: ReplayInput;
  host: ts.ModuleResolutionHost;
  compiler: SourceFormatApi;
  roots: ReadonlySet<string>;
}
interface PendingDeclaration {
  file: string;
  evidenceConfig: string;
  external: boolean;
}

/** Replay only an already observed declaration inventory. A new declaration or
 * unqualified compiler behavior needs an observation from this consumer. */
export function replayNativeDeclarationRequests(
  input: ReplayInput,
): Replay | undefined {
  const { candidate, fileKey } = input;
  if (
    candidate.checker !== 'tsc' ||
    ts.version !== '6.0.3' ||
    candidate.parsed.options.outFile
  )
    return undefined;
  const compiler = ts as typeof ts & Partial<SourceFormatApi>;
  if (
    typeof compiler.getImpliedNodeFormatForFileWorker !== 'function' ||
    typeof compiler.getEmitScriptTarget !== 'function' ||
    typeof compiler.getSetExternalModuleIndicator !== 'function'
  )
    return undefined;
  const replay: ReplayScope = {
    input,
    host: withVirtualResolutionFiles(
      observedResolutionHost(ts, candidate.generatedConfig),
      candidate.files,
    ),
    compiler: compiler as typeof ts & SourceFormatApi,
    roots: new Set(candidate.parsed.fileNames.map(fileKey)),
  };
  const inventories = new Map<string, SourceInventory | undefined>();
  const inventory = (config: string): SourceInventory | undefined => {
    if (!inventories.has(config))
      inventories.set(config, sourceInventory(input, config));
    return inventories.get(config);
  };
  const local = inventory(candidate.sourceConfig);
  if (
    !local ||
    input.seeds.some((decision) => !hasQualifiedSeed(replay, local, decision))
  )
    return undefined;

  const selected = new Map(
    [...input.selected].map(([file, owner]) => [fileKey(file), owner]),
  );
  const pending: PendingDeclaration[] = input.seeds.map((decision) => ({
    file: decision.file.lexicalPath,
    evidenceConfig: candidate.sourceConfig,
    external: false,
  }));
  const seen = new Set<string>();
  const sources: Replay['sources'][number][] = [];
  const mappings: Mapping[] = [];
  const requests: DeclarationCandidateRequest[] = [];
  while (pending.length > 0) {
    const entry = pending.pop()!;
    const key = fileKey(entry.file);
    if (seen.has(key)) continue;
    seen.add(key);
    const owner = selected.get(key);
    const mapping = input.lookupMapping(entry.file);
    if (
      !mapping?.qualified ||
      mapping.declarationOutput !== null ||
      (mapping.referenceConfig ?? candidate.generatedConfig) !==
        (owner?.generatedConfig ?? candidate.generatedConfig)
    )
      return undefined;
    const evidenceConfig = owner?.sourceConfig ?? entry.evidenceConfig;
    const observed = inventory(evidenceConfig);
    if (!observed?.loaded.has(key)) return undefined;
    const source = readSource(replay, entry.file);
    if (
      !source ||
      !source.isDeclarationFile ||
      source.statements.some(isAmbientModule)
    )
      return undefined;
    sources.push({ file: entry.file });
    mappings.push(mapping);
    const options = owner?.parsed.options ?? candidate.parsed.options;
    const occurrences = observed.requestsByFile.get(key) ?? [];
    for (const occurrence of occurrences) {
      const request = replayOccurrence(
        replay,
        entry,
        source,
        occurrence,
        options,
        mapping.referenceConfig,
      );
      if (request === undefined) return undefined;
      requests.push(request);
      if (request.inputEffect === 'declaration')
        pending.push({
          file: request.target!,
          evidenceConfig,
          external: entry.external || request.externalLibrary === true,
        });
    }
  }
  return { sources, requests, mappings };
}

function sourceInventory(
  input: ReplayInput,
  config: string,
): SourceInventory | undefined {
  const entry = input.nativeEvidence.find((item) =>
    nativeAnalysisContexts(item).some(
      (context) =>
        context.inputs.config === config &&
        context.inputs.sourceConfig === config &&
        context.inputs.typescriptVersion === ts.version &&
        context.authority.phase === 'locked' &&
        context.authority.family === 'typescript',
    ),
  );
  if (!entry) return undefined;
  const snapshot = readNativeAnalysisSnapshot(entry);
  const [context] = snapshot.contexts;
  if (
    !context ||
    snapshot.contexts.length !== 1 ||
    snapshot.run !== 'completed' ||
    snapshot.failures.length > 0
  )
    return undefined;
  const requests = snapshot.requests.filter(
    (request) => request.consumerContextId === context.id,
  );
  const requestsById = new Map(
    requests.map((request) => [request.id, request]),
  );
  const resolutions = new Map(
    snapshot.resolutions
      .filter((resolution) => requestsById.has(resolution.requestId))
      .map((resolution) => [resolution.requestId, resolution]),
  );
  const loaded = new Set(
    snapshot.completeness.flatMap((partition) =>
      partition.contextId === context.id &&
      partition.state === 'observed' &&
      !requestsById.has(partition.entryId)
        ? [input.fileKey(partition.entryId)]
        : [],
    ),
  );
  for (const resolution of resolutions.values())
    if (resolution.compilerLoad === 'loaded' && resolution.target !== null)
      loaded.add(input.fileKey(resolution.target.lexicalPath));
  return {
    contextId: context.id,
    loaded,
    requestsById,
    resolutions,
    requestsByFile: Map.groupBy(
      requests.filter(({ sourceFile }) => sourceFile !== null),
      ({ sourceFile }) => input.fileKey(sourceFile!.lexicalPath),
    ),
  };
}

function hasQualifiedSeed(
  replay: ReplayScope,
  observed: SourceInventory,
  decision: DeclarationContextDecision,
): boolean {
  const { input, roots } = replay;
  const { fileKey, candidate } = input;
  const declaration = fileKey(decision.file.lexicalPath);
  if (decision.contextId !== observed.contextId) return false;
  if (decision.kind === 'root-input')
    return roots.has(declaration) && observed.loaded.has(declaration);
  return decision.requestIds.some((id) => {
    const occurrence = observed.requestsById.get(id);
    const sourceFile = occurrence?.sourceFile?.lexicalPath;
    const prior = observed.resolutions.get(id);
    if (
      sourceFile === undefined ||
      occurrence?.channel !== 'module' ||
      isDeclarationFile(sourceFile) ||
      !roots.has(fileKey(sourceFile)) ||
      prior?.target === null ||
      prior?.target === undefined ||
      fileKey(prior.target.lexicalPath) !== declaration ||
      !['loaded', 'attempted'].includes(prior.compilerLoad)
    )
      return false;
    const mapping = input.lookupMapping(sourceFile);
    if (!mapping?.qualified || mapping.referenceConfig !== null) return false;
    const source = readSource(replay, sourceFile);
    if (source === undefined) return false;
    const request = replayOccurrence(
      replay,
      {
        file: sourceFile,
        evidenceConfig: candidate.sourceConfig,
        external: false,
      },
      source,
      occurrence,
      candidate.parsed.options,
      null,
    );
    return (
      request?.inputEffect === 'declaration' &&
      request.target !== null &&
      fileKey(request.target) === declaration
    );
  });
}

function readSource(
  replay: ReplayScope,
  file: string,
): ts.SourceFile | undefined {
  // Source inventories attest to the original physical input.
  if (replay.input.candidate.files.has(normalizeAbsolutePath(file)))
    return undefined;
  const text = replay.host.readFile(file);
  if (text === undefined) return undefined;
  const options = replay.input.candidate.parsed.options;
  const format = replay.compiler.getImpliedNodeFormatForFileWorker(
    file,
    undefined,
    replay.host,
    options,
  );
  const metadata =
    typeof format === 'object' ? format : { impliedNodeFormat: format };
  const source = ts.createSourceFile(
    file,
    text,
    {
      languageVersion: replay.compiler.getEmitScriptTarget(options),
      impliedNodeFormat: metadata.impliedNodeFormat,
      setExternalModuleIndicator:
        replay.compiler.getSetExternalModuleIndicator(options),
    },
    true,
  );
  return Object.assign(source, { packageJsonScope: metadata.packageJsonScope });
}

function isAmbientModule(node: ts.Node): boolean {
  return ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name);
}

function replayOccurrence(
  replay: ReplayScope,
  entry: PendingDeclaration,
  source: ts.SourceFile,
  request: NativeRequest,
  options: ts.CompilerOptions,
  redirect: string | null,
): DeclarationCandidateRequest | undefined {
  if (request.entry.kind !== 'source') return undefined;
  const { position } = request.entry;
  const receipt = {
    file: entry.file,
    position,
    channel: request.channel,
    specifier: request.specifier,
    redirects: redirect === null ? [] : [redirect],
    environment: effectiveCompilerOptions(options),
  };
  if (request.channel === 'type-directive') {
    const reference = source.typeReferenceDirectives.find(
      (item) => item.pos === position && item.fileName === request.specifier,
    );
    if (!reference || replay.input.candidate.parsed.options.noResolve)
      return undefined;
    const mode = nativeTypeReferenceMode(ts, reference, source, options);
    const target = ts.resolveTypeReferenceDirective(
      request.specifier,
      entry.file,
      options,
      replay.host,
      undefined,
      undefined,
      mode,
    ).resolvedTypeReferenceDirective;
    if (
      target !== undefined &&
      (target.resolvedFileName === undefined ||
        !isDeclarationFile(target.resolvedFileName) ||
        target.packageId !== undefined)
    )
      return undefined;
    return {
      ...receipt,
      ...targetReceipt(
        mode,
        target,
        target === undefined ? 'none' : 'declaration',
      ),
    };
  }
  if (request.channel !== 'module') return undefined;
  const literal = staticModuleLiteral(source, position, request.specifier);
  if (literal === undefined) return undefined;
  const mode = ts.getModeForUsageLocation(source, literal, options);
  const target = ts.resolveModuleName(
    request.specifier,
    entry.file,
    options,
    replay.host,
    undefined,
    undefined,
    mode,
  ).resolvedModule;
  if (target?.packageId !== undefined) return undefined;
  if (
    !target ||
    options.noResolve ||
    nativeCompilerApi(ts).getResolutionDiagnostic(options, target, source)
  )
    return { ...receipt, ...targetReceipt(mode, target, 'none') };
  if (isDeclarationFile(target.resolvedFileName))
    return { ...receipt, ...targetReceipt(mode, target, 'declaration') };
  if (
    target.extension === ts.Extension.Json &&
    !entry.external &&
    !target.isExternalLibraryImport
  )
    return { ...receipt, ...targetReceipt(mode, target, 'json-membership') };
  return replay.roots.has(replay.input.fileKey(target.resolvedFileName))
    ? { ...receipt, ...targetReceipt(mode, target, 'none') }
    : undefined;
}

function staticModuleLiteral(
  source: ts.SourceFile,
  position: number,
  specifier: string,
): ts.StringLiteral | undefined {
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) &&
      !ts.isExportDeclaration(statement)
    )
      continue;
    const literal = statement.moduleSpecifier;
    if (
      literal &&
      ts.isStringLiteral(literal) &&
      literal.pos === position &&
      literal.text === specifier
    )
      return literal;
  }
  return undefined;
}

function targetReceipt(
  mode: ts.ResolutionMode,
  target:
    | { resolvedFileName?: string; isExternalLibraryImport?: boolean }
    | undefined,
  inputEffect: DeclarationCandidateRequest['inputEffect'],
): Pick<
  DeclarationCandidateRequest,
  'mode' | 'target' | 'resolutionState' | 'externalLibrary' | 'inputEffect'
> {
  return {
    mode: mode === undefined ? null : String(mode),
    target:
      target?.resolvedFileName === undefined
        ? null
        : normalizeAbsolutePath(target.resolvedFileName),
    resolutionState: target === undefined ? 'unresolved' : 'resolved',
    externalLibrary: target?.isExternalLibraryImport ?? null,
    inputEffect,
  };
}

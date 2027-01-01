import { compareCodeUnits } from '#utils/collections';
import {
  isNormalizedPosixAbsolutePath,
  normalizeAbsolutePath,
} from '#utils/path';
import { isPlainRecord } from '#utils/values';
import path from 'pathe';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import type { FileDependencyFacts } from '../typescript-semantic/file-dependency-facts';
import {
  type AnalysisInput,
  type AstroContextRecord,
  type DeclarationCandidateRecord,
  INPUT_KINDS,
  type InputDependency,
  type InputKind,
  type ModuleProjectionRecord,
  type ProjectRecord,
  type ResolutionRecord,
  type SourceConfigRecord,
} from './contracts';
import { shareValidatedDependency } from './dependency-schema';
import {
  DataNodeTableReader,
  DataNodeTableWriter,
  type ShardPathInterner,
  type ShardPathResolver,
} from './shard-data-codec';
import {
  type CompactNativeTables,
  decodeCoverageIndex,
  decodeDiscoveryList,
  decodeImporterRecord,
  decodeNativeContextRecord,
  encodeCoverageIndex,
  encodeDiscoveryList,
  type EncodedNativeContextReference,
  encodeImporterRecord,
  encodeNativeContextRecord,
  type NativeContextReference,
  NativeTableReader,
  NativeTableWriter,
  type ShardCodecContext,
  type ShardDecodeContext,
  type SharedCoverageIndexReader,
  type SharedCoverageIndexWriter,
} from './shard-native-codec';
import type { VueContextRecord } from './vue-contracts';

export type AnalysisBlockKind = 'src' | 'proj' | 'ledger';

export const SHARD_PAYLOAD_GROUPS = [
  'inputs',
  'files',
  'queries',
  'runtimeQueries',
  'importers',
  'projects',
  'contexts',
  'vueContexts',
  'astroContexts',
  'sourceConfigs',
  'moduleProjections',
  'declarationCandidates',
] as const;

type GroupName = (typeof SHARD_PAYLOAD_GROUPS)[number];
const ALLOWED_GROUPS = new Set<string>(SHARD_PAYLOAD_GROUPS);

const INPUT_KIND_TO_CODE = new Map<InputKind, number>(
  INPUT_KINDS.map((kind, code) => [kind, code]),
);

const OPAQUE_KEYS = new Set([
  'options',
  'request',
  'references',
  'projectReferences',
  'identity',
  'data',
]);
const RUN_CHUNK = 128;
const WINDOWS_ABSOLUTE_RE = /^[A-Za-z]:\//u;

function isPortableAbsolutePath(value: string): boolean {
  return value.startsWith('/') || WINDOWS_ABSOLUTE_RE.test(value);
}

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (Object.hasOwn(Object.prototype, key)) {
    Object.defineProperty(target, key, {
      __proto__: null,
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    } as PropertyDescriptor);
  } else {
    target[key] = value;
  }
}

function chooseBaseDirectory(
  scope: string | null,
  records: Record<string, Record<string, unknown>>,
): string {
  if (scope !== null && isPortableAbsolutePath(scope)) {
    const normalized = normalizeAbsolutePath(scope);
    const directory = path.dirname(normalized);
    if (directory !== normalized) return directory;
  }
  const inputs = records.inputs ?? {};
  for (const raw of Object.values(inputs)) {
    if (
      !(
        isPlainRecord(raw) &&
        typeof raw.path === 'string' &&
        isPortableAbsolutePath(raw.path)
      )
    ) {
      continue;
    }

    const normalized = normalizeAbsolutePath(raw.path);
    const directory = path.dirname(normalized);
    if (directory !== normalized) return directory;
  }
  return '';
}

function encodePathValue(
  base: string,
  baseSegments: readonly string[] | undefined,
  rawPath: string,
): string {
  // A drive-like suffix can make pathe resolve the relative path as absolute.
  if (
    baseSegments !== undefined &&
    isNormalizedPosixAbsolutePath(rawPath) &&
    !rawPath.includes(':') &&
    !rawPath.includes('\0')
  ) {
    let start = 1;
    let parents = baseSegments.length;
    for (const segment of baseSegments) {
      const end = start + segment.length;
      if (
        (end !== rawPath.length && rawPath[end] !== '/') ||
        !rawPath.startsWith(segment, start)
      )
        break;
      start = end + 1;
      parents--;
    }
    const prefix = '../'.repeat(parents);
    return start >= rawPath.length
      ? prefix.slice(0, -1)
      : prefix + rawPath.slice(start);
  }
  if (base !== '' && isPortableAbsolutePath(rawPath)) {
    const relative = path.relative(base, rawPath);
    const restored =
      relative === ''
        ? base
        : normalizeAbsolutePath(path.resolve(base, relative));
    if (restored === rawPath && !relative.startsWith('\0')) return relative;
  }
  return `\0${rawPath}`;
}

const SIMPLE_RELATIVE_SEGMENT_RE =
  /^(?:[^./\\][^/\\]*|\.[^./\\][^/\\]*|\.\.[^/\\]+)(?:\/(?:[^./\\][^/\\]*|\.[^./\\][^/\\]*|\.\.[^/\\]+))*$/u;
const SIMPLE_CHILD_NAME_RE = /^[^/\\]+$/u;
// eslint-disable-next-line no-control-regex -- Detect JSON-escapable control characters and lone surrogates in file paths.
const JSON_ESCAPE_RE = /["\\\u{0}-\u{1F}\u{D800}-\u{DFFF}]/u;

function isSimpleNormalizedPosixDirectory(value: string): boolean {
  return (
    value.length > 1 &&
    value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.includes('\\') &&
    !value.includes('//')
  );
}

export function physicalInputId(kind: InputKind, filePath: string): string {
  return JSON_ESCAPE_RE.test(filePath)
    ? JSON.stringify(['physical', kind, filePath])
    : `["physical","${kind}","${filePath}"]`;
}

function decodePathValue(
  base: string,
  isSimpleBase: boolean,
  encoded: string,
): string {
  if (encoded.startsWith('\0')) return encoded.slice(1);
  if (encoded === '') return base;
  if (isSimpleBase) {
    let baseEnd = base.length;
    let offset = 0;
    while (encoded.startsWith('../', offset)) {
      const slash = base.lastIndexOf('/', baseEnd - 1);
      if (slash <= 0) break;
      baseEnd = slash;
      offset += 3;
    }
    const tail = offset === 0 ? encoded : encoded.slice(offset);
    if (tail === '..') {
      const slash = base.lastIndexOf('/', baseEnd - 1);
      if (slash > 0) return base.slice(0, slash);
      if (slash === 0) return '/';
    }
    if (SIMPLE_RELATIVE_SEGMENT_RE.test(tail)) {
      const prefix = baseEnd === base.length ? base : base.slice(0, baseEnd);
      return `${prefix}/${tail}`;
    }
  }
  return normalizeAbsolutePath(path.resolve(base, encoded));
}

function canonicalizeValue(value: unknown, isOpaque = false): unknown {
  if (Array.isArray(value))
    return value.map((item) => canonicalizeValue(item, isOpaque));
  if (!isPlainRecord(value)) return value;
  const entries = Object.entries(value);
  if (!isOpaque)
    entries.sort(([left], [right]) => compareCodeUnits(left, right));
  const result: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    if (item === undefined) continue;
    setOwnProperty(
      result,
      key,
      canonicalizeValue(item, isOpaque || OPAQUE_KEYS.has(key)),
    );
  }
  return result;
}

type MissingGroupTuple = [
  dirPathId: number,
  bindingStrId: number,
  children: (string | [string, string])[],
];
type PositiveInputTuple = [
  pathId: number,
  kindCode: number,
  versionStrId: number,
  customKey?: string | null,
  contentStamp?: string | null,
  utf8StrId?: number | null,
  tsStrId?: number | null,
];

export interface ShardPayloadV6 {
  v: 6;
  scope: string | null;
  kind: AnalysisBlockKind;
  base: string;
  p: string[];
  s: string[];
  in: {
    missing: MissingGroupTuple[];
    items: PositiveInputTuple[];
  };
  dr: (number | [string, string])[][];
  ql: string[][];
  dn?: unknown[];
  nt?: CompactNativeTables;
  ci?: Record<string, unknown>;
  g: Partial<Record<Exclude<GroupName, 'inputs'>, Record<string, unknown>>>;
}

export interface EncodeShardPayloadOptions {
  readonly coverageWriter?: SharedCoverageIndexWriter;
  readonly sharedCoverageIndexes?: ReadonlyMap<
    string,
    SourceConfigCoverageIndex
  >;
}

export interface DecodeShardPayloadOptions {
  readonly coverageReader?: SharedCoverageIndexReader;
  readonly onSharedCoverageIndexes?: (
    indexes: ReadonlyMap<string, SourceConfigCoverageIndex>,
  ) => void;
}

class ShardEncoder implements ShardCodecContext, ShardPathInterner {
  readonly #base: string;
  readonly #baseSegments: readonly string[] | undefined;
  readonly #pathMap = new Map<string, number>();
  readonly #stringMap = new Map<string, number>();
  readonly #depRunMap = new Map<string, number>();
  readonly #queryRunMap = new Map<string, number>();
  readonly #inputIndex = new Map<string, { index: number; version: string }>();
  readonly dataNodes: DataNodeTableWriter;
  readonly paths: string[] = [];
  readonly strings: string[] = [];
  readonly depRuns: (number | [string, string])[][] = [];
  readonly queryRuns: string[][] = [];
  readonly missingInputs: MissingGroupTuple[] = [];
  readonly positiveInputs: PositiveInputTuple[] = [];

  constructor(base: string) {
    this.#base = base;
    this.#baseSegments =
      base !== '/' &&
      process.platform !== 'win32' &&
      isNormalizedPosixAbsolutePath(base) &&
      !base.includes(':')
        ? base.slice(1).split('/')
        : undefined;
    this.dataNodes = new DataNodeTableWriter(this);
  }

  shouldInternPath(value: string): boolean {
    return (
      this.#base !== '' &&
      (value === this.#base ||
        value.startsWith(`${this.#base}/`) ||
        (isPortableAbsolutePath(value) && value.length > 20))
    );
  }

  internPath(absPath: string): number {
    const prior = this.#pathMap.get(absPath);
    if (prior !== undefined) return prior;
    const id = this.paths.length;
    this.paths.push(encodePathValue(this.#base, this.#baseSegments, absPath));
    this.#pathMap.set(absPath, id);
    return id;
  }

  internString(value: string): number {
    const prior = this.#stringMap.get(value);
    if (prior !== undefined) return prior;
    const id = this.strings.length;
    this.strings.push(value);
    this.#stringMap.set(value, id);
    return id;
  }

  canonicalize(value: unknown): unknown {
    return canonicalizeValue(value);
  }

  encodeInputs(inputs: Record<string, unknown>): void {
    const ids = Object.keys(inputs).sort(compareCodeUnits);
    const missingGroups = new Map<
      string,
      {
        dir: string;
        binding: string;
        entries: {
          child: string;
          customVersion?: string;
          inputId: string;
          version: string;
        }[];
      }
    >();
    const positives: [string, AnalysisInput][] = [];

    for (const id of ids) {
      const raw = inputs[id];
      if (!isPlainRecord(raw)) continue;
      const input = raw as unknown as AnalysisInput;
      const isStandardMissing =
        input.kind === 'missing-child' &&
        input.contentStamp === undefined &&
        input.textVersions === undefined &&
        id === JSON.stringify(['physical', 'missing-child', input.path]);
      if (isStandardMissing) {
        const directory = path.dirname(input.path);
        const child = path.basename(input.path);
        if (
          directory !== input.path &&
          normalizeAbsolutePath(path.join(directory, child)) === input.path
        ) {
          const isAbsent = input.version.startsWith('absent:');
          const binding = isAbsent ? input.version.slice('absent:'.length) : '';
          const groupKey = `${directory}\0${binding}`;
          let group = missingGroups.get(groupKey);
          if (group === undefined) {
            group = { dir: directory, binding, entries: [] };
            missingGroups.set(groupKey, group);
          }
          group.entries.push({
            child,
            customVersion: isAbsent ? undefined : input.version,
            inputId: id,
            version: input.version,
          });
          continue;
        }
      }
      positives.push([id, input]);
    }

    const orderedGroups = missingGroups
      .values()
      .toArray()
      .sort(
        (left, right) =>
          compareCodeUnits(left.dir, right.dir) ||
          compareCodeUnits(left.binding, right.binding),
      );
    let nextInputIndex = 0;
    for (const group of orderedGroups) {
      group.entries.sort((left, right) =>
        compareCodeUnits(left.child, right.child),
      );
      const directoryPathId = this.internPath(group.dir);
      const bindingStringId = this.internString(group.binding);
      const children: (string | [string, string])[] = [];
      for (const entry of group.entries) {
        this.#inputIndex.set(entry.inputId, {
          index: nextInputIndex++,
          version: entry.version,
        });
        children.push(
          entry.customVersion === undefined
            ? entry.child
            : [entry.child, entry.customVersion],
        );
      }
      this.missingInputs.push([directoryPathId, bindingStringId, children]);
    }

    for (const [id, input] of positives) {
      const kindCode = INPUT_KIND_TO_CODE.get(input.kind);
      if (kindCode === undefined)
        throw new Error(`Unsupported analysis input kind: ${input.kind}`);
      this.#inputIndex.set(id, {
        index: nextInputIndex++,
        version: input.version,
      });
      const standardId = JSON.stringify(['physical', input.kind, input.path]);
      const customKey = id === standardId ? null : id;
      const contentStamp = input.contentStamp ?? null;
      const utf8Id =
        input.textVersions === undefined
          ? null
          : this.internString(input.textVersions.utf8);
      const tsId =
        input.textVersions?.typescript === undefined
          ? null
          : this.internString(input.textVersions.typescript);
      const tuple: PositiveInputTuple = [
        this.internPath(input.path),
        kindCode,
        this.internString(input.version),
      ];
      if (
        customKey !== null ||
        contentStamp !== null ||
        utf8Id !== null ||
        tsId !== null
      )
        tuple.push(customKey);
      if (contentStamp !== null || utf8Id !== null || tsId !== null)
        tuple.push(contentStamp);
      if (utf8Id !== null || tsId !== null) tuple.push(utf8Id);
      if (tsId !== null) tuple.push(tsId);
      this.positiveInputs.push(tuple);
    }
  }

  encodeDependencies(value: unknown): unknown {
    if (!Array.isArray(value)) return value;
    const references: (number | [string, string])[] = [];
    for (const item of value) {
      if (
        !isPlainRecord(item) ||
        typeof item.inputId !== 'string' ||
        typeof item.expectedVersion !== 'string'
      )
        return value;
      const matched = this.#inputIndex.get(item.inputId);
      if (matched !== undefined && matched.version === item.expectedVersion)
        references.push(matched.index);
      else references.push([item.inputId, item.expectedVersion]);
    }
    const runs: number[] = [];
    for (let offset = 0; offset < references.length; offset += RUN_CHUNK) {
      const slice = references.slice(offset, offset + RUN_CHUNK);
      const key = JSON.stringify(slice);
      let id = this.#depRunMap.get(key);
      if (id === undefined) {
        id = this.depRuns.length;
        this.depRuns.push(slice);
        this.#depRunMap.set(key, id);
      }
      runs.push(id);
    }
    return { $d: runs };
  }

  encodeQueryIds(value: unknown): unknown {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
      return value;
    const runs: number[] = [];
    for (let offset = 0; offset < value.length; offset += RUN_CHUNK) {
      const slice = (value as string[]).slice(offset, offset + RUN_CHUNK);
      const key = JSON.stringify(slice);
      let id = this.#queryRunMap.get(key);
      if (id === undefined) {
        id = this.queryRuns.length;
        this.queryRuns.push(slice);
        this.#queryRunMap.set(key, id);
      }
      runs.push(id);
    }
    return { $q: runs };
  }

  encodeDataNode(node: unknown): unknown {
    return this.dataNodes.encode(node);
  }
}

class ShardDecoder implements ShardDecodeContext, ShardPathResolver {
  readonly #paths: readonly string[];
  readonly #strings: readonly string[];
  readonly #depRuns: readonly (readonly InputDependency[])[];
  readonly #queryRuns: readonly (readonly string[])[];
  readonly #dataNodes: DataNodeTableReader;
  readonly inputs: Record<string, AnalysisInput> = {};

  constructor(payload: ShardPayloadV6) {
    const isSimpleBase = isSimpleNormalizedPosixDirectory(payload.base);
    this.#paths = payload.p.map((entry) => {
      if (typeof entry !== 'string') throw new Error('Invalid shard path.');
      return decodePathValue(payload.base, isSimpleBase, entry);
    });
    this.#strings = payload.s.map((entry) => {
      if (typeof entry !== 'string') throw new Error('Invalid shard string.');
      return entry;
    });
    this.#dataNodes = new DataNodeTableReader(payload.dn, this);
    const indexedInputs: { inputId: string; version: string }[] = [];
    this.#decodeInputs(payload.in, indexedInputs);
    const sharedIndexedDependencies = Array.from<InputDependency | undefined>({
      length: indexedInputs.length,
    });
    const sharedLiteralDependencies = new Map<string, InputDependency>();
    this.#depRuns = payload.dr.map((run) => {
      if (!Array.isArray(run) || run.length > RUN_CHUNK)
        throw new Error('Invalid dependency run.');
      return run.map((entry) => {
        if (typeof entry === 'number') {
          if (
            !Number.isSafeInteger(entry) ||
            entry < 0 ||
            entry >= indexedInputs.length
          )
            throw new Error('Missing analysis input reference.');
          let shared = sharedIndexedDependencies[entry];
          if (shared === undefined) {
            const item = indexedInputs[entry]!;
            shared = shareValidatedDependency({
              inputId: item.inputId,
              expectedVersion: item.version,
            });
            sharedIndexedDependencies[entry] = shared;
          }
          return shared;
        }
        if (
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === 'string' &&
          typeof entry[1] === 'string'
        ) {
          const literalKey = `${entry[0]}\0${entry[1]}`;
          let shared = sharedLiteralDependencies.get(literalKey);
          if (shared === undefined) {
            shared = shareValidatedDependency({
              inputId: entry[0],
              expectedVersion: entry[1],
            });
            sharedLiteralDependencies.set(literalKey, shared);
          }
          return shared;
        }
        throw new Error('Invalid analysis dependency entry.');
      });
    });
    this.#queryRuns = payload.ql.map((run) => {
      if (
        !Array.isArray(run) ||
        run.length > RUN_CHUNK ||
        run.some((id) => typeof id !== 'string')
      )
        throw new Error('Invalid query ID run.');
      return run;
    });
  }

  #decodeInputs(
    inputTable: ShardPayloadV6['in'],
    indexed: { inputId: string; version: string }[],
  ): void {
    if (
      !isPlainRecord(inputTable) ||
      !Array.isArray(inputTable.missing) ||
      !Array.isArray(inputTable.items)
    )
      throw new Error('Invalid shard input table.');

    for (const group of inputTable.missing) {
      if (
        !Array.isArray(group) ||
        group.length !== 3 ||
        !Array.isArray(group[2])
      )
        throw new Error('Invalid shard missing-child group.');
      const directory = this.resolvePath(group[0]);
      const binding = this.resolveString(group[1]);
      const isSimpleDirectory = isSimpleNormalizedPosixDirectory(directory);
      const absentVersion = `absent:${binding}`;
      const childEntries = group[2];
      for (const childEntry of childEntries) {
        let child: string;
        let version: string;
        if (typeof childEntry === 'string') {
          child = childEntry;
          version = absentVersion;
        } else if (
          Array.isArray(childEntry) &&
          childEntry.length === 2 &&
          typeof childEntry[0] === 'string' &&
          typeof childEntry[1] === 'string'
        ) {
          child = childEntry[0];
          version = childEntry[1];
        } else {
          throw new Error('Invalid shard missing-child entry.');
        }
        const childPath =
          isSimpleDirectory &&
          child !== '.' &&
          child !== '..' &&
          SIMPLE_CHILD_NAME_RE.test(child)
            ? `${directory}/${child}`
            : normalizeAbsolutePath(path.join(directory, child));
        const inputId = physicalInputId('missing-child', childPath);
        if (Object.hasOwn(this.inputs, inputId))
          throw new Error('Duplicate analysis input key.');
        this.inputs[inputId] = {
          path: childPath,
          kind: 'missing-child',
          version,
        };
        indexed.push({ inputId, version });
      }
    }

    for (const tuple of inputTable.items) {
      if (!Array.isArray(tuple) || tuple.length < 3 || tuple.length > 7)
        throw new Error('Invalid shard input entry.');
      const filePath = this.resolvePath(tuple[0]);
      const kindCode = tuple[1];
      if (
        typeof kindCode !== 'number' ||
        !Number.isSafeInteger(kindCode) ||
        kindCode < 0 ||
        kindCode >= INPUT_KINDS.length
      )
        throw new Error('Invalid shard input kind.');
      const kind = INPUT_KINDS[kindCode]!;
      const version = this.resolveString(tuple[2]);
      const customKey = tuple[3];
      if (
        customKey !== undefined &&
        customKey !== null &&
        typeof customKey !== 'string'
      )
        throw new Error('Invalid shard input key.');
      const inputId =
        typeof customKey === 'string'
          ? customKey
          : physicalInputId(kind, filePath);
      const entry: AnalysisInput = { path: filePath, kind, version };
      const contentStamp = tuple[4];
      if (typeof contentStamp === 'string') entry.contentStamp = contentStamp;
      else if (contentStamp !== undefined && contentStamp !== null)
        throw new Error('Invalid shard content stamp.');
      const utf8Id = tuple[5];
      const tsId = tuple[6];
      if (utf8Id !== undefined && utf8Id !== null) {
        entry.textVersions = {
          utf8: this.resolveString(utf8Id),
          ...(tsId !== undefined &&
            tsId !== null && { typescript: this.resolveString(tsId) }),
        };
      }
      if (Object.hasOwn(this.inputs, inputId))
        throw new Error('Duplicate analysis input key.');
      if (typeof customKey === 'string')
        setOwnProperty(this.inputs, inputId, entry);
      else this.inputs[inputId] = entry;
      indexed.push({ inputId, version });
    }
  }

  resolvePath(id: unknown): string {
    if (
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      id < 0 ||
      id >= this.#paths.length
    )
      throw new Error('Missing analysis path reference.');
    return this.#paths[id]!;
  }

  resolveString(id: unknown): string {
    if (
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      id < 0 ||
      id >= this.#strings.length
    )
      throw new Error('Missing analysis string reference.');
    return this.#strings[id]!;
  }

  decodeDependencies(value: unknown): unknown {
    if (!isPlainRecord(value) || !Object.hasOwn(value, '$d')) return value;
    const runs = value.$d;
    if (!Array.isArray(runs))
      throw new Error('Invalid analysis dependency run references.');
    const result: InputDependency[] = [];
    for (const runId of runs) {
      if (
        typeof runId !== 'number' ||
        !Number.isSafeInteger(runId) ||
        runId < 0 ||
        runId >= this.#depRuns.length
      )
        throw new Error('Missing analysis dependency run.');
      const dependencyRun = this.#depRuns[runId]!;
      for (const dependency of dependencyRun) result.push(dependency);
    }
    return result;
  }

  decodeQueryIds(value: unknown): unknown {
    if (!isPlainRecord(value) || !Object.hasOwn(value, '$q')) return value;
    const runs = value.$q;
    if (!Array.isArray(runs))
      throw new Error('Invalid analysis query run references.');
    const result: string[] = [];
    for (const runId of runs) {
      if (
        typeof runId !== 'number' ||
        !Number.isSafeInteger(runId) ||
        runId < 0 ||
        runId >= this.#queryRuns.length
      )
        throw new Error('Missing analysis query run.');
      const queryRun = this.#queryRuns[runId]!;
      for (const id of queryRun) result.push(id);
    }
    return result;
  }

  decodeDataNode(value: unknown): unknown {
    return this.#dataNodes.decode(value);
  }
}

function encodeFileFactsRecord(value: unknown, encoder: ShardEncoder): unknown {
  if (
    !isPlainRecord(value) ||
    typeof value.filePath !== 'string' ||
    !Array.isArray(value.requests)
  )
    return encoder.canonicalize(value);
  const facts = value as unknown as FileDependencyFacts;
  return {
    ...facts,
    compilerVersion: encoder.internString(facts.compilerVersion),
    filePath: encoder.internPath(facts.filePath),
    sourceVersion: encoder.internString(facts.sourceVersion),
    ...(facts.physicalVersion !== undefined && {
      physicalVersion: encoder.internString(facts.physicalVersion),
    }),
    requests: facts.requests.map((request) => ({
      ...request,
      occurrence:
        request.occurrence.filePath === facts.filePath
          ? { ...request.occurrence, filePath: -1 }
          : {
              ...request.occurrence,
              filePath: encoder.internPath(request.occurrence.filePath),
            },
    })),
  };
}

function decodeFileFactsRecord(value: unknown, decoder: ShardDecoder): unknown {
  if (!isPlainRecord(value) || typeof value.filePath !== 'number') return value;
  const filePath = decoder.resolvePath(value.filePath);
  return {
    ...value,
    compilerVersion: decoder.resolveString(value.compilerVersion),
    filePath,
    sourceVersion: decoder.resolveString(value.sourceVersion),
    ...(value.physicalVersion !== undefined && {
      physicalVersion:
        typeof value.physicalVersion === 'number'
          ? decoder.resolveString(value.physicalVersion)
          : value.physicalVersion,
    }),
    requests: Array.isArray(value.requests)
      ? value.requests.map((request) =>
          isPlainRecord(request) && isPlainRecord(request.occurrence)
            ? {
                ...request,
                occurrence: {
                  ...request.occurrence,
                  filePath:
                    request.occurrence.filePath === -1
                      ? filePath
                      : typeof request.occurrence.filePath === 'number'
                        ? decoder.resolvePath(request.occurrence.filePath)
                        : request.occurrence.filePath,
                },
              }
            : request,
        )
      : value.requests,
  };
}

export function storedProjectReferences(references: unknown): unknown {
  return canonicalizeValue(references, true);
}

function encodeProjectRecord(value: unknown, encoder: ShardEncoder): unknown {
  if (
    !isPlainRecord(value) ||
    !Array.isArray(value.roots) ||
    !Array.isArray(value.members) ||
    !Array.isArray(value.environment)
  )
    return encoder.canonicalize(value);
  const project = value as unknown as ProjectRecord;
  return {
    roots: project.roots.map((file) => encoder.internPath(file)),
    members: project.members.map((file) => encoder.internPath(file)),
    environment: project.environment.map((file) => encoder.internPath(file)),
    references: storedProjectReferences(project.references),
  };
}

function decodeProjectRecord(value: unknown, decoder: ShardDecoder): unknown {
  if (!isPlainRecord(value) || !Array.isArray(value.roots)) return value;
  return {
    roots: value.roots.map((file) =>
      typeof file === 'number' ? decoder.resolvePath(file) : file,
    ),
    members: Array.isArray(value.members)
      ? value.members.map((file) =>
          typeof file === 'number' ? decoder.resolvePath(file) : file,
        )
      : value.members,
    environment: Array.isArray(value.environment)
      ? value.environment.map((file) =>
          typeof file === 'number' ? decoder.resolvePath(file) : file,
        )
      : value.environment,
    references: value.references,
  };
}

function encodeRawTarget(value: unknown, encoder: ShardEncoder): unknown {
  if (!isPlainRecord(value)) return value;
  const copy: Record<string, unknown> = { ...value };
  if (typeof copy.resolvedFileName === 'string')
    copy.resolvedFileName = encoder.internPath(copy.resolvedFileName);
  if (typeof copy.originalPath === 'string')
    copy.originalPath = encoder.internPath(copy.originalPath);
  return copy;
}

function decodeRawTarget(value: unknown, decoder: ShardDecoder): unknown {
  if (!isPlainRecord(value)) return value;
  const copy: Record<string, unknown> = { ...value };
  if (typeof copy.resolvedFileName === 'number')
    copy.resolvedFileName = decoder.resolvePath(copy.resolvedFileName);
  if (typeof copy.originalPath === 'number')
    copy.originalPath = decoder.resolvePath(copy.originalPath);
  return copy;
}

function encodeStringPathList(value: unknown, encoder: ShardEncoder): unknown {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value.map((item) => encoder.internPath(item))
    : value;
}

function decodeStringPathList(value: unknown, decoder: ShardDecoder): unknown {
  return Array.isArray(value) && value.every((item) => typeof item === 'number')
    ? value.map((item) => decoder.resolvePath(item))
    : value;
}

function encodeResolutionRecord(
  value: unknown,
  encoder: ShardEncoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    typeof value.contextId !== 'string' ||
    typeof value.file !== 'string'
  )
    return encoder.canonicalize(value);
  const query = value as unknown as ResolutionRecord;
  let encodedResult: unknown = query.result;
  if (isPlainRecord(query.result)) {
    const resolutionResult: Record<string, unknown> = { ...query.result };
    if (resolutionResult.resolvedModule !== undefined)
      resolutionResult.resolvedModule = encodeRawTarget(
        resolutionResult.resolvedModule,
        encoder,
      );
    if (resolutionResult.resolvedTypeReferenceDirective !== undefined)
      resolutionResult.resolvedTypeReferenceDirective = encodeRawTarget(
        resolutionResult.resolvedTypeReferenceDirective,
        encoder,
      );
    if (resolutionResult.failedLookupLocations !== undefined)
      resolutionResult.failedLookupLocations = encodeStringPathList(
        resolutionResult.failedLookupLocations,
        encoder,
      );
    if (resolutionResult.affectingLocations !== undefined)
      resolutionResult.affectingLocations = encodeStringPathList(
        resolutionResult.affectingLocations,
        encoder,
      );
    encodedResult = resolutionResult;
  }
  return {
    contextId: encoder.internString(query.contextId),
    file: encoder.internPath(query.file),
    request: canonicalizeValue(query.request, true),
    ...(query.targetOwners !== undefined && {
      targetOwners:
        query.targetOwners === null
          ? null
          : query.targetOwners.map((owner) => encoder.internPath(owner)),
    }),
    result: encodedResult,
    dependencies: encoder.encodeDependencies(query.dependencies),
    coverage: query.coverage,
  };
}

function decodeResolutionRecord(
  value: unknown,
  decoder: ShardDecoder,
): unknown {
  if (!isPlainRecord(value) || typeof value.file !== 'number') return value;
  let result: unknown = value.result;
  if (isPlainRecord(value.result)) {
    const resolutionResult: Record<string, unknown> = { ...value.result };
    if (resolutionResult.resolvedModule !== undefined)
      resolutionResult.resolvedModule = decodeRawTarget(
        resolutionResult.resolvedModule,
        decoder,
      );
    if (resolutionResult.resolvedTypeReferenceDirective !== undefined)
      resolutionResult.resolvedTypeReferenceDirective = decodeRawTarget(
        resolutionResult.resolvedTypeReferenceDirective,
        decoder,
      );
    if (resolutionResult.failedLookupLocations !== undefined)
      resolutionResult.failedLookupLocations = decodeStringPathList(
        resolutionResult.failedLookupLocations,
        decoder,
      );
    if (resolutionResult.affectingLocations !== undefined)
      resolutionResult.affectingLocations = decodeStringPathList(
        resolutionResult.affectingLocations,
        decoder,
      );
    result = resolutionResult;
  }
  return {
    contextId: decoder.resolveString(value.contextId),
    coverage: value.coverage,
    dependencies: decoder.decodeDependencies(value.dependencies),
    file: decoder.resolvePath(value.file),
    request: value.request,
    result,
    ...(value.targetOwners !== undefined && {
      targetOwners:
        value.targetOwners === null
          ? null
          : Array.isArray(value.targetOwners)
            ? value.targetOwners.map((owner) =>
                typeof owner === 'number' ? decoder.resolvePath(owner) : owner,
              )
            : value.targetOwners,
    }),
  };
}

function encodeVueContextRecord(
  value: unknown,
  encoder: ShardEncoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    !isPlainRecord(value.project) ||
    !isPlainRecord(value.environment) ||
    !isPlainRecord(value.queries) ||
    !isPlainRecord(value.moduleResolutions)
  )
    return encoder.canonicalize(value);
  const record = value as unknown as VueContextRecord;
  const queryKeys = Object.keys(record.queries).sort(compareCodeUnits);
  const queries: Record<string, unknown> = {};
  for (const key of queryKeys) {
    const entry = record.queries[key]!;
    queries[key] = {
      kind: entry.kind,
      data: encoder.encodeDataNode(entry.data),
    };
  }
  const hasAlignedQueryIds =
    record.queryIds.length === queryKeys.length &&
    record.queryIds.every((id, index) => id === queryKeys[index]);
  const moduleKeys = Object.keys(record.moduleResolutions).sort(
    compareCodeUnits,
  );
  const moduleResolutions: Record<string, unknown> = {};
  for (const key of moduleKeys) {
    const entry = record.moduleResolutions[key]!;
    moduleResolutions[key] = {
      m: entry.members.map((file) => encoder.internPath(file)),
      d: encoder.encodeDependencies(entry.dependencies),
      r: encoder.encodeDataNode(entry.result),
      o:
        entry.targetOwners === null
          ? null
          : entry.targetOwners.map((owner) => encoder.internPath(owner)),
    };
  }
  return {
    adapter: record.adapter,
    project: {
      configPath: encoder.internPath(record.project.configPath),
      ...(record.project.sourceConfigPath !== undefined && {
        sourceConfigPath: encoder.internPath(record.project.sourceConfigPath),
      }),
    },
    identity: canonicalizeValue(record.identity, true),
    dependencies: encoder.encodeDependencies(record.dependencies),
    environment: {
      ...record.environment,
      effectiveTypeRoots: record.environment.effectiveTypeRoots.map(
        (directory) => encoder.internPath(directory),
      ),
      dependencies: encoder.encodeDependencies(record.environment.dependencies),
    },
    members: record.members.map((file) => encoder.internPath(file)),
    generated: Object.entries(record.generated)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([file, digest]) => [encoder.internPath(file), digest]),
    declarationCoverage: Object.entries(record.declarationCoverage)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([file, decision]) => [
        encoder.internPath(file),
        {
          ...decision,
          members: decision.members.map((member) => encoder.internPath(member)),
        },
      ]),
    queries,
    queryIds: hasAlignedQueryIds ? 0 : record.queryIds,
    moduleResolutions,
    moduleContextId: record.moduleContextId,
    complete: record.complete,
  };
}

function decodeVueContextRecord(
  value: unknown,
  decoder: ShardDecoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    !isPlainRecord(value.project) ||
    !isPlainRecord(value.environment) ||
    !isPlainRecord(value.queries) ||
    !isPlainRecord(value.moduleResolutions)
  )
    return value;
  const queries: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value.queries)) {
    if (!isPlainRecord(entry)) {
      queries[key] = entry;
      continue;
    }
    queries[key] = {
      kind: entry.kind,
      data: decoder.decodeDataNode(entry.data),
    };
  }
  const moduleResolutions: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value.moduleResolutions)) {
    if (!isPlainRecord(entry) || !Object.hasOwn(entry, 'r')) {
      moduleResolutions[key] = entry;
      continue;
    }
    moduleResolutions[key] = {
      members: Array.isArray(entry.m)
        ? entry.m.map((file) => decoder.resolvePath(file))
        : entry.m,
      dependencies: decoder.decodeDependencies(entry.d),
      result: decoder.decodeDataNode(entry.r),
      targetOwners:
        entry.o === null
          ? null
          : Array.isArray(entry.o)
            ? entry.o.map((owner) => decoder.resolvePath(owner))
            : entry.o,
    };
  }
  const generated: Record<string, unknown> = {};
  if (Array.isArray(value.generated)) {
    for (const entry of value.generated) {
      if (!Array.isArray(entry) || entry.length !== 2)
        throw new Error('Invalid Vue generated entry.');
      generated[decoder.resolvePath(entry[0])] = entry[1];
    }
  }
  const declarationCoverage: Record<string, unknown> = {};
  if (Array.isArray(value.declarationCoverage)) {
    for (const entry of value.declarationCoverage) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        !isPlainRecord(entry[1])
      )
        throw new Error('Invalid Vue declaration coverage entry.');
      const decision = entry[1];
      declarationCoverage[decoder.resolvePath(entry[0])] = {
        ...decision,
        members: Array.isArray(decision.members)
          ? decision.members.map((member) => decoder.resolvePath(member))
          : decision.members,
      };
    }
  }
  const project = value.project;
  const environment = value.environment;
  return {
    adapter: value.adapter,
    project: {
      configPath:
        typeof project.configPath === 'number'
          ? decoder.resolvePath(project.configPath)
          : project.configPath,
      ...(project.sourceConfigPath !== undefined && {
        sourceConfigPath:
          typeof project.sourceConfigPath === 'number'
            ? decoder.resolvePath(project.sourceConfigPath)
            : project.sourceConfigPath,
      }),
    },
    identity: value.identity,
    dependencies: decoder.decodeDependencies(value.dependencies),
    environment: {
      ...environment,
      effectiveTypeRoots: Array.isArray(environment.effectiveTypeRoots)
        ? environment.effectiveTypeRoots.map((directory) =>
            decoder.resolvePath(directory),
          )
        : environment.effectiveTypeRoots,
      dependencies: decoder.decodeDependencies(environment.dependencies),
    },
    members: Array.isArray(value.members)
      ? value.members.map((file) => decoder.resolvePath(file))
      : value.members,
    generated,
    declarationCoverage,
    queries,
    queryIds: value.queryIds === 0 ? Object.keys(queries) : value.queryIds,
    moduleResolutions,
    moduleContextId: value.moduleContextId,
    complete: value.complete,
  };
}

function encodeSourceConfigRecord(
  value: unknown,
  encoder: ShardEncoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    !isPlainRecord(value.authority) ||
    !isPlainRecord(value.projections)
  )
    return encoder.canonicalize(value);
  const record = value as unknown as SourceConfigRecord;
  const projections: Record<string, unknown> = {};
  for (const key of Object.keys(record.projections).sort(compareCodeUnits)) {
    const entry = record.projections[key]!;
    projections[key] = {
      data: entry.data,
      reads: encodeDiscoveryList(entry.reads, encoder),
      integrity: entry.integrity,
    };
  }
  return {
    authority: canonicalizeValue(record.authority),
    projections,
  };
}

function decodeSourceConfigRecord(
  value: unknown,
  decoder: ShardDecoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    !isPlainRecord(value.authority) ||
    !isPlainRecord(value.projections)
  )
    return value;
  const projections: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value.projections)) {
    if (!isPlainRecord(entry)) {
      projections[key] = entry;
      continue;
    }
    projections[key] = {
      data: entry.data,
      reads: decodeDiscoveryList(entry.reads, decoder),
      integrity: entry.integrity,
    };
  }
  return { authority: value.authority, projections };
}

function encodeAstroContextRecord(
  value: unknown,
  encoder: ShardEncoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    typeof value.configPath !== 'string' ||
    typeof value.identity !== 'string' ||
    typeof value.data !== 'string' ||
    typeof value.integrity !== 'string' ||
    !Array.isArray(value.reads)
  )
    return encoder.canonicalize(value);
  const record = value as unknown as AstroContextRecord;
  return {
    configPath: encoder.internPath(record.configPath),
    identity: record.identity,
    data: record.data,
    reads: encodeDiscoveryList(record.reads, encoder),
    integrity: record.integrity,
  };
}

function decodeAstroContextRecord(
  value: unknown,
  decoder: ShardDecoder,
): unknown {
  if (!isPlainRecord(value) || typeof value.configPath !== 'number')
    return value;
  return {
    configPath: decoder.resolvePath(value.configPath),
    identity: value.identity,
    data: value.data,
    reads: decodeDiscoveryList(value.reads, decoder),
    integrity: value.integrity,
  };
}

function encodeDeclarationCandidateRecord(
  value: unknown,
  encoder: ShardEncoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    typeof value.sourceConfig !== 'string' ||
    typeof value.generatedConfig !== 'string' ||
    typeof value.identity !== 'string' ||
    typeof value.data !== 'string' ||
    typeof value.integrity !== 'string' ||
    !Array.isArray(value.reads)
  )
    return encoder.canonicalize(value);
  const record = value as unknown as DeclarationCandidateRecord;
  return {
    sourceConfig: encoder.internPath(record.sourceConfig),
    generatedConfig: encoder.internPath(record.generatedConfig),
    identity: record.identity,
    data: record.data,
    reads: encodeDiscoveryList(record.reads, encoder),
    integrity: record.integrity,
  };
}

function decodeDeclarationCandidateRecord(
  value: unknown,
  decoder: ShardDecoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    typeof value.sourceConfig !== 'number' ||
    typeof value.generatedConfig !== 'number'
  )
    return value;
  return {
    sourceConfig: decoder.resolvePath(value.sourceConfig),
    generatedConfig: decoder.resolvePath(value.generatedConfig),
    identity: value.identity,
    data: value.data,
    reads: decodeDiscoveryList(value.reads, decoder),
    integrity: value.integrity,
  };
}

function encodeModuleProjectionRecord(
  value: unknown,
  encoder: ShardEncoder,
): unknown {
  if (
    !isPlainRecord(value) ||
    typeof value.sourceConfig !== 'string' ||
    !Array.isArray(value.resolutions) ||
    !Array.isArray(value.reads) ||
    !Array.isArray(value.stagedFiles)
  )
    return encoder.canonicalize(value);
  const record = value as unknown as ModuleProjectionRecord;
  return {
    sourceConfig: encoder.internPath(record.sourceConfig),
    identity: record.identity,
    resolutions: record.resolutions.map((item) =>
      item === null
        ? null
        : [encoder.internPath(item.target), item.external ? 1 : 0],
    ),
    reads: encodeDiscoveryList(record.reads, encoder),
    stagedFiles: record.stagedFiles.map((file) => encoder.internPath(file)),
  };
}

function decodeModuleProjectionRecord(
  value: unknown,
  decoder: ShardDecoder,
): unknown {
  if (!isPlainRecord(value) || typeof value.sourceConfig !== 'number')
    return value;
  return {
    sourceConfig: decoder.resolvePath(value.sourceConfig),
    identity: value.identity,
    resolutions: Array.isArray(value.resolutions)
      ? value.resolutions.map((item) => {
          if (item === null) return null;
          if (!Array.isArray(item) || item.length !== 2)
            throw new Error('Invalid module projection resolution.');
          return {
            target: decoder.resolvePath(item[0]),
            external: Boolean(item[1]),
          };
        })
      : value.resolutions,
    reads: decodeDiscoveryList(value.reads, decoder),
    stagedFiles: Array.isArray(value.stagedFiles)
      ? value.stagedFiles.map((file) => decoder.resolvePath(file))
      : value.stagedFiles,
  };
}

function sortedEntries(
  table: Record<string, unknown> | undefined,
): [string, unknown][] {
  return table === undefined
    ? []
    : Object.keys(table)
        .sort(compareCodeUnits)
        .map((key) => [key, table[key]]);
}

export function encodeShardPayload(
  scope: string | null,
  kind: AnalysisBlockKind,
  records: Record<string, Record<string, unknown>>,
  options?: EncodeShardPayloadOptions,
): ShardPayloadV6 {
  const base = chooseBaseDirectory(scope, records);
  const encoder = new ShardEncoder(base);
  const nativeTables = new NativeTableWriter(encoder);
  encoder.encodeInputs(records.inputs ?? {});

  const groups: ShardPayloadV6['g'] = {};
  const contextReferences = new Map<string, EncodedNativeContextReference>();

  const contextsEntries = sortedEntries(records.contexts);
  if (contextsEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of contextsEntries) {
      const result = encodeNativeContextRecord(
        row,
        nativeTables,
        encoder,
        options?.coverageWriter,
      );
      if (result.ref !== undefined) contextReferences.set(id, result.ref);
      setOwnProperty(encoded, id, result.encoded);
    }
    groups.contexts = encoded;
  }

  const importersEntries = sortedEntries(records.importers);
  if (importersEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of importersEntries)
      setOwnProperty(
        encoded,
        id,
        encodeImporterRecord(row, contextReferences, encoder),
      );
    groups.importers = encoded;
  }

  const filesEntries = sortedEntries(records.files);
  if (filesEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [file, row] of filesEntries)
      setOwnProperty(
        encoded,
        String(encoder.internPath(file)),
        encodeFileFactsRecord(row, encoder),
      );
    groups.files = encoded;
  }

  const projectsEntries = sortedEntries(records.projects);
  if (projectsEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of projectsEntries)
      setOwnProperty(encoded, id, encodeProjectRecord(row, encoder));
    groups.projects = encoded;
  }

  const queriesEntries = sortedEntries(records.queries);
  if (queriesEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of queriesEntries)
      setOwnProperty(encoded, id, encodeResolutionRecord(row, encoder));
    groups.queries = encoded;
  }

  const runtimeEntries = sortedEntries(records.runtimeQueries);
  if (runtimeEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of runtimeEntries)
      setOwnProperty(encoded, id, encodeResolutionRecord(row, encoder));
    groups.runtimeQueries = encoded;
  }

  const vueEntries = sortedEntries(records.vueContexts);
  if (vueEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of vueEntries)
      setOwnProperty(encoded, id, encodeVueContextRecord(row, encoder));
    groups.vueContexts = encoded;
  }

  const astroEntries = sortedEntries(records.astroContexts);
  if (astroEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of astroEntries)
      setOwnProperty(encoded, id, encodeAstroContextRecord(row, encoder));
    groups.astroContexts = encoded;
  }

  const sourceConfigEntries = sortedEntries(records.sourceConfigs);
  if (sourceConfigEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of sourceConfigEntries)
      setOwnProperty(encoded, id, encodeSourceConfigRecord(row, encoder));
    groups.sourceConfigs = encoded;
  }

  const projectionEntries = sortedEntries(records.moduleProjections);
  if (projectionEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of projectionEntries)
      setOwnProperty(encoded, id, encodeModuleProjectionRecord(row, encoder));
    groups.moduleProjections = encoded;
  }

  const declarationCandidateEntries = sortedEntries(
    records.declarationCandidates,
  );
  if (declarationCandidateEntries.length > 0) {
    const encoded: Record<string, unknown> = {};
    for (const [id, row] of declarationCandidateEntries)
      setOwnProperty(
        encoded,
        id,
        encodeDeclarationCandidateRecord(row, encoder),
      );
    groups.declarationCandidates = encoded;
  }

  let sharedCoverage: Record<string, unknown> | undefined;
  const sharedCoverageIndexes = options?.sharedCoverageIndexes;
  if (
    kind === 'ledger' &&
    sharedCoverageIndexes !== undefined &&
    sharedCoverageIndexes.size > 0
  ) {
    sharedCoverage = {};
    const digests = sharedCoverageIndexes
      .keys()
      .toArray()
      .sort(compareCodeUnits);
    for (const digest of digests) {
      setOwnProperty(
        sharedCoverage,
        digest,
        encodeCoverageIndex(
          sharedCoverageIndexes.get(digest)!,
          nativeTables,
          encoder,
        ),
      );
    }
  }

  const nt = nativeTables.exportTables();
  const dn = encoder.dataNodes.entries;
  return {
    v: 6,
    scope,
    kind,
    base,
    p: encoder.paths,
    s: encoder.strings,
    in: {
      missing: encoder.missingInputs,
      items: encoder.positiveInputs,
    },
    dr: encoder.depRuns,
    ql: encoder.queryRuns,
    ...(dn.length > 0 && { dn }),
    ...(nt !== undefined && { nt }),
    ...(sharedCoverage !== undefined && { ci: sharedCoverage }),
    g: groups,
  };
}

export function decodeShardPayload(
  value: unknown,
  expected: { scope: string | null; kind: AnalysisBlockKind },
  options?: DecodeShardPayloadOptions,
): Record<GroupName, Record<string, unknown>> {
  if (!isPlainRecord(value)) throw new Error('Invalid analysis shard payload.');
  if (value.v !== 6) throw new Error('Incompatible analysis shard version.');
  if (value.scope !== expected.scope)
    throw new Error('Analysis block scope changed.');
  if (value.kind !== expected.kind)
    throw new Error('Analysis block category changed.');
  if (
    typeof value.base !== 'string' ||
    !Array.isArray(value.p) ||
    !Array.isArray(value.s) ||
    !Array.isArray(value.dr) ||
    !Array.isArray(value.ql) ||
    !isPlainRecord(value.in) ||
    !isPlainRecord(value.g)
  )
    throw new Error('Malformed analysis shard structure.');

  for (const group of Object.keys(value.g)) {
    if (group === 'inputs' || !ALLOWED_GROUPS.has(group))
      throw new Error('Unexpected analysis record groups.');
  }

  const payload = value as unknown as ShardPayloadV6;
  const decoder = new ShardDecoder(payload);
  const nativeTables = new NativeTableReader(payload.nt, decoder);

  let ledgerSharedCoverage: Map<string, SourceConfigCoverageIndex> | undefined;
  if (payload.ci !== undefined) {
    if (expected.kind !== 'ledger' || !isPlainRecord(payload.ci))
      throw new Error('Invalid shared coverage index table.');
    ledgerSharedCoverage = new Map();
    for (const [digest, rawIndex] of Object.entries(payload.ci)) {
      ledgerSharedCoverage.set(
        digest,
        decodeCoverageIndex(rawIndex, nativeTables, decoder),
      );
    }
    options?.onSharedCoverageIndexes?.(ledgerSharedCoverage);
  }

  const coverageReader: SharedCoverageIndexReader | undefined =
    options?.coverageReader ??
    (ledgerSharedCoverage === undefined
      ? undefined
      : {
          resolve(digest: string): SourceConfigCoverageIndex {
            const resolved = ledgerSharedCoverage.get(digest);
            if (resolved === undefined)
              throw new Error('Missing shared coverage index reference.');
            return resolved;
          },
        });

  const result: Record<GroupName, Record<string, unknown>> = {
    inputs: decoder.inputs,
    files: {},
    queries: {},
    runtimeQueries: {},
    importers: {},
    projects: {},
    contexts: {},
    vueContexts: {},
    astroContexts: {},
    sourceConfigs: {},
    moduleProjections: {},
    declarationCandidates: {},
  };

  const contextReferences = new Map<string, NativeContextReference>();
  if (payload.g.contexts !== undefined) {
    if (!isPlainRecord(payload.g.contexts))
      throw new Error('Invalid contexts group.');
    for (const [id, raw] of Object.entries(payload.g.contexts)) {
      const decoded = decodeNativeContextRecord(
        raw,
        nativeTables,
        decoder,
        coverageReader,
      );
      if (decoded.ref !== undefined) contextReferences.set(id, decoded.ref);
      setOwnProperty(result.contexts, id, decoded.record);
    }
  }

  if (payload.g.importers !== undefined) {
    if (!isPlainRecord(payload.g.importers))
      throw new Error('Invalid importers group.');
    for (const [id, raw] of Object.entries(payload.g.importers))
      setOwnProperty(
        result.importers,
        id,
        decodeImporterRecord(raw, contextReferences, decoder),
      );
  }

  if (payload.g.files !== undefined) {
    if (!isPlainRecord(payload.g.files))
      throw new Error('Invalid files group.');
    for (const [key, raw] of Object.entries(payload.g.files)) {
      const index = Number(key);
      const filePath =
        Number.isSafeInteger(index) && String(index) === key
          ? decoder.resolvePath(index)
          : key;
      setOwnProperty(
        result.files,
        filePath,
        decodeFileFactsRecord(raw, decoder),
      );
    }
  }

  if (payload.g.projects !== undefined) {
    if (!isPlainRecord(payload.g.projects))
      throw new Error('Invalid projects group.');
    for (const [id, raw] of Object.entries(payload.g.projects))
      setOwnProperty(result.projects, id, decodeProjectRecord(raw, decoder));
  }

  if (payload.g.queries !== undefined) {
    if (!isPlainRecord(payload.g.queries))
      throw new Error('Invalid queries group.');
    for (const [id, raw] of Object.entries(payload.g.queries))
      setOwnProperty(result.queries, id, decodeResolutionRecord(raw, decoder));
  }

  if (payload.g.runtimeQueries !== undefined) {
    if (!isPlainRecord(payload.g.runtimeQueries))
      throw new Error('Invalid runtimeQueries group.');
    for (const [id, raw] of Object.entries(payload.g.runtimeQueries))
      setOwnProperty(
        result.runtimeQueries,
        id,
        decodeResolutionRecord(raw, decoder),
      );
  }

  if (payload.g.vueContexts !== undefined) {
    if (!isPlainRecord(payload.g.vueContexts))
      throw new Error('Invalid vueContexts group.');
    for (const [id, raw] of Object.entries(payload.g.vueContexts))
      setOwnProperty(
        result.vueContexts,
        id,
        decodeVueContextRecord(raw, decoder),
      );
  }

  if (payload.g.astroContexts !== undefined) {
    if (!isPlainRecord(payload.g.astroContexts))
      throw new Error('Invalid astroContexts group.');
    for (const [id, raw] of Object.entries(payload.g.astroContexts))
      setOwnProperty(
        result.astroContexts,
        id,
        decodeAstroContextRecord(raw, decoder),
      );
  }

  if (payload.g.sourceConfigs !== undefined) {
    if (!isPlainRecord(payload.g.sourceConfigs))
      throw new Error('Invalid sourceConfigs group.');
    for (const [id, raw] of Object.entries(payload.g.sourceConfigs))
      setOwnProperty(
        result.sourceConfigs,
        id,
        decodeSourceConfigRecord(raw, decoder),
      );
  }

  if (payload.g.moduleProjections !== undefined) {
    if (!isPlainRecord(payload.g.moduleProjections))
      throw new Error('Invalid moduleProjections group.');
    for (const [id, raw] of Object.entries(payload.g.moduleProjections))
      setOwnProperty(
        result.moduleProjections,
        id,
        decodeModuleProjectionRecord(raw, decoder),
      );
  }

  if (payload.g.declarationCandidates !== undefined) {
    if (!isPlainRecord(payload.g.declarationCandidates))
      throw new Error('Invalid declarationCandidates group.');
    for (const [id, raw] of Object.entries(payload.g.declarationCandidates))
      setOwnProperty(
        result.declarationCandidates,
        id,
        decodeDeclarationCandidateRecord(raw, decoder),
      );
  }

  return result;
}

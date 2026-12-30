import {
  normalizeAbsolutePath,
  toPosixPath,
  toRelativePath,
} from '#utils/path';
import { createHash } from 'node:crypto';
import path from 'pathe';
import {
  availableEvidenceMemoryBytes,
  reserveEvidenceBytes,
} from '../../utils/evidence-budget';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import type { CheckerOwnershipPlan } from './checker-ownership-types';
import type {
  ManifestConsumerBindings,
  ManifestFields,
} from './manifest-stream';
import type { SvelteDeclarationBinding } from './svelte-consumer-view';
import type { GeneratedDependencyEdge } from './types';

export class ManifestStreamFormatError extends Error {
  override readonly name = 'ManifestStreamFormatError';
  field?: string;
}

class AlternateManifestLayout extends Error {
  override readonly name = 'AlternateManifestLayout';
}

function invalid(field: string): never {
  throw Object.assign(
    new ManifestStreamFormatError(
      `Generated manifest stream differs from the staged ${field} binding.`,
    ),
    { field },
  );
}

function alternateLayout(field: string): never {
  throw new AlternateManifestLayout(
    `Unexpected v7 manifest layout for ${field}.`,
  );
}

const DECODE_CHUNK_CEILING = 32 * 1024;

interface DecodeBudget {
  ensure(bytes: number): void;
  reset(): void;
  release(): void;
}

function createDecodeBudget(ceiling = DECODE_CHUNK_CEILING): DecodeBudget {
  const quarterAvailable = Math.floor(availableEvidenceMemoryBytes() / 4);
  const base = Math.min(ceiling, Math.max(0, quarterAvailable));
  const reservation = reserveEvidenceBytes('decode', base);
  let held = base;
  return {
    ensure(bytes: number) {
      if (bytes <= held) return;
      reservation.resize(bytes);
      held = bytes;
    },
    reset() {
      if (held <= base) return;
      reservation.resize(base);
      held = base;
    },
    release() {
      reservation.release();
    },
  };
}

function* linesOf(chunks: Iterable<string | Uint8Array>): Generator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const budget = createDecodeBudget();
  try {
    let remainder = '';
    for (const chunk of chunks) {
      const size = typeof chunk === 'string' ? chunk.length : chunk.byteLength;
      budget.ensure((remainder.length + size) * 4);
      const decoded =
        typeof chunk === 'string'
          ? chunk
          : decoder.decode(chunk, { stream: true });
      let start = 0;
      for (
        let end = decoded.indexOf('\n');
        end !== -1;
        end = decoded.indexOf('\n', start)
      ) {
        yield remainder + decoded.slice(start, end);
        remainder = '';
        start = end + 1;
      }
      remainder += decoded.slice(start);
    }
    if (remainder + decoder.decode() !== '') alternateLayout('line ending');
  } finally {
    budget.release();
  }
}

function parse(text: string): unknown {
  return JSON.parse(text);
}

function readField(
  head: string,
  lines: Iterator<string>,
  budget: DecodeBudget,
): { value: unknown; hasComma: boolean } {
  let text = head;
  if (head === '{' || head === '[') {
    for (;;) {
      const line = lines.next().value as string | undefined;
      if (line === undefined || line === '}' || line.startsWith('  "'))
        alternateLayout('record framing');
      budget.ensure((text.length + line.length + 1) * 16);
      text += `\n${line}`;
      if (/^ {2}[}\]],?$/.test(line)) break;
    }
  }
  budget.ensure(text.length * 16);
  return { value: parse(text.replace(/,$/, '')), hasComma: text.endsWith(',') };
}

function readObjectRow(
  lines: Iterator<string>,
  budget: DecodeBudget,
): { value: unknown; hasComma: boolean } {
  let text = '{';
  for (;;) {
    const row = lines.next().value as string | undefined;
    if (row === undefined || row === '}' || row.startsWith('  "'))
      alternateLayout('array record framing');
    budget.ensure((text.length + row.length + 1) * 16);
    if (row === '    }' || row === '    },')
      return { value: parse(`${text}\n}`), hasComma: row.endsWith(',') };
    text += `\n${row}`;
  }
}

interface ValidatedEdge {
  readonly fromChecker: string;
  readonly fromConfig: string;
  readonly toChecker: string;
  readonly toConfig: string;
  readonly file: string;
  readonly importedSpecifier: string;
  readonly resolvedFile: string;
  readonly kind:
    | 'declaration-provider'
    | 'framework-schedule'
    | 'framework-declaration';
  readonly cacheReuse: 'reusable' | 'non-reusable' | undefined;
}

function countOwnKeys(record: Record<string, unknown>): number {
  let count = 0;
  for (const key in record) {
    if (Object.hasOwn(record, key)) count++;
  }
  return count;
}

function validateEdgeRecord(value: unknown): ValidatedEdge {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    invalid('dependency edge');
  const edge = value as Record<string, unknown>;
  const {
    fromChecker,
    fromConfig,
    toChecker,
    toConfig,
    file,
    importedSpecifier,
    resolvedFile,
    kind,
    cacheReuse,
  } = edge;
  if (
    typeof fromChecker !== 'string' ||
    typeof fromConfig !== 'string' ||
    typeof toChecker !== 'string' ||
    typeof toConfig !== 'string' ||
    typeof file !== 'string' ||
    typeof importedSpecifier !== 'string' ||
    typeof resolvedFile !== 'string'
  )
    invalid('dependency edge fields');
  if (kind === 'declaration-provider') {
    if (cacheReuse !== 'reusable' && cacheReuse !== 'non-reusable')
      invalid('declaration cache binding');
    if (countOwnKeys(edge) !== 9) invalid('dependency edge fields');
    return {
      fromChecker,
      fromConfig,
      toChecker,
      toConfig,
      file,
      importedSpecifier,
      resolvedFile,
      kind,
      cacheReuse,
    };
  }
  if (
    (kind !== 'framework-schedule' && kind !== 'framework-declaration') ||
    countOwnKeys(edge) !== 8 ||
    Object.hasOwn(edge, 'cacheReuse')
  )
    invalid('framework dependency binding');
  return {
    fromChecker,
    fromConfig,
    toChecker,
    toConfig,
    file,
    importedSpecifier,
    resolvedFile,
    kind,
    cacheReuse: undefined,
  };
}

interface ManifestAuditInput {
  fields: ManifestFields;
  edges: readonly GeneratedDependencyEdge[];
  root: string;
  ownershipPlan: CheckerOwnershipPlan;
  consumerView?: ManifestConsumerBindings;
  ownedArtifacts: readonly string[];
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  return typeof value !== 'object' || value === null || Array.isArray(value)
    ? invalid(field)
    : (value as Record<string, unknown>);
}

function absolute(root: string, value: unknown, field: string): string {
  return typeof value === 'string'
    ? normalizeAbsolutePath(path.join(root, value))
    : invalid(field);
}

function assertOwnership(value: unknown, input: ManifestAuditInput): void {
  const { configs, solutions } = asRecord(value, 'ownership');
  const { root, ownershipPlan } = input;
  if (
    !Array.isArray(configs) ||
    !Array.isArray(solutions) ||
    configs.length !==
      ownershipPlan.typeConfigs.size + ownershipPlan.solutions.size ||
    solutions.length !== ownershipPlan.solutions.size
  )
    invalid('ownership inventory');
  const seen = new Set<string>();
  for (const value of configs) {
    const row = asRecord(value, 'config ownership');
    const config = absolute(root, row.config, 'owner path');
    if (seen.has(config)) invalid('duplicate ownership');
    if (row.role === 'type') {
      const owner = ownershipPlan.typeConfigs.get(config)?.finalOwner;
      if (owner === undefined || row.owner !== owner) invalid('config owner');
    } else if (row.role !== 'solution' || !ownershipPlan.solutions.has(config))
      invalid('solution owner');
    seen.add(config);
  }
  seen.clear();
  for (const value of solutions) {
    const row = asRecord(value, 'solution membership');
    const config = absolute(root, row.config, 'solution path');
    const solution = ownershipPlan.solutions.get(config);
    if (
      solution === undefined ||
      seen.has(config) ||
      !Array.isArray(row.sources) ||
      row.sources.length !== solution.sourceConfigPaths.length ||
      !Array.isArray(row.checkers) ||
      row.declaredChecker !== solution.declaredConstraint
    )
      invalid('solution membership');
    const checkers = new Set<string>();
    for (const [index, source] of row.sources.entries()) {
      const sourcePath = absolute(root, source, 'solution member path');
      if (sourcePath !== solution.sourceConfigPaths[index])
        invalid('solution member');
      const checker = ownershipPlan.typeConfigs.get(sourcePath)?.finalOwner;
      if (checker === undefined) invalid('solution member checker');
      checkers.add(checker);
    }
    if (
      row.checkers.length !== checkers.size ||
      row.checkers.some(
        (checker) => typeof checker !== 'string' || !checkers.delete(checker),
      )
    )
      invalid('solution checker inventory');
    seen.add(config);
  }
}

function assertDeclarationBinding(
  value: unknown,
  binding: SvelteDeclarationBinding,
  input: ManifestAuditInput,
): void {
  const { consumerView, root } = input;
  const row = asRecord(value, 'declaration mirror');
  if (
    Object.keys(row).length !== 6 ||
    absolute(root, row.sourceConfig, 'mirror source config') !==
      binding.sourceConfig ||
    absolute(root, row.sourceFile, 'mirror source file') !==
      binding.sourceFile ||
    absolute(root, row.outputFile, 'mirror output file') !==
      binding.outputFile ||
    absolute(root, row.mirrorFile, 'mirror path') !== binding.mirrorFile ||
    row.contentIdentity !== binding.contentIdentity ||
    row.receipt !== consumerView?.receiptIdentity
  )
    invalid('declaration mirror identity');
}

const arrayFields = new Set([
  'dependencyEdges',
  'ownedArtifacts',
  'declarationBindings',
]);
type ManifestArray =
  | 'dependencyEdges'
  | 'ownedArtifacts'
  | 'declarationBindings';

interface ManifestStreamVisitor {
  beginArray?(key: ManifestArray): void;
  row(key: ManifestArray, value: unknown, index: number): void;
  endArray?(key: ManifestArray, count: number): void;
  field(key: string, value: unknown): void;
}

function readArray(
  key: ManifestArray,
  head: string,
  lines: Iterator<string>,
  budget: DecodeBudget,
  visitor: ManifestStreamVisitor,
): { hasComma: boolean } {
  visitor.beginArray?.(key);
  if (head === '[]' || head === '[],') {
    visitor.endArray?.(key, 0);
    return { hasComma: head.endsWith(',') };
  }
  if (head !== '[') alternateLayout(key);
  let hasComma = true;
  let index = 0;
  for (;;) {
    const line = lines.next().value as string | undefined;
    if (line === '  ]' || line === '  ],') {
      if (index === 0) alternateLayout(key);
      if (hasComma) invalid(`${key} count`);
      visitor.endArray?.(key, index);
      return { hasComma: line.endsWith(',') };
    }
    if (!hasComma || line === undefined) invalid(`${key} count`);
    if (key === 'ownedArtifacts') {
      if (!line.startsWith('    "')) alternateLayout(key);
      budget.ensure(line.length * 16);
      visitor.row(key, parse(line.replace(/,$/, '')), index);
      hasComma = line.endsWith(',');
    } else {
      if (line !== '    {') alternateLayout(key);
      const row = readObjectRow(lines, budget);
      visitor.row(key, row.value, index);
      hasComma = row.hasComma;
    }
    budget.reset();
    index++;
  }
}

function readManifestFields(
  lines: Generator<string>,
  visitor: ManifestStreamVisitor,
): Set<string> {
  const visited = new Set<string>();
  const budget = createDecodeBudget();
  let hasComma = false;
  try {
    if (lines.next().value !== '{') alternateLayout('document framing');
    for (const line of lines) {
      if (line === '}') {
        if (hasComma) invalid('document framing');
        const trailing = lines.next();
        if (!trailing.done) {
          if (
            trailing.value.trim() === '' &&
            lines.every((row) => row.trim() === '')
          )
            alternateLayout('trailing whitespace');
          invalid('document framing');
        }
        return visited;
      }
      const match = /^ {2}"([A-Za-z]+)": (.*)$/.exec(line);
      if (match === null) alternateLayout('field framing');
      const [, key, head] = match;
      if (visited.has(key!)) invalid(`duplicate ${key}`);
      if (!hasComma && visited.size > 0) invalid('field separator');
      visited.add(key!);
      if (arrayFields.has(key!)) {
        ({ hasComma } = readArray(
          key as ManifestArray,
          head!,
          lines,
          budget,
          visitor,
        ));
      } else {
        const field = readField(head!, lines, budget);
        hasComma = field.hasComma;
        visitor.field(key!, field.value);
      }
      budget.reset();
    }
    return invalid('document framing');
  } finally {
    lines.return(undefined);
    budget.release();
  }
}

function isVersionSevenPurpose(line: string | undefined): boolean {
  return (
    line === '  "purpose": "complete",' ||
    line === '  "purpose": "producer-build",'
  );
}

function isCanonicalV7Header(prefix: readonly (string | undefined)[]): boolean {
  const [start, version, purpose, generatedBy] = prefix;
  return (
    start === '{' &&
    version === '  "version": 7,' &&
    (isVersionSevenPurpose(purpose) ||
      (purpose === '  "generatedBy": "limina",' &&
        generatedBy?.startsWith('  "checkers": ') === true))
  );
}

function readManifestPrefix(chunks: Generator<Uint8Array>): {
  header: Buffer;
  rest: Uint8Array | undefined;
} {
  const header = Buffer.allocUnsafe(128);
  let length = 0;
  for (;;) {
    const chunk = chunks.next();
    if (chunk.done)
      return { header: header.subarray(0, length), rest: undefined };
    const copied = Math.min(header.length - length, chunk.value.byteLength);
    header.set(chunk.value.subarray(0, copied), length);
    length += copied;
    if (length === header.length)
      return { header, rest: chunk.value.subarray(copied) };
  }
}

function* replayPrefix(
  prefix: ReturnType<typeof readManifestPrefix>,
  chunks: Generator<Uint8Array>,
): Generator<Uint8Array> {
  try {
    yield prefix.header;
    if (prefix.rest !== undefined) yield prefix.rest;
    yield* chunks;
  } finally {
    chunks.return(undefined);
  }
}

const requiredManifestFields = [
  'version',
  'purpose',
  'generatedBy',
  'checkers',
  'knip',
  'ownedArtifacts',
  'ownership',
  'targets',
  'dependencyEdges',
];

const recordMembers: ReadonlyMap<string, readonly string[]> = new Map([
  ['knip', ['diagnostics', 'packages']],
  ['ownership', ['configs', 'solutions']],
  ['targets', ['build', 'framework']],
]);

function assertIncumbentField(key: string, value: unknown): void {
  switch (key) {
    case 'version': {
      if (value !== 7) invalid(key);

      break;
    }
    case 'generatedBy': {
      if (value !== 'limina') invalid(key);

      break;
    }
    case 'purpose': {
      if (value !== 'complete' && value !== 'producer-build') invalid(key);

      break;
    }
    case 'checkers': {
      asRecord(value, key);

      break;
    }
    default: {
      const members = recordMembers.get(key);
      if (members === undefined) invalid(key);
      const record = asRecord(value, key);
      if (
        Object.keys(record).length !== members.length ||
        members.some((name) => !Array.isArray(record[name]))
      )
        invalid(key);
    }
  }
}

const declarationFields = [
  'sourceConfig',
  'sourceFile',
  'outputFile',
  'mirrorFile',
  'contentIdentity',
  'receipt',
];

export function readCanonicalManifestOwnedPaths(
  chunks: Generator<Uint8Array>,
): string[] | undefined {
  const owned = new Set<string>();
  const reservation = reserveEvidenceBytes('decode', 512);
  let ownedBytes = 512;
  try {
    const prefix = readManifestPrefix(chunks);
    if (!isCanonicalV7Header(prefix.header.toString('utf8').split('\n', 4)))
      return undefined;
    const visited = readManifestFields(linesOf(replayPrefix(prefix, chunks)), {
      field: assertIncumbentField,
      row(key, value) {
        if (key === 'dependencyEdges') {
          validateEdgeRecord(value);
        } else if (key === 'declarationBindings') {
          const record = asRecord(value, key);
          if (
            Object.keys(record).length !== declarationFields.length ||
            declarationFields.some((name) => typeof record[name] !== 'string')
          )
            invalid(key);
        } else {
          if (typeof value !== 'string') invalid(key);
          if (owned.has(value)) return;
          ownedBytes += 64 + value.length * 2;
          reservation.resize(ownedBytes);
          owned.add(value);
        }
      },
    });
    if (requiredManifestFields.some((key) => !visited.has(key)))
      invalid('document field inventory');
    return [...owned];
  } catch (error) {
    if (
      error instanceof AlternateManifestLayout ||
      error instanceof SyntaxError
    )
      return undefined;
    throw error;
  } finally {
    chunks.return(undefined);
    reservation.release();
  }
}

class ManifestStreamAudit {
  readonly #input: ManifestAuditInput;
  readonly #semanticHash = createHash('sha256');
  readonly #bindings: Iterator<SvelteDeclarationBinding> | undefined;
  readonly #relativePaths = new Map<string, string>();

  constructor(input: ManifestAuditInput) {
    this.#input = input;
    this.#bindings = input.consumerView?.bindings.values();
  }

  #relativePath(filePath: string): string {
    let relative = this.#relativePaths.get(filePath);
    if (relative === undefined) {
      relative = toPosixPath(toRelativePath(this.#input.root, filePath));
      this.#relativePaths.set(filePath, relative);
    }
    return relative;
  }

  #acceptField(key: string, value: unknown): void {
    const { fields } = this.#input;
    if (!Object.hasOwn(fields, key)) invalid(key);
    const expected = fields[key as keyof ManifestFields];
    const semantic = nativeFingerprint(value);
    if (
      expected === undefined ||
      (key === 'version' && value !== 7) ||
      (key === 'generatedBy' && value !== 'limina') ||
      semantic !== nativeFingerprint(expected)
    )
      invalid(key);
    if (key === 'ownership') assertOwnership(value, this.#input);
    this.#semanticHash.update(key);
    this.#semanticHash.update(semantic);
  }

  #acceptEdge(value: unknown, index: number): void {
    const { edges, ownershipPlan } = this.#input;
    const edge = edges[index];
    if (edge === undefined) invalid('dependency edge count');
    const actual = validateEdgeRecord(value);
    const expectedCacheReuse =
      edge.kind === 'declaration-provider' ? edge.cacheReuse : undefined;
    if (
      actual.fromChecker !== edge.fromChecker ||
      actual.toChecker !== edge.toChecker ||
      actual.file !== edge.file ||
      actual.importedSpecifier !== edge.importedSpecifier ||
      actual.kind !== edge.kind ||
      actual.cacheReuse !== expectedCacheReuse ||
      actual.fromConfig !== this.#relativePath(edge.fromConfigPath) ||
      actual.toConfig !== this.#relativePath(edge.toConfigPath) ||
      actual.resolvedFile !== this.#relativePath(edge.resolvedFilePath) ||
      ownershipPlan.typeConfigs.get(edge.fromConfigPath)?.finalOwner !==
        edge.fromChecker ||
      ownershipPlan.typeConfigs.get(edge.toConfigPath)?.finalOwner !==
        edge.toChecker
    )
      invalid('dependency edge endpoint');
    this.#semanticHash.update(
      `${actual.fromChecker}\0${actual.fromConfig}\0${actual.toChecker}\0${actual.toConfig}\0${actual.file}\0${actual.importedSpecifier}\0${actual.resolvedFile}\0${actual.kind}\0${actual.cacheReuse ?? ''}\n`,
    );
  }

  #arrayLength(key: ManifestArray): number {
    const { edges, ownedArtifacts, fields, consumerView } = this.#input;
    if (key === 'dependencyEdges') return edges.length;
    if (key === 'ownedArtifacts') {
      if (fields.ownedArtifacts.length !== ownedArtifacts.length)
        invalid('ownedArtifacts count');
      return ownedArtifacts.length;
    }
    if (consumerView === undefined) invalid('declarationBindings presence');
    return consumerView.bindings.size;
  }

  #acceptRow(key: ManifestArray, value: unknown, index: number): void {
    if (key === 'dependencyEdges') {
      this.#acceptEdge(value, index);
      return;
    }
    let identity: string;
    if (key === 'declarationBindings') {
      const binding = this.#bindings?.next().value as
        | SvelteDeclarationBinding
        | undefined;
      if (binding === undefined) invalid('declarationBindings count');
      assertDeclarationBinding(value, binding, this.#input);
      identity = nativeFingerprint(value);
    } else {
      const expected = this.#input.ownedArtifacts[index];
      if (
        typeof value !== 'string' ||
        expected === undefined ||
        value !== expected
      )
        invalid('ownedArtifacts');
      identity = value;
    }
    this.#semanticHash.update(identity);
    this.#semanticHash.update('\n');
  }

  verify(chunks: Iterable<string | Uint8Array>): string {
    const visited = readManifestFields(linesOf(chunks), {
      beginArray: (key) => {
        this.#arrayLength(key);
        this.#semanticHash.update(key);
      },
      row: (key, value, index) => this.#acceptRow(key, value, index),
      endArray: (key, count) => {
        if (this.#arrayLength(key) !== count) invalid(`${key} count`);
      },
      field: (key, value) => this.#acceptField(key, value),
    });
    if (
      !visited.has('dependencyEdges') ||
      Object.keys(this.#input.fields).some((key) => !visited.has(key)) ||
      (this.#input.consumerView !== undefined &&
        !visited.has('declarationBindings'))
    )
      invalid('document field inventory or dependency edge count');
    return this.#semanticHash.digest('hex');
  }
}

export function assertStreamedManifest(
  input: ManifestAuditInput & { chunks: Iterable<string | Uint8Array> },
): string {
  return new ManifestStreamAudit(input).verify(input.chunks);
}

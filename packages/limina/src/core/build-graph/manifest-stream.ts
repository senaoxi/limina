import { createHash } from 'node:crypto';
import path from 'pathe';
import type { BoundArtifactByteSource } from '../../domain/artifacts/content';
import {
  availableEvidenceMemoryBytes,
  reserveEvidenceBytes,
} from '../../utils/evidence-budget';
import type { CheckerOwnershipPlan } from './checker-ownership-types';
import { createDependencyEdgeManifest } from './manifest';
import {
  assertStreamedManifest,
  ManifestStreamFormatError,
} from './manifest-stream-binding';
import type {
  SvelteConsumerView,
  SvelteDeclarationBinding,
} from './svelte-consumer-view';
import type {
  GeneratedDependencyEdge,
  GeneratedTsconfigGraphManifest,
} from './types';

export type ManifestFields = Omit<
  GeneratedTsconfigGraphManifest,
  'dependencyEdges' | 'declarationBindings'
>;

export interface ManifestConsumerBindings {
  readonly bindings: ReadonlyMap<string, SvelteDeclarationBinding>;
  readonly receiptIdentity: string;
}

export function projectManifestConsumerBindings(
  view: SvelteConsumerView | undefined,
): ManifestConsumerBindings | undefined {
  return view === undefined
    ? undefined
    : {
        bindings: view.bindings,
        receiptIdentity: view.receipt.identity,
      };
}

export function* declarationBindingRows(
  view: ManifestConsumerBindings,
  root: string,
): Generator<
  NonNullable<GeneratedTsconfigGraphManifest['declarationBindings']>[number]
> {
  for (const binding of view.bindings.values()) {
    yield {
      sourceConfig: path.relative(root, binding.sourceConfig),
      sourceFile: path.relative(root, binding.sourceFile),
      outputFile: path.relative(root, binding.outputFile),
      mirrorFile: path.relative(root, binding.mirrorFile),
      contentIdentity: binding.contentIdentity,
      receipt: view.receiptIdentity,
    };
  }
}

const blockLength = 32 * 1024;

function estimateJsonBytes(value: unknown, indentation: number): number {
  const framing = 64 + indentation * 6;
  if (typeof value === 'string') return framing + value.length * 18;
  if (value === null || typeof value !== 'object') return framing;
  let bytes = framing;
  if (Array.isArray(value)) {
    for (const element of value)
      bytes += estimateJsonBytes(element, indentation + 2);
  } else {
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      bytes +=
        key.length * 18 + estimateJsonBytes(record[key], indentation + 2);
    }
  }
  return bytes;
}

interface EncodeBudget {
  ensure(bytes: number): void;
  reset(): void;
  release(): void;
}

function createEncodeBudget(): EncodeBudget {
  const quarterAvailable = Math.floor(availableEvidenceMemoryBytes() / 4);
  const base = Math.min(blockLength, Math.max(0, quarterAvailable));
  const reservation = reserveEvidenceBytes('encode', base);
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

function formatIndented(
  value: unknown,
  indentation: 2 | 4,
  budget: EncodeBudget,
): string {
  const estimated = estimateJsonBytes(value, indentation);
  budget.ensure(estimated);
  const text = JSON.stringify(value, null, 2);
  let result = text;
  if (typeof value !== 'string') {
    result =
      indentation === 4
        ? text.replaceAll('\n', '\n    ')
        : text.replaceAll('\n', '\n  ');
  }
  budget.reset();
  return result;
}

function* arrayParts(
  values: Iterable<unknown>,
  budget: EncodeBudget,
): Generator<string> {
  yield '[';
  let hasRows = false;
  for (const value of values) {
    yield hasRows ? ',\n    ' : '\n    ';
    yield formatIndented(value, 4, budget);
    hasRows = true;
  }
  yield hasRows ? '\n  ]' : ']';
}

interface ManifestStreamInput {
  fields: ManifestFields;
  edges: readonly GeneratedDependencyEdge[];
  root: string;
  ownershipPlan: CheckerOwnershipPlan;
  consumerView?: ManifestConsumerBindings;
  ownedArtifacts: readonly string[];
  view?: GeneratedTsconfigGraphManifest;
}

type EdgeRows = Iterable<
  GeneratedTsconfigGraphManifest['dependencyEdges'][number]
>;
type BindingRows = Iterable<
  NonNullable<GeneratedTsconfigGraphManifest['declarationBindings']>[number]
>;

function* manifestParts(
  fields: ManifestFields,
  edges: EdgeRows,
  bindings?: BindingRows,
): Generator<string> {
  const budget = createEncodeBudget();
  try {
    yield '{\n';
    for (const [key, value] of Object.entries(fields)) {
      yield `  ${JSON.stringify(key)}: `;
      if (key === 'ownedArtifacts')
        yield* arrayParts(fields.ownedArtifacts, budget);
      else yield formatIndented(value, 2, budget);
      yield ',\n';
    }
    yield '  "dependencyEdges": ';
    yield* arrayParts(edges, budget);
    if (bindings !== undefined) {
      yield ',\n  "declarationBindings": ';
      yield* arrayParts(bindings, budget);
    }
    yield '\n}\n';
  } finally {
    budget.release();
  }
}

function* buffered(parts: Iterable<string>): Generator<string> {
  const reservation = reserveEvidenceBytes('encode', blockLength * 4);
  try {
    let buffer = '';
    for (const part of parts) {
      if (buffer.length + part.length > blockLength) {
        if (buffer !== '') yield buffer;
        buffer = '';
      }
      if (part.length >= blockLength) yield part;
      else buffer += part;
    }
    if (buffer !== '') yield buffer;
  } finally {
    reservation.release();
  }
}

type ManifestProjectionCheck = (
  manifest: GeneratedTsconfigGraphManifest,
  edges: readonly GeneratedDependencyEdge[],
  root: string,
) => void;

const projectionChecks = new WeakMap<
  BoundArtifactByteSource,
  ManifestProjectionCheck
>();

export function streamedManifestProjectionCheck(
  source: BoundArtifactByteSource | undefined,
): ManifestProjectionCheck | undefined {
  return source === undefined ? undefined : projectionChecks.get(source);
}

function registerProjectionCheck(
  source: BoundArtifactByteSource,
  options: ManifestStreamInput,
  view: GeneratedTsconfigGraphManifest,
  receipt: string,
): void {
  const edgeGetter = Object.getOwnPropertyDescriptor(
    view,
    'dependencyEdges',
  )?.get;
  const bindingGetter = Object.getOwnPropertyDescriptor(
    view,
    'declarationBindings',
  )?.get;
  const fieldNames = Object.keys(options.fields) as (keyof ManifestFields)[];
  projectionChecks.set(source, (manifest, edges, root) => {
    if (root !== options.root)
      throw new Error('Manifest belongs to a different source root.');
    const hasOriginalEdges =
      edgeGetter !== undefined &&
      manifest === view &&
      Object.getOwnPropertyDescriptor(manifest, 'dependencyEdges')?.get ===
        edgeGetter;
    const actualEdges = hasOriginalEdges
      ? options.edges
          .values()
          .map((edge) => createDependencyEdgeManifest(edge, root))
      : manifest.dependencyEdges;
    const hasOriginalBindings =
      bindingGetter !== undefined &&
      manifest === view &&
      Object.getOwnPropertyDescriptor(manifest, 'declarationBindings')?.get ===
        bindingGetter;
    const actualBindings =
      hasOriginalBindings && options.consumerView !== undefined
        ? declarationBindingRows(options.consumerView, root)
        : manifest.declarationBindings;
    const fields = Object.fromEntries(
      fieldNames.map((name) => {
        const value = manifest[name];
        if (value === undefined)
          throw new Error(
            `Manifest ${name} differs from current source and execution projections.`,
          );
        return [name, value];
      }),
    ) as unknown as ManifestFields;

    try {
      const current = assertStreamedManifest({
        ...options,
        edges,
        chunks: buffered(manifestParts(fields, actualEdges, actualBindings)),
      });
      if (current !== receipt)
        throw new Error(
          'Manifest differs from current source and execution projections.',
        );
    } catch (error) {
      if (
        error instanceof ManifestStreamFormatError &&
        error.field !== undefined &&
        (error.field.startsWith('dependency edge') ||
          error.field.startsWith('dependencyEdges') ||
          error.field === 'declaration cache binding' ||
          error.field === 'framework dependency binding')
      )
        throw new Error(
          'Manifest dependencyEdges differ from current source and execution projections.',
          { cause: error },
        );
      throw error;
    }
  });
}

export function prepareManifestByteSource(options: ManifestStreamInput): {
  source: BoundArtifactByteSource;
  digest: string;
} {
  const { fields, edges, root, consumerView } = options;
  const chunks = () =>
    buffered(
      manifestParts(
        fields,
        edges.values().map((edge) => createDependencyEdgeManifest(edge, root)),
        consumerView === undefined
          ? undefined
          : declarationBindingRows(consumerView, root),
      ),
    );
  const hash = createHash('sha256');
  const hashingChunks = function* () {
    for (const chunk of chunks()) {
      hash.update(chunk);
      yield chunk;
    }
  };
  const receipt = assertStreamedManifest({
    ...options,
    chunks: hashingChunks(),
  });
  const digest = hash.digest('hex');
  const source: BoundArtifactByteSource = {
    chunks,
    verify(actual) {
      const physical = createHash('sha256');
      const hashingActual = function* () {
        for (const chunk of actual) {
          physical.update(chunk);
          yield chunk;
        }
      };
      const reread = assertStreamedManifest({
        ...options,
        chunks: hashingActual(),
      });
      if (reread !== receipt || physical.digest('hex') !== digest)
        throw new Error(
          'Generated manifest differs from its staged stream binding.',
        );
    },
  };
  if (options.view !== undefined)
    registerProjectionCheck(source, options, options.view, receipt);
  return { source, digest };
}

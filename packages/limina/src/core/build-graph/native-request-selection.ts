import {
  type NativeEvidenceContext,
  qualifyNativeEvidence,
} from '../../domain/analysis/native-context';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';

type Read = NativeEvidenceSnapshot['resolutions'][number];
type Request = NativeEvidenceSnapshot['requests'][number];

function isUnresolvedInput(request: Request, read: Read): boolean {
  // A package may have removed its last declaration since the previous build.
  return (
    read.state === 'unresolved' &&
    request.channel !== 'library' &&
    read.pathSelection?.state !== 'disabled'
  );
}

function declarationInput(request: Request, read: Read): string | undefined {
  if (read.compilerLoad !== 'loaded' && read.compilerLoad !== 'attempted')
    return undefined;
  // The compiler's bundled libraries are qualified by its toolchain. Library
  // replacement packages, module imports and type directives are user inputs.
  if (request.channel === 'library' && read.externalLibrary !== true)
    return undefined;
  const file = read.target?.lexicalPath;
  return file !== undefined && isDeclarationFile(file)
    ? compilerFileKey(file)
    : undefined;
}

export function incrementalInputs(
  snapshot: NativeEvidenceSnapshot,
  contextId: string,
): {
  readonly requiresFullCheck: boolean;
  readonly declarations: readonly string[];
} {
  const inputs = { requiresFullCheck: false, declarations: new Set<string>() };
  const requests = new Map(
    snapshot.requests
      .filter((request) => request.consumerContextId === contextId)
      .map((request) => [request.id, request]),
  );
  inputs.requiresFullCheck ||= snapshot.obligations.some(
    (obligation) =>
      obligation.consumerContextId === contextId &&
      obligation.existence.state === 'absent' &&
      obligation.existence.proof.ruleOrObservation ===
        'compiler-external-library-input-is-not-emitted-by-consumer',
  );
  for (const read of snapshot.resolutions) {
    const request = requests.get(read.requestId);
    if (!request) continue;
    if (isUnresolvedInput(request, read)) inputs.requiresFullCheck = true;
    const file = declarationInput(request, read);
    if (file !== undefined) inputs.declarations.add(file);
  }
  return Object.freeze({
    requiresFullCheck: inputs.requiresFullCheck,
    declarations: Object.freeze([...inputs.declarations]),
  });
}

export function declarationInputs(
  snapshot: NativeEvidenceSnapshot,
  seeds: ReadonlySet<string>,
):
  | {
      readonly contextId: string;
      readonly loaded: readonly string[];
      readonly requests: readonly ReplayRequest[];
    }
  | undefined {
  const [context] = snapshot.contexts;
  if (
    context === undefined ||
    snapshot.contexts.length !== 1 ||
    snapshot.run !== 'completed' ||
    snapshot.failures.length > 0
  )
    return undefined;
  const local = snapshot.requests.filter(
    (row) => row.consumerContextId === context.id,
  );
  const ids = new Set(local.map((row) => row.id));
  const resolutions = new Map(
    snapshot.resolutions
      .filter((row) => ids.has(row.requestId))
      .map((row) => [row.requestId, row]),
  );
  const loaded = new Set<string>();
  for (const row of snapshot.completeness)
    if (
      row.contextId === context.id &&
      row.state === 'observed' &&
      !ids.has(row.entryId)
    )
      loaded.add(row.entryId);
  for (const row of resolutions.values())
    if (row.compilerLoad === 'loaded' && row.target !== null)
      loaded.add(row.target.lexicalPath);
  const requests = local
    .filter(
      (row) =>
        seeds.has(row.id) ||
        (row.sourceFile !== null &&
          isDeclarationFile(row.sourceFile.lexicalPath)),
    )
    .map((row) => {
      const resolution = resolutions.get(row.id);
      return Object.freeze({
        id: row.id,
        channel: row.channel,
        specifier: row.specifier,
        position: row.entry.kind === 'source' ? row.entry.position : undefined,
        file: row.sourceFile?.lexicalPath,
        target: resolution?.target?.lexicalPath,
        isInput:
          resolution?.compilerLoad === 'loaded' ||
          resolution?.compilerLoad === 'attempted',
      });
    });
  return Object.freeze({
    contextId: context.id,
    loaded: Object.freeze([...loaded]),
    requests: Object.freeze(requests),
  });
}

export interface ReplayRequest {
  readonly id: string;
  readonly channel: Request['channel'];
  readonly specifier: string;
  readonly position: number | undefined;
  readonly file: string | undefined;
  readonly target: string | undefined;
  readonly isInput: boolean;
}

export interface UnresolvedRequest {
  readonly config: string;
  readonly file: string | undefined;
  readonly channel: Request['channel'];
  readonly specifier: string;
  readonly resolutionMode: Request['resolutionMode'];
  readonly paths: readonly string[];
}

export function unresolvedRequests(
  snapshot: Pick<NativeEvidenceSnapshot, 'requests' | 'resolutions'>,
  contexts: ReadonlyMap<string, NativeEvidenceContext>,
): readonly UnresolvedRequest[] {
  const rows: UnresolvedRequest[] = [];
  if (snapshot.resolutions.every((row) => row.state !== 'unresolved'))
    return Object.freeze(rows);
  const requests = new Map<string, Request>();
  for (const request of snapshot.requests)
    if (!requests.has(request.id)) requests.set(request.id, request);
  const first = new Map<string, Read>();
  for (const resolution of snapshot.resolutions) {
    if (!first.has(resolution.requestId))
      first.set(resolution.requestId, resolution);
    if (resolution.state !== 'unresolved') continue;
    const request = requests.get(resolution.requestId);
    if (request === undefined) continue;
    const context = contexts.get(request.consumerContextId);
    if (
      context === undefined ||
      !qualifyNativeEvidence(request.origin, context, 'locked-fact').eligible
    )
      continue;
    const selection = first.get(resolution.requestId)!.pathSelection;
    const paths =
      selection?.state === 'missing'
        ? selection.candidates
            .filter((item) => !item.present)
            .map((item) => item.physicalPath)
        : [];
    rows.push(
      Object.freeze({
        config: context.inputs.config,
        file: request.sourceFile?.lexicalPath,
        channel: request.channel,
        specifier: request.specifier,
        resolutionMode: request.resolutionMode,
        paths: Object.freeze(paths),
      }),
    );
  }
  return Object.freeze(rows);
}

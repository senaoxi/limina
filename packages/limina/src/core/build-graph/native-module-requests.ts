import path from 'node:path';
import ts from 'typescript';
import type {
  NativeEvidenceSnapshot,
  NativeRequest,
} from '../../domain/analysis/native-evidence';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import { jsonMembershipInputs } from './json-input-membership';

export interface ModuleProjectionInput {
  file: string;
  channel: NativeRequest['channel'];
  specifier: string;
  resolutionMode: string | null;
  target: string | null;
  external: boolean | null;
  compilerVersion: string;
  compilerImplementation: string;
  toolchain: string;
  requiresJsonMembership: boolean;
}

export function isModuleProjectionChannel(
  channel: NativeRequest['channel'],
): channel is 'module' | 'path-directive' {
  return channel === 'module' || channel === 'path-directive';
}

export function moduleRequests(
  snapshot: NativeEvidenceSnapshot,
  id: string,
  inactive: ReadonlySet<string>,
): readonly ModuleProjectionInput[] {
  const context = snapshot.contexts.find((item) => item.id === id);
  if (context === undefined)
    throw new Error('Unknown module projection context.');
  const entries: ModuleProjectionInput[] = [];
  const jsonInputs = jsonMembershipInputs(snapshot, context.id);
  const resolutionByRequestId = new Map(
    snapshot.resolutions.map((item) => [item.requestId, item]),
  );
  for (const request of snapshot.requests) {
    if (
      inactive.has(request.id) ||
      request.consumerContextId !== context.id ||
      !isModuleProjectionChannel(request.channel) ||
      request.sourceFile === null
    )
      continue;
    const resolution = resolutionByRequestId.get(request.id);
    if (
      resolution?.state !== 'unresolved' &&
      (resolution?.state !== 'resolved' || resolution.target === null)
    )
      continue;
    const requiresJsonMembership = jsonInputs.has(request.id);
    if (!requiresJsonMembership && request.channel === 'path-directive')
      continue;
    entries.push(
      Object.freeze({
        file: request.sourceFile.lexicalPath,
        channel: request.channel,
        specifier: request.specifier,
        resolutionMode: request.resolutionMode,
        target: resolution.target?.lexicalPath ?? null,
        external: resolution.externalLibrary,
        compilerVersion: context.inputs.typescriptVersion,
        compilerImplementation: context.inputs.typescriptImplementation,
        toolchain: context.inputs.toolchain,
        requiresJsonMembership,
      }),
    );
  }

  return Object.freeze(entries);
}

export function plainModules(
  proof: NativeEvidenceSnapshot,
  roots: ReadonlySet<string>,
  options: ts.CompilerOptions,
  inactive: ReadonlySet<string>,
):
  | {
      readonly sourceContextId: string;
      readonly requests: readonly ModuleProjectionInput[];
    }
  | undefined {
  if (
    proof.contexts.length !== 1 ||
    !isPlainRequestClosure(proof, roots, options)
  )
    return undefined;
  const sourceContextId = proof.contexts[0]!.id;
  const requests = moduleRequests(proof, sourceContextId, inactive);
  const moduleCount = proof.requests.filter(
    (request) => request.channel === 'module',
  ).length;
  return requests.length === moduleCount
    ? Object.freeze({ sourceContextId, requests })
    : undefined;
}

function isPlainRequestClosure(
  proof: NativeEvidenceSnapshot,
  roots: ReadonlySet<string>,
  options: ts.CompilerOptions,
): boolean {
  if (
    proof.obligations.some(
      (item) => summarizeCompilationObligation(item) !== 'not-required',
    )
  )
    return false;
  const libraryDirectory = path.dirname(ts.getDefaultLibFilePath(options));
  const resolutions = new Map(
    proof.resolutions.map((item) => [item.requestId, item]),
  );
  return proof.requests.every((request) => {
    const result = resolutions.get(request.id);
    if (
      result?.state !== 'resolved' ||
      result.target?.physical.state !== 'verified' ||
      result.externalLibrary === true ||
      result.packageId !== undefined ||
      result.rawRedirectEvidenceIds.length > 0
    )
      return false;
    const target = result.target.lexicalPath;
    const from = request.sourceFile?.lexicalPath;
    return request.channel === 'library'
      ? (from === undefined || path.dirname(from) === libraryDirectory) &&
          path.dirname(target) === libraryDirectory &&
          /^lib\.[^/]+\.d\.ts$/u.test(path.basename(target))
      : request.channel === 'module' &&
          request.entry.kind === 'source' &&
          from !== undefined &&
          roots.has(from) &&
          roots.has(target) &&
          /^\.\.?\/.*\.js$/u.test(request.specifier) &&
          result.externalLibrary === false;
  });
}

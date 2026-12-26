import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type { NativeIdentityObservations } from './native-identity-observations';
import {
  nativeRequest,
  nativeRequestId,
  type NativeRequestInput,
  type NativeRequestResult,
  nativeResolution,
} from './native-program-request-data';

export interface NativeModuleObservation {
  readonly requestId: string;
  readonly source: ts.SourceFile;
  readonly literal: ts.StringLiteralLike;
  readonly mode: ts.ResolutionMode;
  readonly raw: ts.ResolvedModuleWithFailedLookupLocations | undefined;
  readonly role: 'import' | 'augmentation';
}

export class NativeProgramRequests {
  readonly #entries = new Map<string, NativeRequestResult>();
  readonly optionsBySource: WeakMap<ts.SourceFile, ts.CompilerOptions> =
    new WeakMap();
  readonly context: NativeEvidenceContext;
  readonly identities: NativeIdentityObservations;

  constructor(
    context: NativeEvidenceContext,
    identities: NativeIdentityObservations,
  ) {
    this.context = context;
    this.identities = identities;
  }

  get entries(): readonly NativeRequestResult[] {
    return this.#entries.values().toArray();
  }

  get(requestId: string): NativeRequestResult | undefined {
    return this.#entries.get(requestId);
  }

  hasPath(file: string, position: number): boolean {
    return this.#entries
      .values()
      .some(
        ({ request }) =>
          request.channel === 'path-directive' &&
          request.entry.kind === 'source' &&
          request.sourceFile?.lexicalPath === file &&
          request.entry.position === position,
      );
  }

  record(input: NativeRequestInput): string {
    const id = nativeRequestId(this.context, input);
    const previous = this.#entries.get(id);
    const redirects =
      input.redirects ?? previous?.resolution.rawRedirectEvidenceIds;
    const packageId = input.packageId ?? previous?.resolution.packageId;
    this.#entries.set(id, {
      request: nativeRequest(id, this.context, input, this.identities),
      resolution: nativeResolution(
        id,
        { ...input, packageId, redirects },
        this.identities,
      ),
    });
    return id;
  }

  moduleCallback(input: {
    source: ts.SourceFile;
    literal: ts.StringLiteralLike;
    mode: ts.ResolutionMode;
    raw: ts.ResolvedModuleWithFailedLookupLocations;
    redirect: ts.ResolvedProjectReference | undefined;
  }): void {
    this.record({
      source: input.source,
      position: input.literal.pos,
      channel: moduleChannel(input.literal),
      name: input.literal.text,
      mode: input.mode,
      ...moduleTarget(input.raw.resolvedModule),
      redirects: redirectIds(input.redirect),
    });
  }

  typeCallback(input: {
    reference: ts.FileReference | string;
    source: ts.SourceFile | undefined;
    mode: ts.ResolutionMode;
    raw: ts.ResolvedTypeReferenceDirectiveWithFailedLookupLocations | undefined;
    redirect: ts.ResolvedProjectReference | undefined;
    configField?: string;
  }): void {
    this.record({
      source: input.source,
      ...typeReferenceEntry(input.reference),
      channel: 'type-directive',
      mode: input.mode,
      ...typeTarget(input.raw),
      redirects: redirectIds(input.redirect),
      configField: input.configField,
    });
  }
}

export function moduleChannel(
  literal: ts.StringLiteralLike,
): 'implicit' | 'module' {
  return literal.pos < 0 ? 'implicit' : 'module';
}

function copyPackageId(
  packageId: ts.PackageId | undefined,
): NativeRequestInput['packageId'] {
  if (packageId === undefined) return undefined;
  const peerDependencies =
    'peerDependencies' in packageId &&
    typeof packageId.peerDependencies === 'string'
      ? packageId.peerDependencies
      : undefined;
  return {
    name: packageId.name,
    subModuleName: packageId.subModuleName,
    version: packageId.version,
    ...(peerDependencies !== undefined && {
      peerDependencies,
    }),
  };
}

function moduleTarget(
  target:
    | {
        resolvedFileName?: string;
        isExternalLibraryImport?: boolean;
        packageId?: ts.PackageId;
      }
    | undefined,
) {
  return {
    target: target?.resolvedFileName,
    external: target?.isExternalLibraryImport,
    packageId: copyPackageId(target?.packageId),
  };
}

function typeTarget(
  raw: ts.ResolvedTypeReferenceDirectiveWithFailedLookupLocations | undefined,
) {
  return raw === undefined
    ? { unavailable: true }
    : moduleTarget(raw.resolvedTypeReferenceDirective);
}

function typeReferenceEntry(reference: ts.FileReference | string) {
  return typeof reference === 'string'
    ? { position: -1, name: reference }
    : { position: reference.pos, name: reference.fileName };
}

function redirectIds(
  reference: ts.ResolvedProjectReference | undefined,
): string[] | undefined {
  return reference === undefined
    ? undefined
    : [normalizeAbsolutePath(reference.sourceFile.fileName)];
}

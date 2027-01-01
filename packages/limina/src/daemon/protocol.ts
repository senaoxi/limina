import type { RegionsConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import type { Socket } from 'node:net';
import { deserialize, serialize } from 'node:v8';
import type { DaemonGovernanceProfile } from '../application/analysis/daemon-governance-profile';
import type { IncrementalStream } from '../application/analysis/incremental-trace';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { PackageOwnerIdentity } from '../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type { SourceImportInput } from '../governance/source-imports';
import type {
  GovernanceDataKind,
  GovernanceSubtaskId,
} from '../governance/subscriptions';
import type { OwnerSourceModuleSet } from '../source-check/knip/unused/types';
import type {
  DaemonProfileMetricEntry,
  DaemonProfileTelemetry,
  GovernanceFactsResponse,
  PrepareConsumerRequest,
  PrepareConsumerResponse,
  PrepareResponse,
  ValidateInputsRequest,
  ValidateInputsResponse,
  VerifyExecutionRequest,
  VerifyExecutionResponse,
} from './compute-snapshot';
import type { callerIdentity, ClientRuntimeHello } from './endpoint';
import type { FactBinding, FactManifest, FactRequest } from './fact-manifest';
import type { PublicationRead } from './publication-blocks';
import { projectSnapshot, restoreSnapshot } from './snapshot-wire';

export const maxFrameBytes: number = 128 * 1024 * 1024;

export interface PrepareRequest {
  readonly outputBuildTarget?: string;
  readonly canPublish: boolean;
  readonly config: Uint8Array;
  readonly force: boolean;
  readonly needGraphExport?: { readonly view: 'all' | 'source' | 'artifact' };
  readonly profile: boolean;
  readonly purpose: 'auto' | 'complete' | 'producer-build';
  readonly subscriptionCapabilities: readonly GovernanceCapabilityId[];
}

export type { GovernanceDataKind } from '../governance/subscriptions';

export interface GovernanceTaskSummary {
  readonly checks: number;
  readonly counts?: Readonly<Record<string, number>>;
  readonly projects?: number;
  readonly warnings?: readonly string[];
}

export interface DerivedReferenceGraphEdge {
  readonly from: string;
  readonly kind: 'declaration-provider' | 'framework-declaration' | 'implicit';
  readonly requiresPackageDeclaration?: boolean;
  readonly to: string;
}

export interface DerivedReferenceGraphPackage {
  readonly isPrivate: boolean;
  readonly declaredDependencies: readonly string[];
  readonly manifestPath: string;
  readonly name?: string;
}

export interface DerivedReferenceGraphRouteDiagnostic {
  readonly checkerName: string;
  readonly detailLines: readonly string[];
  readonly filePath?: string;
  readonly reason: string;
  readonly title: string;
}

export interface DerivedReferenceGraphData {
  readonly declarationProjects?: Readonly<Record<string, string>>;
  readonly dataVersion: string;
  readonly edges: readonly DerivedReferenceGraphEdge[];
  readonly nodeCheckers: Readonly<Record<string, string>>;
  readonly nodePackages?: Readonly<Record<string, string>>;
  readonly nodes: readonly string[];
  readonly packages?: Readonly<Record<string, DerivedReferenceGraphPackage>>;
  readonly requiresProjectCheck: boolean;
  readonly rootDir: string;
  readonly routeDiagnostics?: readonly DerivedReferenceGraphRouteDiagnostic[];
  readonly solutionNodes?: readonly string[];
}

export interface MaterializeArtifactsRequest {
  readonly snapshotId: string;
}

export type MaterializeArtifactsResponse =
  | {
      readonly changed: boolean;
      readonly desiredRevision: string;
      readonly kind: 'materialized';
    }
  | {
      readonly kind: 'needs-replan';
    };

export interface RegionFileOwnersData {
  readonly dataVersion: string;
  readonly ownersByFile: Readonly<Record<string, readonly string[]>>;
  readonly rootDir: string;
}

export interface SourceProjectManifestEntry {
  // target is always the source node. configPath can be a generated project.
  readonly target: string;
  readonly checkerNames: readonly string[];
  readonly configPath: string;
  readonly resolverConfigPath: string;
  readonly policyDigest: string;
}

export interface SourceProjectsManifestData {
  readonly graphVersion: number;
  readonly configPaths: readonly string[];
  readonly projects: readonly SourceProjectManifestEntry[];
}

export interface SourceRoutesData {
  readonly diagnostics: readonly DerivedReferenceGraphRouteDiagnostic[];
  readonly projectCount: number;
}

export interface SourceImportPolicyData {
  readonly packageOwners: readonly PackageOwner[];
  readonly pathAliases: ReadonlyMap<string, string>;
  readonly solutionConfigPaths: readonly string[];
  readonly sourceConfigPaths: readonly string[];
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspacePackages: readonly WorkspacePackage[];
}

export interface SourceFactsPage {
  readonly rows: readonly {
    readonly target: string;
    readonly factsDigest: string;
    readonly imports: readonly SourceImportInput[];
  }[];
}

export interface PendingKnipWorkspacePackage {
  readonly clearKnipCache: boolean;
  readonly ownerIdentity: PackageOwnerIdentity;
  readonly packageDirectory: string;
}

export interface SourceKnipPackagesData {
  readonly generatedKnipDiagnostics: GeneratedTsconfigGraphResult['generatedKnipDiagnostics'];
  readonly hasCacheDependencies: boolean;
  readonly pendingPackages: readonly PendingKnipWorkspacePackage[];
  readonly reusedChecks: number;
  readonly reusedPackages: number;
  readonly rootHasSourceModules: boolean;
  readonly totalTargets: number;
  readonly unselectedPackageDirectories: ReadonlySet<string>;
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspaceDependencyDeclarations: readonly WorkspaceDependencyDeclaration[];
  readonly workspacePackages: readonly WorkspacePackage[];
}

export interface SourceKnipPackageFilesData {
  readonly generatedFiles: ReadonlyMap<string, string>;
  readonly generatedKnipConfig?: GeneratedTsconfigGraphResult['generatedKnipConfigs'][number];
  readonly ownerModuleSet?: OwnerSourceModuleSet;
  readonly packageDirectory: string;
}

export interface SourceKnipPackageFilesBatchData {
  readonly packages: readonly SourceKnipPackageFilesData[];
}

export interface ReportKnipPackagesRequest extends GovernanceRead {
  readonly cacheRefreshed: readonly string[];
  readonly completed: readonly {
    readonly checks: number;
    readonly packageDirectory: string;
  }[];
  readonly graphVersion: number;
}

export interface BindWorkspaceRequest {
  readonly restartClosure?: string;
  readonly deferPreparationFailure?: boolean;
  readonly analysis?: Pick<
    PrepareRequest,
    'force' | 'profile' | 'subscriptionCapabilities'
  >;
  readonly config: Uint8Array;
  readonly configHash: string;
  readonly regions?: RegionsConfig;
  readonly rootDir: string;
}

export interface MessageServerTiming {
  readonly decodeUs: number;
  readonly workUs: number;
}

export interface DaemonBindAnalysisSummary {
  readonly changedFiles?: number;
  readonly durationMs: number;
  readonly mode: 'cold' | 'incremental' | 'prewarm' | 'warm';
  readonly rebuiltProjects?: number;
  readonly reusedProjects?: number;
  readonly totalProjects?: number;
}

export interface BindWorkspaceResponse {
  readonly analysis?: DaemonBindAnalysisSummary;
  readonly telemetry?: DaemonProfileTelemetry;
  readonly configHash: string;
  readonly reset: boolean;
}

export interface GovernanceRead {
  readonly checkId: string;
  readonly snapshotId?: string;
  readonly profile?: boolean;
}

// Reads never issue a verdict or authorize a receipt.
export type ReadGovernanceDataRequest = GovernanceRead &
  (
    | { readonly kind: 'source-projects-manifest'; readonly cache: boolean }
    | { readonly kind: 'region-file-owners' }
    | {
        readonly kind: 'source-knip-packages';
        readonly cache: boolean;
        readonly graphVersion: number;
      }
    | {
        readonly kind: 'source-knip-package-files';
        readonly graphVersion: number;
        readonly packageDirectory: string;
      }
    | {
        readonly kind: 'source-knip-package-files-batch';
        readonly graphVersion: number;
        readonly packageDirectories: readonly string[];
      }
    | { readonly kind: 'source-import-policy'; readonly graphVersion: number }
    | {
        readonly kind: 'source-project-facts';
        readonly graphVersion: number;
        readonly targets: readonly string[];
        readonly includeImports: boolean;
      }
  );

export interface ReadGovernanceDataResponse {
  readonly payload:
    | SourceProjectsManifestData
    | SourceImportPolicyData
    | SourceKnipPackagesData
    | SourceKnipPackageFilesData
    | SourceKnipPackageFilesBatchData
    | SourceFactsPage
    | RegionFileOwnersData;
  readonly telemetry?: DaemonProfileTelemetry;
}

export interface GovernanceVersion {
  readonly kind: GovernanceDataKind;
  readonly target?: string;
  readonly commitId: number;
}

interface GovernanceRequestIdentity {
  readonly requestId: string;
  readonly taskId: 'graph:check' | 'source:check' | 'proof:check';
  readonly subtaskId: GovernanceSubtaskId;
  readonly target?: string;
}

export interface RequestGovernanceTask
  extends GovernanceRead,
    GovernanceRequestIdentity {
  readonly policyDigest?: string;
  readonly cache: boolean;
  readonly clientHasVersion?: string;
  readonly dependencies: readonly GovernanceDataKind[];
  readonly graphVersion?: number;
}

export type RequestGovernanceTaskResponse = {
  readonly dataVersion: string;
  readonly versions: readonly GovernanceVersion[];
  readonly telemetry?: DaemonProfileTelemetry;
} & (
  | {
      readonly kind: 'skip';
      readonly summary: GovernanceTaskSummary;
    }
  | {
      readonly kind: 'execute';
      readonly payload?: unknown;
      readonly reuseClientData?: boolean;
    }
);

export interface ReportGovernanceTask extends GovernanceRequestIdentity {
  readonly versions: readonly GovernanceVersion[];
  readonly status: 'error' | 'ok';
  readonly summary?: GovernanceTaskSummary;
}

export type Control = 'status' | 'stop' | 'restart' | 'compute';

type BaseMessage =
  | ResponseTiming
  | {
      kind: 'hello';
      operation: Control;
      protocol: number;
      runtime?: ClientRuntimeHello;
      caller?: ReturnType<typeof callerIdentity>;
      canShareCwd?: boolean;
      governanceProfile?: boolean;
      root: string;
    }
  | {
      kind:
        | 'ready'
        | 'incompatible'
        | 'stopped'
        | 'busy'
        | 'caller-environment';
    }
  | { kind: 'restart-binding'; request: BindWorkspaceRequest }
  | { kind: 'reload-required' }
  | { kind: 'acquire'; id: string; incremental?: string }
  | { kind: 'foreground-required'; id: string }
  | { kind: 'admitted'; id: string }
  | { kind: 'workspace-changed'; files: readonly string[] }
  | { kind: 'begin-finish'; id: string }
  | { kind: 'finish-approved'; id: string }
  | {
      kind: 'end-command';
      id: string;
      published: boolean;
      exportPaths?: readonly string[];
    }
  | {
      kind: 'command-ended';
      id: string;
      incremental?: IncrementalStream;
      daemonProfile?: DaemonGovernanceProfile;
    }
  | { kind: 'bind-workspace'; id: string; request: BindWorkspaceRequest }
  | { kind: 'workspace-bound'; id: string; response: BindWorkspaceResponse }
  | { kind: 'validate-workspace'; id: string }
  | { kind: 'workspace-validated'; id: string }
  | {
      kind: 'read-governance-data';
      id: string;
      request: ReadGovernanceDataRequest;
    }
  | {
      kind: 'governance-data';
      id: string;
      response: ReadGovernanceDataResponse;
    }
  | {
      kind: 'request-governance-task';
      id: string;
      request: RequestGovernanceTask;
    }
  | {
      kind: 'governance-task-skip' | 'governance-task-execute';
      id: string;
      response: RequestGovernanceTaskResponse;
    }
  | {
      kind: 'report-governance-task';
      id: string;
      request: ReportGovernanceTask;
    }
  | { kind: 'governance-task-reported'; id: string; accepted: boolean }
  | {
      kind: 'report-knip-packages';
      id: string;
      request: ReportKnipPackagesRequest;
    }
  | { kind: 'knip-packages-reported'; id: string; accepted: boolean }
  | { kind: 'prepare'; id: string; request: PrepareRequest }
  | { kind: 'prepared'; id: string; response: PrepareResponse }
  | { kind: 'prepare-consumer'; id: string; request: PrepareConsumerRequest }
  | { kind: 'consumer-prepared'; id: string; response: PrepareConsumerResponse }
  | {
      kind: 'materialize-artifacts';
      id: string;
      request: MaterializeArtifactsRequest;
    }
  | {
      kind: 'artifacts-materialized';
      id: string;
      response: MaterializeArtifactsResponse;
    }
  | { kind: 'open-facts'; id: string; request: FactRequest }
  | { kind: 'fact-manifest'; id: string; manifest: FactManifest }
  | {
      kind: 'read-fact-page';
      id: string;
      request: FactBinding & { offset: number };
    }
  | { kind: 'fact-page'; id: string; response: GovernanceFactsResponse }
  | { kind: 'validate-facts'; id: string; request: FactBinding }
  | { kind: 'facts-validated'; id: string }
  | {
      kind: 'verify-execution';
      id: string;
      request: VerifyExecutionRequest;
    }
  | {
      kind: 'verify-execution-result';
      id: string;
      response: VerifyExecutionResponse;
    }
  | {
      kind: 'validate-inputs';
      id: string;
      request: ValidateInputsRequest;
      peers?: readonly ValidateInputsRequest[];
    }
  | {
      kind: 'validate-inputs-result';
      id: string;
      responses: readonly ValidateInputsResponse[];
    }
  | { kind: 'read-publication'; id: string; request: PublicationRead }
  | { kind: 'publication-chunk'; id: string; bytes: readonly Uint8Array[] }
  | {
      kind: 'commit-publication';
      id: string;
      snapshotId: string;
      publishedIndexBytes: Uint8Array;
    }
  | { kind: 'committed'; id: string; retained: boolean }
  | { kind: 'release-snapshot'; snapshotId: string }
  | {
      kind: 'failed';
      id?: string;
      message: string;
      driftPath?: string;
      outputTargetFailure?: true;
      structuredIssues?: readonly unknown[];
    }
  | { kind: 'status'; status: Record<string, unknown> };

export type Message = BaseMessage & {
  readonly serverTiming?: MessageServerTiming;
};

export interface ResponseTiming {
  readonly kind: 'response-timing';
  readonly id: string;
  readonly decodeUs: number;
  readonly workUs: number;
  readonly encodeUs: number;
  readonly metrics: readonly DaemonProfileMetricEntry[];
}

interface FrameMeasurement {
  readonly bytes: number;
  readonly durationUs: number;
}

const measurements = new WeakMap<Message, FrameMeasurement>();

export function frameMeasurement(
  message: Message,
): FrameMeasurement | undefined {
  return measurements.get(message);
}

function decodeFrame(frame: Buffer): Message {
  const start = performance.now();
  const message = restoreSnapshot(deserialize(frame));
  measurements.set(message, {
    bytes: frame.length + 4,
    durationUs: Math.round((performance.now() - start) * 1000),
  });
  return message;
}

function encodeFrame(message: Message): Buffer {
  const payload = serialize(projectSnapshot(message));
  if (payload.byteLength > maxFrameBytes)
    throw new Error('Daemon message too large.');
  return payload;
}

export function send(
  socket: Socket,
  message: Message,
  timing?: Omit<ResponseTiming, 'encodeUs'>,
): void {
  const start = performance.now();
  let payload: Buffer;
  if (message.kind === 'command-ended' && message.daemonProfile !== undefined) {
    try {
      payload = encodeFrame(message);
    } catch {
      const closing = { ...message };
      delete closing.daemonProfile;
      payload = encodeFrame(closing);
    }
  } else {
    payload = encodeFrame(message);
  }
  const durationUs = Math.round((performance.now() - start) * 1000);
  measurements.set(message, {
    bytes: payload.length + 4,
    durationUs,
  });
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.byteLength);
  socket.cork();
  try {
    // The response must be encoded exactly once. Send its measurement first
    // so a client can finish profiling as soon as the response arrives.
    if (timing) send(socket, { ...timing, encodeUs: durationUs });
    socket.write(header);
    socket.write(payload);
  } finally {
    socket.uncork();
  }
}

// A split payload is copied directly to its final position. Never concatenate
// the growing prefix on every socket read, or re-copy a complete payload.
export async function* messages(
  socket: AsyncIterable<Uint8Array>,
): AsyncGenerator<Message> {
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let payload: Buffer | undefined;
  let written = 0;
  for await (const chunk of socket) {
    const part = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;
    while (offset < part.length) {
      if (payload === undefined) {
        const size = Math.min(4 - headerBytes, part.length - offset);
        part.copy(header, headerBytes, offset, offset + size);
        offset += size;
        headerBytes += size;
        if (headerBytes < 4) continue;
        const length = header.readUInt32BE();
        headerBytes = 0;
        if (length === 0 || length > maxFrameBytes)
          throw new Error('Invalid daemon frame length.');
        if (part.length - offset >= length) {
          const frame = part.subarray(offset, offset + length);
          offset += length;
          yield decodeFrame(frame);
          continue;
        }
        payload = Buffer.allocUnsafe(length);
      }
      const size = Math.min(payload.length - written, part.length - offset);
      part.copy(payload, written, offset, offset + size);
      offset += size;
      written += size;
      if (written !== payload.length) continue;
      const message = decodeFrame(payload);
      payload = undefined;
      written = 0;
      yield message;
    }
  }
  if (headerBytes || payload !== undefined)
    throw new Error('Truncated daemon frame.');
}

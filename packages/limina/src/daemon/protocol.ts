import type { RegionsConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import type { Socket } from 'node:net';
import { deserialize, serialize } from 'node:v8';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type { SourceImportInput } from '../governance/source-imports';
import type { CoverageSource } from '../proof/coverage';
import type { ProofFinding } from '../proof/findings';
import type { SourceFinding } from '../source-check/findings';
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
import type {
  FactBinding,
  FactManifest,
  FactMetrics,
  FactRequest,
} from './fact-manifest';
import type { PublicationRead } from './publication-blocks';
import { projectSnapshot, restoreSnapshot } from './snapshot-wire';

export const maxFrameBytes: number = 128 * 1024 * 1024;

export interface PrepareRequest {
  readonly canPublish: boolean;
  readonly config: Uint8Array;
  readonly force: boolean;
  readonly needGraphExport?: { readonly view: 'all' | 'source' | 'artifact' };
  readonly profile: boolean;
  readonly purpose: 'auto' | 'complete' | 'producer-build';
  readonly subscriptionCapabilities: readonly GovernanceCapabilityId[];
}

export type GovernanceDataKind =
  | 'derived-reference-graph'
  | 'proof-coverage'
  | 'region-file-owners'
  | 'source-knip-plan'
  | 'source-project-facts'
  | 'source-projects-manifest';

export interface GovernanceTaskSummary {
  readonly checks?: number;
  readonly counts?: Readonly<Record<string, number>>;
  readonly detail?: string;
  readonly phaseChecks?: Readonly<Record<string, number>>;
  readonly projects?: number;
}

export interface DerivedReferenceGraphEdge {
  readonly from: string;
  readonly kind: 'declaration-provider' | 'framework-declaration' | 'implicit';
  readonly requiresPackageDeclaration?: boolean;
  readonly to: string;
}

export interface DerivedReferenceGraphPackage {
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
  readonly dataVersion: string;
  readonly edges: readonly DerivedReferenceGraphEdge[];
  readonly nodeCheckers: Readonly<Record<string, string>>;
  readonly nodePackages?: Readonly<Record<string, string>>;
  readonly nodes: readonly string[];
  readonly packages?: Readonly<Record<string, DerivedReferenceGraphPackage>>;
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

export type ProofCoverageStage =
  | 'checker-targets-failed'
  | 'complete'
  | 'project-configs-failed'
  | 'routes-failed';

export interface ProofCoverageData {
  readonly allowlistCoverage: readonly (readonly [
    string,
    readonly CoverageSource[],
  ])[];
  readonly allowlistInExpected: readonly string[];
  readonly allowlistPaths: readonly string[];
  readonly boundaryFindings: readonly ProofFinding[];
  readonly checkerCoverageCount: number;
  readonly checkerTargetChecks: number;
  readonly checkerTargetFindings: readonly ProofFinding[];
  readonly dataVersion: string;
  readonly dtsConfigCount: number;
  readonly duplicateFindings: readonly ProofFinding[];
  readonly entryProjectCount: number;
  readonly expectedSourceFileCount: number;
  readonly graphCoverageCount: number;
  readonly preCoverageFindings: readonly ProofFinding[];
  readonly projectConfigChecks: number;
  readonly projectConfigFindings: readonly ProofFinding[];
  readonly rootDir: string;
  readonly stage: ProofCoverageStage;
  readonly uncoveredFindings: readonly ProofFinding[];
}

export interface SourceProjectManifestEntry {
  readonly checkerNames: readonly string[];
  readonly configPath: string;
  readonly factsDigest: string;
  readonly ownershipChecks: number;
  readonly ownershipFindings: readonly SourceFinding[];
  readonly resolverConfigPath: string;
}

export interface SourceProjectsManifestData {
  readonly dataVersion: string;
  readonly derivedGraphVersion: string;
  readonly factsMetrics?: FactMetrics;
  readonly packageOwners: readonly PackageOwner[];
  readonly pathAliases: readonly (readonly [string, string])[];
  readonly projects: readonly SourceProjectManifestEntry[];
  readonly rootDir: string;
  readonly routeProjectCount: number;
  readonly sourceConfigPaths: readonly string[];
  readonly tsconfigGovernance: {
    readonly checks: number;
    readonly digest: string;
    readonly findings: readonly SourceFinding[];
  };
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspaceDependencyDeclarations: readonly WorkspaceDependencyDeclaration[];
  readonly workspacePackages: readonly WorkspacePackage[];
}

export interface SourceKnipPlanData {
  readonly dataVersion: string;
  readonly enabled: boolean;
  readonly generatedFiles: ReadonlyMap<string, string>;
  readonly generatedKnipConfigs: GeneratedTsconfigGraphResult['generatedKnipConfigs'];
  readonly generatedKnipDiagnostics: GeneratedTsconfigGraphResult['generatedKnipDiagnostics'];
  readonly ownerModuleSets: readonly OwnerSourceModuleSet[];
  readonly packageOwners: readonly PackageOwner[];
  readonly rootDir: string;
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspaceDependencyDeclarations: readonly WorkspaceDependencyDeclaration[];
  readonly workspacePackages: readonly WorkspacePackage[];
}

export interface GovernanceProjectTaskRequest {
  readonly cache: boolean;
  readonly clientHasVersion?: string;
  readonly configPath: string;
  readonly taskId: string;
}

export interface GovernanceProjectTaskResponse {
  readonly configPath: string;
  readonly dataVersion: string;
  readonly imports?: readonly SourceImportInput[];
  readonly kind: 'execute' | 'skip';
  readonly reuseClientData?: boolean;
  readonly summary?: GovernanceTaskSummary;
}

export interface GovernanceProjectTaskReport {
  readonly configPath: string;
  readonly dataVersion: string;
  readonly status: 'error' | 'ok';
  readonly summary?: GovernanceTaskSummary;
  readonly taskId: string;
}

export interface BindWorkspaceRequest {
  readonly config: Uint8Array;
  readonly configHash: string;
  readonly regions?: RegionsConfig;
  readonly rootDir: string;
}

export interface BindWorkspaceResponse {
  readonly configHash: string;
  readonly reset: boolean;
}

export interface RequestGovernanceTask {
  readonly allowlistPaths?: readonly string[];
  readonly cache: boolean;
  readonly clientHasVersion?: string;
  readonly dataKind: GovernanceDataKind;
  readonly profile?: boolean;
  readonly projectTasks?: readonly GovernanceProjectTaskRequest[];
  readonly snapshotId?: string;
  readonly taskId: string;
}

export type RequestGovernanceTaskResponse =
  | {
      readonly dataVersion: string;
      readonly kind: 'skip';
      readonly summary?: GovernanceTaskSummary;
      readonly telemetry?: DaemonProfileTelemetry;
    }
  | {
      readonly dataVersion: string;
      readonly kind: 'execute';
      readonly payload?: unknown;
      readonly reuseClientData?: boolean;
      readonly telemetry?: DaemonProfileTelemetry;
    };

export interface ReportGovernanceTask {
  readonly dataKind: GovernanceDataKind;
  readonly dataVersion: string;
  readonly projectReports?: readonly GovernanceProjectTaskReport[];
  readonly snapshotId?: string;
  readonly status: 'error' | 'ok';
  readonly summary?: GovernanceTaskSummary;
  readonly taskId: string;
}

export type Control = 'status' | 'stop' | 'compute';

export type Message =
  | ResponseTiming
  | {
      kind: 'hello';
      operation: Control;
      protocol: number;
      runtime?: ClientRuntimeHello;
      caller?: ReturnType<typeof callerIdentity>;
      canShareCwd?: boolean;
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
  | { kind: 'acquire'; id: string }
  | { kind: 'foreground-required'; id: string }
  | { kind: 'admitted'; id: string }
  | { kind: 'bind-workspace'; id: string; request: BindWorkspaceRequest }
  | { kind: 'workspace-bound'; id: string; response: BindWorkspaceResponse }
  | { kind: 'validate-workspace'; id: string }
  | { kind: 'workspace-validated'; id: string }
  | {
      kind: 'request-governance-task';
      id: string;
      request: RequestGovernanceTask;
    }
  | {
      kind: 'governance-task-skip';
      id: string;
      dataVersion: string;
      summary?: GovernanceTaskSummary;
      telemetry?: DaemonProfileTelemetry;
    }
  | {
      kind: 'governance-task-execute';
      id: string;
      dataVersion: string;
      reuseClientData?: boolean;
      payload?: unknown;
      telemetry?: DaemonProfileTelemetry;
    }
  | {
      kind: 'report-governance-task';
      id: string;
      request: ReportGovernanceTask;
    }
  | { kind: 'governance-task-reported'; id: string; accepted: boolean }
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
      structuredIssues?: readonly unknown[];
    }
  | { kind: 'status'; status: Record<string, unknown> };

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

export function send(
  socket: Socket,
  message: Message,
  timing?: Omit<ResponseTiming, 'encodeUs'>,
): void {
  const start = performance.now();
  const payload = serialize(projectSnapshot(message));
  const durationUs = Math.round((performance.now() - start) * 1000);
  measurements.set(message, {
    bytes: payload.length + 4,
    durationUs,
  });
  if (payload.byteLength > maxFrameBytes) {
    throw new Error('Daemon message too large.');
  }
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

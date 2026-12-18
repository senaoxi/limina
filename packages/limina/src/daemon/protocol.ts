import type { RegionsConfig } from '#config/runner';
import type { Socket } from 'node:net';
import { deserialize, serialize } from 'node:v8';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import type {
  DaemonProfileMetricEntry,
  GovernanceFactsResponse,
  PrepareConsumerRequest,
  PrepareConsumerResponse,
  PrepareResponse,
  ValidateInputsRequest,
  ValidateInputsResponse,
  VerifyExecutionRequest,
  VerifyExecutionResponse,
} from './compute-snapshot';
import type { callerIdentity } from './endpoint';
import type { FactBinding, FactManifest, FactRequest } from './fact-manifest';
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
  | 'region-file-owners';

export interface GovernanceTaskSummary {
  readonly checks?: number;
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
  readonly cache: boolean;
  readonly clientHasVersion?: string;
  readonly dataKind: GovernanceDataKind;
  readonly snapshotId?: string;
  readonly taskId: string;
}

export type RequestGovernanceTaskResponse =
  | {
      readonly dataVersion: string;
      readonly kind: 'skip';
      readonly summary?: GovernanceTaskSummary;
    }
  | {
      readonly dataVersion: string;
      readonly kind: 'execute';
      readonly payload?: unknown;
      readonly reuseClientData?: boolean;
    };

export interface ReportGovernanceTask {
  readonly dataKind: GovernanceDataKind;
  readonly dataVersion: string;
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
      identity: string;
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
    }
  | {
      kind: 'governance-task-execute';
      id: string;
      dataVersion: string;
      reuseClientData?: boolean;
      payload?: unknown;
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

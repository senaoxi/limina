import type { Socket } from 'node:net';
import { deserialize, serialize } from 'node:v8';
import type { GovernanceCommand } from '../cli/invocation';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import type {
  GovernanceExecutionPlan,
  PlanBinding,
  PlanRequest,
} from '../governance/plan';
import type {
  GovernanceFactsResponse,
  PrepareConsumerRequest,
  PrepareConsumerResponse,
  PrepareResponse,
  ValidateInputsRequest,
  ValidateInputsResponse,
  VerifyExecutionRequest,
  VerifyExecutionResponse,
} from './compute-snapshot';

import type { PublicationRead } from './publication-blocks';

export const maxFrameBytes: number = 128 * 1024 * 1024;

export interface PrepareRequest {
  readonly canPublish: boolean;
  readonly command: GovernanceCommand;
  readonly config: Uint8Array;
  readonly force: boolean;
  readonly needGraphExport?: { readonly view: 'all' | 'source' | 'artifact' };
  readonly profile: boolean;
  readonly purpose: 'auto' | 'complete' | 'producer-build';
  readonly replan?: boolean;
  readonly subscriptionCapabilities: readonly GovernanceCapabilityId[];
}

export type Control = 'status' | 'stop' | 'compute';

export type Message =
  | {
      kind: 'hello';
      operation: Control;
      protocol: number;
      identity: string;
      toolCall?: string;
      root: string;
    }
  | { kind: 'ready' | 'incompatible' | 'stopped' }
  | { kind: 'acquire'; id: string }
  | { kind: 'foreground-required'; id: string }
  | { kind: 'admitted'; id: string }
  | { kind: 'prepare'; id: string; request: PrepareRequest }
  | { kind: 'prepared'; id: string; response: PrepareResponse }
  | { kind: 'prepare-consumer'; id: string; request: PrepareConsumerRequest }
  | { kind: 'consumer-prepared'; id: string; response: PrepareConsumerResponse }
  | { kind: 'plan-governance'; id: string; request: PlanRequest }
  | { kind: 'governance-plan'; id: string; plan: GovernanceExecutionPlan }
  | {
      kind: 'read-plan-inputs';
      id: string;
      request: PlanBinding & { offset: number };
    }
  | { kind: 'plan-inputs'; id: string; response: GovernanceFactsResponse }
  | { kind: 'complete-governance'; id: string; request: PlanBinding }
  | { kind: 'governance-completed'; id: string }
  | {
      kind: 'commit-governance';
      id: string;
      request: PlanBinding & { revision: string };
    }
  | { kind: 'governance-committed'; id: string; retained: boolean }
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
  const message = deserialize(frame) as Message;
  measurements.set(message, {
    bytes: frame.length + 4,
    durationUs: Math.round((performance.now() - start) * 1000),
  });
  return message;
}

export function send(socket: Socket, message: Message): void {
  const start = performance.now();
  const payload = serialize(message);
  measurements.set(message, {
    bytes: payload.length + 4,
    durationUs: Math.round((performance.now() - start) * 1000),
  });
  if (payload.byteLength > maxFrameBytes) {
    throw new Error('Daemon message too large.');
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.byteLength);
  socket.cork();
  try {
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

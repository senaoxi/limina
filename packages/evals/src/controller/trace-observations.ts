import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { AttemptRecord } from '../core/run-store.ts';
import {
  assertRelativePath,
  sha256,
  verifySnapshot,
} from '../core/snapshot.ts';
import type { collectNativeTrace } from '../runner/native-trace.ts';

type Capture = Awaited<ReturnType<typeof collectNativeTrace>>;
type Observation = { sequence: number; start: number } & (
  | { type: 'generation'; model: string }
  | { type: 'tool'; name: 'exec_command' | 'write_stdin' | 'apply_patch' }
);
type CompletedObservation = Observation & {
  end: number;
  isError: boolean;
  usage?: Record<string, number>;
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid native trace object');
  return value as Record<string, unknown>;
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid native trace counter');
  return value;
}

async function readTraceSession(
  directory: string,
  reference: AttemptRecord['evidence'][number],
) {
  assertRelativePath(reference.path);
  const file = path.join(directory, reference.path);
  if ((await realpath(file)) !== file)
    throw new Error('Native trace path is a symlink alias');
  const bytes = await readFile(file);
  if (sha256(bytes) !== reference.sha256)
    throw new Error('Native trace integrity differs');
  const capture = JSON.parse(bytes.toString('utf8')) as Capture;
  verifySnapshot(capture.files);
  const { evidence } = capture;
  if (
    evidence.status !== 'complete' ||
    !evidence.threadId ||
    evidence.digest !== capture.files.digest
  )
    throw new Error('Invalid complete native trace evidence');

  const files = new Map(
    capture.files.entries
      .filter((entry) => entry.kind === 'file')
      .map((entry) => [entry.path, entry.content]),
  );
  const logs = files
    .keys()
    .filter((key) => /^[^/]+\/trace\.jsonl$/.test(key))
    .toArray();
  if (logs.length !== 1) throw new Error('Ambiguous native trace log');
  const prefix = logs[0]!.slice(0, -'trace.jsonl'.length);
  const read = (key: string) => {
    const encoded = files.get(prefix + key);
    if (encoded === undefined) throw new Error('Missing native trace member');
    return Buffer.from(encoded, 'base64').toString('utf8');
  };
  const manifest = object(JSON.parse(read('manifest.json')));
  const raw = read('trace.jsonl');
  if (
    manifest.schema_version !== 2 ||
    manifest.root_thread_id !== evidence.threadId ||
    manifest.rollout_id !== evidence.threadId ||
    !raw.endsWith('\n')
  )
    throw new Error('Invalid native trace session');
  return { read, raw, threadId: evidence.threadId };
}

function readUsage(
  event: Record<string, unknown>,
  read: (key: string) => string,
) {
  const payloadPath = object(event.response_payload).path;
  if (
    typeof payloadPath !== 'string' ||
    !/^payloads\/\d+\.json$/.test(payloadPath)
  )
    throw new Error('Invalid native trace response reference');
  const response = object(JSON.parse(read(payloadPath)));
  const usage = object(response.token_usage);
  const input = count(usage.input_tokens);
  const cached = count(usage.cached_input_tokens);
  if (cached > input) throw new Error('Invalid native trace cached usage');
  return {
    input: input - cached,
    cache_read_input_tokens: cached,
    output: count(usage.output_tokens),
  };
}

const inferenceEvents = new Set([
  'inference_started',
  'inference_completed',
  'inference_failed',
]);
const toolEvents = new Set(['tool_call_started', 'tool_call_ended']);

function readObservationStart(
  event: Record<string, unknown>,
  model: string,
  sequence: number,
  start: number,
): Observation {
  if (event.type === 'inference_started') {
    if (event.model !== model || event.provider_name !== 'OpenAI')
      throw new Error('Native trace model differs from the frozen model');
    return { type: 'generation', model, sequence, start };
  }
  const name = object(event.kind).type;
  if (
    name !== 'exec_command' &&
    name !== 'write_stdin' &&
    name !== 'apply_patch'
  )
    throw new Error('Invalid native trace tool');
  return { type: 'tool', name, sequence, start };
}

function readObservationEnd(
  event: Record<string, unknown>,
  start: Observation | undefined,
  end: number,
  read: (key: string) => string,
): CompletedObservation {
  if (!start || end < start.start) throw new Error('Invalid native trace end');
  const isError =
    event.type === 'inference_failed' ||
    event.status === 'failed' ||
    event.status === 'cancelled' ||
    event.status === 'aborted';
  return {
    ...start,
    end,
    isError,
    ...(event.type === 'inference_completed' && {
      usage: readUsage(event, read),
    }),
  };
}

function projectObservations(
  { raw, read, threadId }: Awaited<ReturnType<typeof readTraceSession>>,
  model: string,
) {
  const open = new Map<string, Observation>();
  const completed: CompletedObservation[] = [];
  const seen = new Set<string>();
  let isClosed = false;
  for (const [index, line] of raw.trimEnd().split('\n').entries()) {
    const row = object(JSON.parse(line));
    const event = object(row.payload);
    const sequence = index + 1;
    if (
      isClosed ||
      row.schema_version !== 2 ||
      row.seq !== sequence ||
      row.rollout_id !== threadId ||
      (row.thread_id !== null && row.thread_id !== threadId)
    )
      throw new Error('Invalid native trace event sequence');
    if (event.type === 'rollout_ended') isClosed = true;
    if (typeof event.type !== 'string') continue;
    const isInference = inferenceEvents.has(event.type);
    if (!isInference && !toolEvents.has(event.type)) continue;
    const id = isInference ? event.inference_call_id : event.tool_call_id;
    if (typeof id !== 'string' || !id)
      throw new Error('Invalid native trace ID');
    const key = `${isInference ? 'inference' : 'tool'}:${id}`;
    const time = count(row.wall_time_unix_ms);
    if (event.type.endsWith('_started')) {
      if (seen.has(key)) throw new Error('Duplicate native trace start');
      seen.add(key);
      open.set(key, readObservationStart(event, model, sequence, time));
      continue;
    }

    completed.push(readObservationEnd(event, open.get(key), time, read));
    open.delete(key);
  }
  if (!isClosed || open.size > 0)
    throw new Error('Native trace lifecycle is incomplete');
  return completed;
}

export async function readTraceObservations(
  directory: string,
  attempt: AttemptRecord,
  model: string,
) {
  if (attempt.facts.traceStatus !== 'complete') return [];
  const reference = attempt.evidence.find((entry) => entry.kind === 'trace');
  if (!reference) throw new Error('Missing complete native trace');
  if (!/^[a-z0-9][\w.:-]{0,127}$/i.test(model))
    throw new Error('Invalid frozen model name');
  return projectObservations(
    await readTraceSession(directory, reference),
    model,
  );
}

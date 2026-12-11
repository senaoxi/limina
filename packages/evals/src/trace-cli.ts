import { setLangfuseTracerProvider, startObservation } from '@langfuse/tracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
  NoopSpanProcessor,
  type ReadableSpan,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { env } from 'node:process';
import { parseArgs } from 'node:util';
import { readTraceObservations } from './controller/trace-observations.ts';
import { contentIdentity } from './core/identity.ts';
import { RunStore } from './core/run-store.ts';

const { values } = parseArgs({
  options: {
    'run-directory': { type: 'string' },
    'run-id': { type: 'string' },
    help: { type: 'boolean' },
  },
});

function readLangfuseConfig() {
  const {
    LANGFUSE_BASE_URL: baseUrl,
    LANGFUSE_PROJECT_ID: projectId,
    LANGFUSE_SECRET_KEY: secretKey,
    LANGFUSE_TRACING_ENVIRONMENT: environment = 'skill-evals',
  } = env;
  if (!baseUrl || !projectId || !secretKey)
    throw new Error(
      'Set LANGFUSE_BASE_URL, LANGFUSE_PROJECT_ID and LANGFUSE_SECRET_KEY',
    );
  const endpoint = URL.parse(baseUrl);
  if (
    !endpoint ||
    (endpoint.protocol !== 'https:' &&
      !(
        endpoint.protocol === 'http:' &&
        ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
      )) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error(
      'LANGFUSE_BASE_URL must be an HTTPS URL or a loopback HTTP URL',
    );
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/api/public/otel/v1/traces`;
  return { endpoint, projectId, secretKey, environment };
}

async function exportTraces(directory: string, runId?: string) {
  const { endpoint, projectId, secretKey, environment } = readLangfuseConfig();
  const store = RunStore.open(directory);
  const { attempts } = store.summary();
  const selected =
    runId === undefined
      ? attempts
      : attempts.filter((attempt) => attempt.runId === runId);
  if (selected.length === 0)
    throw new Error('No matching finalized evaluation attempts');

  // Read and validate the selected evidence before opening an export connection.
  const model = store.manifest.policy.model;
  const traces = [];
  for (const attempt of selected) {
    const start = new Date(attempt.startedAt);
    const end = new Date(attempt.completedAt);
    if (
      !Number.isFinite(start.getTime()) ||
      !Number.isFinite(end.getTime()) ||
      end < start
    )
      throw new Error('Invalid recorded attempt time');
    traces.push({
      attempt,
      start,
      end,
      children: await readTraceObservations(store.directory, attempt, model),
    });
  }

  // This standalone exporter must not inherit another collector's headers or destination.
  for (const name of Object.keys(env)) {
    if (name.startsWith('OTEL_EXPORTER_OTLP_')) delete env[name];
  }
  const exporter = new OTLPTraceExporter({
    url: endpoint.href,
    timeoutMillis: 10_000,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'langfuse-project-id': projectId,
      'x-langfuse-ingestion-version': '4',
    },
  });
  const spans: ReadableSpan[] = [];
  // Buffer ended spans before submitting acknowledged OTLP batches.
  class TraceBuffer extends NoopSpanProcessor {
    override onEnd(span: ReadableSpan) {
      spans.push(span);
    }
  }
  let traceId: string;
  let spanKey: number;
  const provider = new TracerProvider({
    idGenerator: {
      generateTraceId: () => traceId,
      generateSpanId: () => contentIdentity({ traceId, spanKey }).slice(0, 16),
    },
    spanProcessors: [new TraceBuffer()],
  });
  setLangfuseTracerProvider(provider);
  const traceName = 'limina-eval-attempt';
  const traceIds: string[] = [];

  try {
    for (const { attempt, start, end, children } of traces) {
      traceId = contentIdentity({ traceName, runId: attempt.runId }).slice(
        0,
        32,
      );
      spanKey = 0;
      traceIds.push(traceId);
      const outcome = attempt.outcome.status;
      const metadata = {
        condition: attempt.slot.condition,
        batch: store.manifest.inputs.kind,
      };
      const traceAttributes = {
        'langfuse.trace.name': traceName,
        'langfuse.session.id': store.manifest.identity,
        'langfuse.trace.tags': [
          'skill-evals',
          metadata.batch,
          metadata.condition,
        ],
      };
      const execution = attempt.facts.execution;
      const isError =
        execution.status !== 'completed' || execution.exitCode !== 0;
      const root = startObservation(
        traceName,
        {
          environment,
          metadata,
          input: {
            task: attempt.slot.taskId,
            repetition: attempt.slot.repetition,
            attempt: attempt.ordinal,
          },
          output: {
            outcome,
            execution: execution.status,
            nativeTrace: attempt.facts.traceStatus,
          },
          ...(isError && {
            level: 'ERROR' as const,
            statusMessage: execution.status,
          }),
        },
        { asType: 'agent', startTime: start },
      );
      root.otelSpan.setAttributes(traceAttributes);
      if (isError) root.otelSpan.setStatus({ code: SpanStatusCode.ERROR });
      const parentSpanContext = root.otelSpan.spanContext();
      for (const child of children) {
        spanKey = child.sequence;
        const options = { startTime: new Date(child.start), parentSpanContext };
        const attributes = {
          environment,
          metadata,
          ...(child.isError && { level: 'ERROR' as const }),
        };
        const observation =
          child.type === 'generation'
            ? startObservation(
                'codex-inference',
                {
                  ...attributes,
                  model: child.model,
                  usageDetails: child.usage,
                },
                { ...options, asType: 'generation' },
              )
            : startObservation(child.name, attributes, {
                ...options,
                asType: 'tool',
              });
        observation.otelSpan.setAttributes(traceAttributes);
        if (child.isError)
          observation.otelSpan.setStatus({ code: SpanStatusCode.ERROR });
        observation.end(new Date(child.end));
      }
      root.end(end);
    }

    for (let index = 0; index < spans.length; index += 256) {
      await new Promise<void>((resolve, reject) => {
        exporter.export(spans.slice(index, index + 256), (result) => {
          // OpenTelemetry's ExportResultCode.SUCCESS is 0.
          if (result.code === 0) resolve();
          else reject(new Error('Langfuse did not accept the OTLP export'));
        });
      });
    }
    return { traces: traceIds.length, observations: spans.length, traceIds };
  } finally {
    setLangfuseTracerProvider(null);
    await Promise.all([provider.shutdown(), exporter.shutdown()]);
  }
}

if (values.help) {
  process.stdout.write(
    'Usage: pnpm --filter @limina/evals eval:trace --run-directory <absolute path> [--run-id <attempt ID>]\n',
  );
} else {
  if (!values['run-directory']) throw new Error('Expected --run-directory');
  const result = await exportTraces(values['run-directory'], values['run-id']);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

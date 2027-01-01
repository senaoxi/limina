import type { Socket } from 'node:net';
import { AnalysisObserver } from '../application/analysis/observability';
import type { DaemonProfileMetricEntry } from './compute-snapshot';
import {
  frameMeasurement,
  type Message,
  type ResponseTiming,
  send,
} from './protocol';

function isRequestMetric(metric: DaemonProfileMetricEntry): boolean {
  return (
    metric?.scope?.[0] === 'invocation' &&
    /^daemon\.(?:consumer|execution|ipc\.acquire)\.[\w.-]+$/u.test(
      metric.key,
    ) &&
    ['calls', 'items', 'bytes', 'us'].includes(metric.unit) &&
    Number.isSafeInteger(metric.value) &&
    metric.value >= 0
  );
}

export function prepareReply(
  socket: Socket,
  request: Message,
): {
  profile: AnalysisObserver | undefined;
  reply: (response: Message) => void;
} {
  const startedAt = performance.now();
  const requestDecodeUs = frameMeasurement(request)?.durationUs ?? 0;
  const profile =
    'trace' in request && request.trace === true
      ? new AnalysisObserver('daemon.request', startedAt)
      : undefined;
  const reply = (response: Message) => {
    const workUs = Math.max(
      0,
      Math.round((performance.now() - startedAt) * 1000),
    );
    const stamped: Message =
      request.kind !== 'acquire' && 'id' in response && response.id
        ? {
            ...response,
            serverTiming: { decodeUs: requestDecodeUs, workUs },
          }
        : response;
    if (!profile || !('id' in stamped) || !stamped.id) {
      send(socket, stamped);
      return;
    }
    profile.stop(stamped.kind !== 'failed');
    const metrics = profile.snapshot().metrics.filter(isRequestMetric);
    send(socket, stamped, {
      kind: 'response-timing',
      id: stamped.id,
      decodeUs: requestDecodeUs,
      workUs: profile.now(),
      metrics,
    });
  };
  return { profile, reply };
}

type Outcome = 'success' | 'failed' | 'fallback' | 'cancelled' | 'disconnected';

export interface RequestProfile {
  receive(timing: ResponseTiming): void;
  finish(outcome: Outcome, reply?: Message): void;
}

export function profileRequest(
  observer: AnalysisObserver,
  request: Message & { id: string },
  queuedAt?: number,
): RequestProfile {
  const key = `daemon.ipc.${request.kind}`;
  const scope = ['daemon-request', request.id] as const;
  const work = observer.start(key, scope);
  const start = observer.now();
  const metric = (
    name: string,
    unit: DaemonProfileMetricEntry['unit'],
    value: number,
  ) => {
    observer.metric(name, ['invocation'], unit, value);
    observer.metric(name, scope, unit, value);
  };

  if (queuedAt !== undefined && request.kind === 'validate-inputs') {
    metric(`${key}.queue`, 'us', start - queuedAt);
    metric(`${key}.merged`, 'calls', request.peers?.length ?? 0);
  }
  let server: ResponseTiming | undefined;
  return {
    receive(timing: ResponseTiming) {
      server ??= timing;
    },
    finish(outcome: Outcome, reply?: Message) {
      const roundtrip = observer.now() - start;
      observer.finish(
        work,
        outcome === 'success'
          ? 'performed'
          : outcome === 'cancelled'
            ? 'cancelled'
            : 'failed',
        outcome,
      );
      metric(`${key}.${outcome}`, 'calls', 1);
      metric(`${key}.roundtrip`, 'us', roundtrip);
      if (
        request.kind === 'validate-inputs' ||
        request.kind === 'verify-execution'
      ) {
        const peers =
          request.kind === 'validate-inputs' ? request.peers : undefined;
        metric(`${key}.targets`, 'items', 1 + (peers?.length ?? 0));
        metric(`${key}.batches`, 'calls', 1);
      }
      if (
        reply?.kind === 'validate-inputs-result' &&
        Array.isArray(reply.responses)
      ) {
        for (const result of reply.responses) {
          if (result?.ok === false)
            metric(
              `${key}.rejected.${result.driftPath === undefined ? 'unavailable' : 'drift'}`,
              'items',
              1,
            );
        }
      }
      let attributed = 0;
      for (const frame of [request, server, reply]) {
        if (!frame) continue;
        const measurement = frameMeasurement(frame);
        if (!measurement) continue;
        const prefix = `daemon.ipc.${frame.kind}`;
        metric(`${prefix}.bytes`, 'bytes', measurement.bytes);
        metric(`${prefix}.frames`, 'calls', 1);
        metric(
          `${prefix}.${frame === request ? 'encode' : 'decode'}`,
          'us',
          measurement.durationUs,
        );
        attributed += measurement.durationUs;
      }
      // The timing frame samples work later, after the server has collected
      // its profile. Keep the main reply's stamp for exact CLI reconciliation.
      if (reply?.serverTiming)
        metric(`${key}.reply.work`, 'us', reply.serverTiming.workUs);
      if (server && reply) {
        const { decodeUs, workUs, encodeUs, metrics } = server;
        if (
          [decodeUs, workUs, encodeUs].every(
            (us) => Number.isSafeInteger(us) && us >= 0,
          )
        ) {
          metric(`${key}.server.decode`, 'us', decodeUs);
          metric(`${key}.server.work`, 'us', workUs);
          metric(`${key}.server.encode`, 'us', encodeUs);
          attributed += decodeUs + workUs + encodeUs;
        }
        if (Array.isArray(metrics)) {
          for (const entry of metrics) {
            if (isRequestMetric(entry))
              metric(entry.key, entry.unit, entry.value);
          }
        }
      }
      // Only subtract non-overlapping local durations. Queueing, transfer,
      // event-loop delay and unmeasured work all remain in the residual.
      metric(`${key}.unattributed`, 'us', Math.max(0, roundtrip - attributed));
    },
  };
}

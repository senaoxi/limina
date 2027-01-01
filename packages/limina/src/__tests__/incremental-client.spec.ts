import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import type { DaemonComputeClient } from '../daemon/compute-client';
import {
  rehydratePreparedGraph,
  rehydrateValidatedWorkspace,
} from '../daemon/compute-snapshot';
import type {
  DerivedReferenceGraphData,
  RequestGovernanceTask,
} from '../daemon/protocol';
import { runDerivedGraphCheck } from '../graph-check/derived-graph-check';
import { LiminaPreflightManager } from '../preflight';
import {
  DaemonComputeDisconnectedError,
  DaemonGovernanceAbortedError,
  withDaemonSession,
} from '../preflight/daemon-bridge';
import { clientTraceEvent } from '../profiling/incremental-client';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

it.each(['disconnect', 'abort'])(
  'keeps earlier Graph deliveries out of callback work on a later %s',
  async (failure) => {
    const fixture = await createSemanticRepairFixture({
      'package.json': '{"name":"client-trace","private":true}',
      'limina.config.mjs': 'export default {};',
    });
    const config = withFixtureGovernanceRoot({
      rootDir: fixture.root,
      configPath: fixture.path('limina.config.mjs'),
    });
    const preflight = new LiminaPreflightManager({
      config,
      analysisCache: false,
    });
    onTestFinished(async () => {
      preflight.dispose();
      await fixture.cleanup();
    });
    const trace = new IncrementalTrace(randomUUID(), fixture.root);
    const error =
      failure === 'disconnect'
        ? new DaemonComputeDisconnectedError('private-disconnect')
        : new DaemonGovernanceAbortedError([fixture.path('private-file.ts')]);
    const requests: RequestGovernanceTask[] = [];
    const client: Pick<
      DaemonComputeClient,
      'isClosed' | 'requestGovernanceTask'
    > = {
      isClosed: false,
      async requestGovernanceTask(request) {
        requests.push(request);
        if (request.subtaskId === 'graph:reference-completeness') throw error;
        return {
          kind: 'execute',
          versions: [{ kind: 'derived-reference-graph', commitId: 1 }],
          dataVersion: 'v1',
          payload: {
            dataVersion: 'v1',
            edges: [],
            nodeCheckers: {},
            nodes: [],
            requiresProjectCheck: false,
            rootDir: fixture.root,
          } satisfies DerivedReferenceGraphData,
        };
      },
    };
    const result = runWithIncrementalTrace(trace, () =>
      withDaemonSession(
        {
          capabilitiesForPrepare: () => ['graph:check'],
          client: client as DaemonComputeClient,
          command: { name: 'graph', action: 'check', flags: {} },
          config,
          configPayload: new Uint8Array(),
          connectUs: 0,
          force: false,
          profile: false,
          rehydratePreparedGraph,
          rehydrateValidatedWorkspace,
          replayProfileTelemetry() {},
        },
        () => runDerivedGraphCheck(config, {}, preflight, true),
      ),
    );
    if (failure === 'disconnect') await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toBe(error);
    const clientRows = trace
      .drain()
      .events.filter(({ event }) => event.kind.startsWith('client-'));
    expect(JSON.stringify(clientRows)).not.toContain('private-');
    const events = clientRows.map(({ event }) => clientTraceEvent.parse(event));
    expect(requests).toHaveLength(3);
    for (const { requestId, subtaskId } of requests) {
      const delivery =
        subtaskId === 'graph:reference-completeness'
          ? failure === 'disconnect'
            ? 'fallback'
            : 'failed'
          : 'execute';
      const rows = events.filter(
        (event) => 'request' in event && event.request === requestId,
      );
      expect(rows).toEqual([
        { kind: 'client-request', request: requestId, rule: subtaskId },
        expect.objectContaining({
          kind: 'client-delivery',
          delivery,
          rpcUs: expect.any(Number),
        }),
        { kind: 'client-callback', request: requestId, outcome: 'omitted' },
      ]);
    }
    expect(
      events.filter((event) => event.kind === 'client-fallback'),
    ).toHaveLength(failure === 'disconnect' ? 1 : 0);
  },
);

import { workflowMode } from '#utils/workflow-mode';
import { readFile, unlink, utimes, writeFile } from 'node:fs/promises';
import { deserialize, serialize } from 'node:v8';
import { expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { receiveConfig } from '../config/transfer';
import { createSvelteDeclarationBindings } from '../core/build-graph/svelte-consumer-view';
import { DaemonComputeService } from '../daemon/compute-service';
import { endpoint } from '../daemon/endpoint';
import { WorkspaceSession } from '../daemon/session';
import { LiminaPreflightManager } from '../preflight';
import { publishDetachedAnalysisCache } from '../preflight/analysis-cache-store';
import { materializeProducerDeclarationMirrors } from '../preflight/materialization';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import { createDefaultRunner } from '../typecheck/targets';
import {
  createSvelteProducerWorkspace,
  observeConfig,
} from './helpers/producer-workspace';

it.runIf(workflowMode() === 'active')(
  'continues only the matching Svelte producer after foreground mirror publication',
  async () => {
    const { fixture } = await createSvelteProducerWorkspace();
    const payload = observeConfig(fixture.path('limina.config.json'));
    const config = receiveConfig(payload);
    const session = new WorkspaceSession();
    const service = new DaemonComputeService({
      root: endpoint(fixture.root).root,
      session,
    });
    const preflight = new LiminaPreflightManager({
      config,
      analysisCache: false,
    });
    const signal = new AbortController().signal;
    const prepare = (shouldProfile = false, canPublish = false) =>
      service.prepare(
        {
          canPublish,
          config: payload,
          force: false,
          profile: shouldProfile,
          purpose: 'auto',
          subscriptionCapabilities: [
            'graph:check',
            'proof:check',
            'source:check',
          ],
        },
        signal,
      );
    try {
      const producer = await prepare(true, true);
      expect(producer.graph?.purpose).toBe('producer-build');
      const built = await ensureBuilt({
        config,
        preflight,
        cwd: fixture.root,
        runner: createDefaultRunner({ stdio: 'ignore' }),
      });
      if (!built.hasValidReceipt) throw new Error('Missing producer receipt.');
      const receipt = built.receipt;
      await materializeProducerDeclarationMirrors(
        receipt,
        preflight.artifactNamespace,
        config.rootDir,
      );
      const request = {
        generation: producer.generation,
        snapshotId: producer.snapshotId,
        receiptIdentity: receipt.identity,
      };
      await expect(
        service.prepareConsumer(
          { ...request, generation: request.generation + 1 },
          signal,
        ),
      ).rejects.toThrow(/Invalid producer snapshot/);
      for (const expected of ['write', 'unchanged', 'read-only'] as const) {
        const next =
          expected === 'write'
            ? producer
            : await prepare(true, expected === 'unchanged');
        expect(next.cachePublication).toBeUndefined();
        const observer = new AnalysisObserver(
          'prepare-consumer',
          performance.now(),
        );
        const input = {
          ...request,
          generation: next.generation,
          snapshotId: next.snapshotId,
        };
        const consumer = await runWithProfile(observer, () =>
          service.prepareConsumer(input, signal),
        );
        observer.stop(true);
        if ('unavailable' in consumer)
          throw new Error('Missing Svelte consumer.');
        const { metrics, invocation } = observer.snapshot();
        const timings = metrics.filter(
          (row) => row.key.startsWith('daemon.consumer.') && row.unit === 'us',
        );
        expect(timings.map((row) => row.key)).toEqual(
          expect.arrayContaining([
            'daemon.consumer.rebuild-receipt',
            'daemon.consumer.compare-receipt',
            'daemon.consumer.verify-mirrors',
            'daemon.consumer.capture-handoff',
            'daemon.consumer.graph',
            'daemon.consumer.snapshot',
          ]),
        );
        expect(timings.every((row) => row.value >= 0)).toBe(true);
        expect(
          timings.reduce((sum, row) => sum + row.value, 0),
        ).toBeLessThanOrEqual(invocation.commandInvocationUs);
        expect(
          timings.some(
            (row) => row.key === 'daemon.consumer.stage-publication',
          ),
        ).toBe(expected !== 'read-only');
        const wireGraph = (deserialize(serialize(consumer)) as typeof consumer)
          .graph;
        expect(wireGraph?.purpose).toBe('complete');
        expect(wireGraph).not.toHaveProperty('producerBuildReceipt');
        expect(consumer.snapshotId).not.toBe(next.snapshotId);
        await expect(service.prepareConsumer(input, signal)).resolves.toEqual({
          unavailable: true,
        });
        if (expected === 'read-only') {
          expect(consumer.cachePublication).toBeUndefined();
        } else {
          expect(consumer.cachePublication?.kind).toBe(expected);
          expect(metrics).toContainEqual(
            expect.objectContaining({
              key: `daemon.consumer.publication.${expected}`,
              value: 1,
            }),
          );
          const published = await publishDetachedAnalysisCache({
            namespace: preflight.artifactNamespace,
            publication: consumer.cachePublication!,
            assertCurrent: async () => {
              const [check] = await service.validateInputs({
                mode: 'graph',
                snapshotId: consumer.snapshotId,
              });
              expect(check?.ok).toBe(true);
            },
          });
          expect(published.published).toBe(expected === 'write');
          if (published.published)
            expect(
              service.commitPublication({
                snapshotId: consumer.snapshotId,
                publishedIndexBytes: published.publishedIndexBytes!,
              }),
            ).toBe(true);
        }
        service.releaseSnapshot(consumer.snapshotId);
      }
      const mismatch = await prepare();
      await expect(
        service.prepareConsumer(
          {
            generation: mismatch.generation,
            snapshotId: mismatch.snapshotId,
            receiptIdentity: 'forged',
          },
          signal,
        ),
      ).rejects.toThrow(/receipt does not match/);
      expect(service.status()).toMatchObject({ activeHandles: 0 });

      const consume = async (interrupt: 'abort' | (() => Promise<void>)) => {
        const next = await prepare();
        const input = {
          ...request,
          generation: next.generation,
          snapshotId: next.snapshotId,
        };
        if (interrupt !== 'abort') await interrupt();
        const controller = new AbortController();
        const pending = service.prepareConsumer(input, controller.signal);
        if (interrupt === 'abort') controller.abort();
        try {
          return await pending;
        } finally {
          expect(service.status()).toMatchObject({ activeHandles: 0 });
          await expect(service.prepareConsumer(input, signal)).resolves.toEqual(
            {
              unavailable: true,
            },
          );
        }
      };
      await expect(consume('abort')).rejects.toMatchObject({
        name: 'AbortError',
      });
      const { outputFile } = receipt.declarations[0]!;
      const output = await readFile(outputFile);
      await utimes(outputFile, 1000, 1000);
      await expect(
        consume(async () => {
          const changed = Buffer.from(output);
          changed[0] = changed[0]! ^ 1;
          await writeFile(outputFile, changed);
          await utimes(outputFile, 1000, 1000);
        }),
      ).rejects.toThrow(/receipt does not match/);
      await writeFile(outputFile, output);
      await expect(consume(() => unlink(outputFile))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await writeFile(outputFile, output);

      const mirror = createSvelteDeclarationBindings(receipt, config.rootDir)
        .keys()
        .next().value!;

      await expect(
        consume(() => writeFile(mirror, 'export declare const stale: true;\n')),
      ).rejects.toThrow(/mirror changed/);
    } finally {
      service.close();
      session.close();
      preflight.dispose();
      await fixture.cleanup();
    }
  },
);

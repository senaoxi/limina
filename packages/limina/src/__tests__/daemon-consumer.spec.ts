import { workflowMode } from '#utils/workflow-mode';
import { writeFile } from 'node:fs/promises';
import { deserialize, serialize } from 'node:v8';
import { expect, it } from 'vitest';
import { transferConfig } from '../config/transfer';
import { createSvelteDeclarationBindings } from '../core/build-graph/svelte-consumer-view';
import { DaemonComputeService } from '../daemon/compute-service';
import { endpoint } from '../daemon/endpoint';
import { WorkspaceSession } from '../daemon/session';
import { LiminaPreflightManager } from '../preflight';
import { materializeProducerDeclarationMirrors } from '../preflight/materialization';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import { createDefaultRunner } from '../typecheck/targets';
import { createSvelteProducerWorkspace } from './helpers/producer-workspace';

it.runIf(workflowMode() === 'active')(
  'continues only the matching Svelte producer after foreground mirror publication',
  async () => {
    const { fixture, config } = await createSvelteProducerWorkspace();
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
    const prepare = () =>
      service.prepare(
        {
          canPublish: false,
          command: { name: 'check', flags: {} },
          config: transferConfig(config)!,
          force: false,
          profile: false,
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
      const producer = await prepare();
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
      const consumer = await service.prepareConsumer(request, signal);
      if ('unavailable' in consumer)
        throw new Error('Missing Svelte consumer.');
      const wireGraph = (deserialize(serialize(consumer)) as typeof consumer)
        .graph;
      expect(wireGraph?.purpose).toBe('complete');
      expect(wireGraph).not.toHaveProperty('producerBuildReceipt');
      expect(consumer.snapshotId).not.toBe(producer.snapshotId);
      expect(consumer.cachePublication).toBeUndefined();
      await expect(service.prepareConsumer(request, signal)).resolves.toEqual({
        unavailable: true,
      });
      service.releaseSnapshot(consumer.snapshotId);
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

      const second = await prepare();
      const mirror = createSvelteDeclarationBindings(receipt, config.rootDir)
        .keys()
        .next().value!;

      await writeFile(mirror, 'export declare const stale: true;\n');
      await expect(
        service.prepareConsumer(
          {
            ...request,
            generation: second.generation,
            snapshotId: second.snapshotId,
          },
          signal,
        ),
      ).rejects.toThrow(/mirror changed/);
      expect(service.status()).toMatchObject({ activeHandles: 0 });
    } finally {
      service.close();
      session.close();
      preflight.dispose();
      await fixture.cleanup();
    }
  },
);

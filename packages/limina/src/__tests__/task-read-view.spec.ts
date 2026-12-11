import { channel } from 'node:diagnostics_channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRunGraphCheck } from '../commands/graph';
import { isRunProofCheck } from '../commands/proof';
import { isRunSourceCheck } from '../commands/source';
import { LiminaPreflightManager } from '../preflight';
import { createSinglePackageFixture } from './helpers/single-package';

vi.hoisted(() => vi.stubEnv('LIMINA_WORKFLOW', 'shadow'));

describe('shadow task read views', () => {
  const comparisons = channel('limina.workflow.shadow');
  const messages: unknown[] = [];
  const record = (message: unknown) => {
    if (
      typeof message === 'object' &&
      message !== null &&
      'purpose' in message &&
      typeof message.purpose === 'string' &&
      message.purpose.startsWith('read-view-')
    )
      messages.push(message);
  };
  let fixture: Awaited<ReturnType<typeof createSinglePackageFixture>>;
  let preflight: LiminaPreflightManager;

  beforeEach(async () => {
    fixture = await createSinglePackageFixture({
      'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noLib: true,
          strict: true,
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });
    preflight = new LiminaPreflightManager({ config: await fixture.load() });
    messages.length = 0;
    comparisons.subscribe(record);
  });

  afterEach(async () => {
    comparisons.unsubscribe(record);
    preflight.dispose();
    await fixture.cleanup();
  });

  function options() {
    return {
      clearScreen: false,
      deferSnapshot: true,
      preflight,
      report: { defer: true },
    } as const;
  }

  it('compares the three check consumers while the authoritative graph is collected once', async () => {
    const config = preflight.config;
    preflight.dispose();
    const loadGraph = vi.fn(() => preflight.providers.buildGraph.getGraph());
    preflight = new LiminaPreflightManager({
      config,
      generatedGraphProvider: loadGraph,
    });

    await expect(isRunSourceCheck(preflight.config, options())).resolves.toBe(
      true,
    );
    await expect(isRunGraphCheck(preflight.config, options())).resolves.toBe(
      true,
    );
    await expect(isRunProofCheck(preflight.config, options())).resolves.toBe(
      true,
    );

    expect(loadGraph).toHaveBeenCalledTimes(1);
    expect(messages).toEqual([
      { purpose: 'read-view-source', matches: true },
      { purpose: 'read-view-graph', matches: true },
      { purpose: 'read-view-proof', matches: true },
    ]);
  });

  it('reports a foreign Proof input even when it contains the same source paths', async () => {
    const ensureExpectedFiles =
      preflight.ensureExpectedSourceFiles.bind(preflight);
    vi.spyOn(preflight, 'ensureExpectedSourceFiles').mockImplementation(
      async () => new Set(await ensureExpectedFiles()),
    );

    await expect(isRunProofCheck(preflight.config, options())).resolves.toBe(
      true,
    );
    expect(messages).toEqual([{ purpose: 'read-view-proof', matches: false }]);
  });

  it('marks a same-generation refresh as superseded and drains the old provider when Source returns', async () => {
    await preflight.ensureGeneratedArtifactsMaterialized();
    const original = preflight.run;
    const dispose = vi.spyOn(preflight.providers, 'dispose');
    const ensureRoutes =
      preflight.ensureSourceGraphProjectExtensions.bind(preflight);
    vi.spyOn(
      preflight,
      'ensureSourceGraphProjectExtensions',
    ).mockImplementationOnce(async () => {
      await preflight.refreshAfterManagedOutputs();
      expect(preflight.run.generation).toBe(original.generation);
      expect(preflight.run.snapshotToken).not.toBe(original.snapshotToken);
      expect(dispose).not.toHaveBeenCalled();
      return ensureRoutes();
    });

    await expect(isRunSourceCheck(preflight.config, options())).resolves.toBe(
      true,
    );
    expect(messages).toEqual([
      { purpose: 'read-view-source-superseded', matches: true },
    ]);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('defers disposal until both views of the same provider have released', () => {
    const dispose = vi.spyOn(preflight.providers, 'dispose');
    const graph = preflight.captureTaskReadView('graph');
    const proof = preflight.captureTaskReadView('proof');

    preflight.dispose();
    expect(graph?.isCurrent()).toBe(false);
    graph?.release();
    graph?.release();
    expect(dispose).not.toHaveBeenCalled();
    proof?.release();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'pathe';
import type { AnalysisMetricMeasurement } from '../../application/analysis/analysis-run';
import { parseProjectConfigWithExtensions } from '../../checker/project-base';
import { loadConfig } from '../../config/loader';
import { createLiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import { AnalysisCacheController } from '../../preflight/analysis-cache';
import { AnalysisCacheStore } from '../../preflight/analysis-cache-store';

export type ConfigModuleCacheLoader = 'native' | 'tsx';

const [root, entryURL, loader, ...rest] = process.argv.slice(2);

if (rest.includes('--late')) {
  const config = await loadConfig({
    cwd: root!,
    configLoader: loader as 'native' | 'tsx',
  });
  const environment = (
    config.package!.entries![0]!.boundary!
      .environment as unknown as () => string
  )();
  const late = (await (
    globalThis as unknown as { late: Promise<{ answer: number }> }
  ).late) as { answer: number };
  console.log(JSON.stringify({ environment, answer: late.answer }));
} else {
  if (rest.includes('--transform')) {
    registerHooks({
      load(url, context, next) {
        const result = next(url, context);
        if (!url.startsWith(entryURL!)) return result;
        const source =
          typeof result.source === 'string'
            ? result.source
            : new TextDecoder().decode(result.source as Uint8Array);
        return {
          ...result,
          source: `${source}\nif(false){const target="./never.mjs"; await import(target);}`,
        };
      },
    });
  }
  const load = () =>
    loadConfig({
      cwd: root!,
      configLoader: loader as 'native' | 'tsx',
    });
  const config = await load();
  if (rest.includes('--reload')) await load();
  const namespace = createLiminaArtifactNamespace({
    rootDir: config.rootDir,
    generation: 0,
  });
  const events: AnalysisMetricMeasurement[] = [];
  const controller = new AnalysisCacheController(config, namespace, {
    force: rest.includes('--force'),
    metrics: {
      record: (event) => {
        events.push(event);
      },
    },
  });
  const isRestored = controller.cache.previous !== undefined;
  const lockfilePath = path.join(root!, 'pnpm-lock.yaml');
  const adoptedInputs = [
    ...new Set(
      Object.values(controller.cache.inputs.records)
        .filter((input) => input.path !== lockfilePath)
        .map((input) => input.path),
    ),
  ];
  const analyzedEpochs: boolean[] = [];
  let analyses = 0;
  let error: string | undefined;
  try {
    await controller.analyze({
      analyze: async () => {
        analyses++;
        if (analyses === 1 && rest.includes('--remove-lock')) {
          rmSync(lockfilePath);
        }
        analyzedEpochs.push(controller.cache.previous !== undefined);
        controller.cache.inputs.observeConfig(
          parseProjectConfigWithExtensions(
            {
              configPath: path.join(root!, 'tsconfig.json'),
              projectRootDir: root!,
            },
            [],
          ).configClosure,
        );
        if (rest.includes('--drift')) {
          writeFileSync(
            config.configPath!,
            'export default {}; // changed during invocation',
          );
        }
        if (
          rest.includes('--dependency-drift') &&
          typeof config.cache === 'object'
        ) {
          writeFileSync(
            config.cache.dependencies![0]!,
            'changed while analyzing',
          );
        }
      },
      refresh: () => controller.refresh(),
    });
    await controller.publish();
  } catch (error_) {
    error = error_ instanceof Error ? error_.message : String(error_);
  }
  const store = new AnalysisCacheStore({
    namespace,
    identity: 'path-only',
    configPath: config.configPath!,
  });
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(readFileSync(store.path, 'utf8'));
  } catch {}
  console.log(
    JSON.stringify({
      restored: isRestored,
      events,
      snapshot,
      cachePath: store.path,
      adoptedInputs,
      analyses,
      analyzedEpochs,
      error,
    }),
  );
}

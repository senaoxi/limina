import { memoryStats, runFixtureBenchmark } from '../fixture-runner';

await runFixtureBenchmark(process.env, {
  project: 'xyflow',
  usage: 'xyflow -- [--suite graph|check|all]',
  metadata: (version) => ({
    ...memoryStats(),
    svelteCheckVersion: version('packages/svelte/node_modules/svelte-check'),
    svelteVersion: version('packages/svelte/node_modules/svelte'),
    tscVersion: version('node_modules/typescript'),
    vueTscVersion: version('node_modules/vue-tsc'),
    vueVersion: version('packages/vue/node_modules/vue'),
  }),
});

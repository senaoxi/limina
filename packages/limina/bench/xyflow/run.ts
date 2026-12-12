import {
  casesFor,
  graphCases,
  memoryStats,
  runFixtureBenchmark,
} from '../fixture-runner';

const check = casesFor({
  kind: 'check',
  edits: [
    {
      kind: 'leaf',
      description: 'incremental svelte leaf edit',
      file: 'packages/svelte/src/lib/components/Attribution/Attribution.svelte',
      marker: '\n<!-- limina-benchmark-leaf-edit -->\n',
    },
    {
      kind: 'producer',
      description: 'incremental producer fan-out edit',
      file: 'packages/system/src/utils/attribution.ts',
      marker: '\n// limina-benchmark-producer-edit\n',
    },
  ],
});

await runFixtureBenchmark(process.env, {
  checkout: 'xyflow',
  fixtureRef: 'senaoxi/xyflow@benchmark/limina',
  usage: 'xyflow -- [--suite graph|check|all]',
  suites: { all: [...graphCases, ...check], check, graph: graphCases },
  metadata: (version) => ({
    ...memoryStats(),
    svelteCheckVersion: version('packages/svelte/node_modules/svelte-check'),
    svelteVersion: version('packages/svelte/node_modules/svelte'),
    tscVersion: version('node_modules/typescript'),
    vueTscVersion: version('node_modules/vue-tsc'),
    vueVersion: version('packages/vue/node_modules/vue'),
  }),
});

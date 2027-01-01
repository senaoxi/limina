import licensePlugin from '@limina/build-tools/license';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'pathe';
import { defineConfig, type RolldownOptions } from 'rolldown';
import { dts } from 'rolldown-plugin-dts';
import package_ from './package.json' with { type: 'json' };
import packagePlugin from './packagePlugin';

const packageDirectory = fileURLToPath(new URL('.', import.meta.url));
const defineConfigModule = path.resolve(
  packageDirectory,
  'src/config/define.ts',
);
const typescriptPeer = path.resolve(
  fileURLToPath(new URL('src/cli/typescript-peer.ts', import.meta.url)),
);
const issueQueryEntry = path.resolve(
  packageDirectory,
  'src/cli/issue-query.ts',
);
const crossProcessLeaseModules = new Set(
  [
    'src/utils/mutation/cross-process-lease.ts',
    'src/utils/mutation/cross-process-lease-holder.ts',
    'src/utils/mutation/cross-process-lease-types.ts',
  ].map((relativePath) => path.resolve(packageDirectory, relativePath)),
);
const cliSharedModules = new Set(
  [
    'src/cli/argv.ts',
    'src/cli/daemon-policy.ts',
    'src/cli/governance-actions.ts',
    'src/cli/invocation.ts',
    'src/cli/issue-inventory.ts',
    'src/cli/load-actions.ts',
    'src/cli/parse.ts',
    'src/cli/profiling.ts',
    'src/cli/workspace-locator.ts',
    'src/config/loader-paths.ts',
    'src/config/pnp-runtime.ts',
    'src/terminal-environment.ts',
    'src/terminal-screen.ts',
    'src/utils/ancestor-directories.ts',
    'src/utils/collections.ts',
    'src/utils/governance-manifest.ts',
    'src/utils/path.ts',
    'src/utils/reporting.ts',
    'src/utils/resident-analysis.ts',
  ].map((relativePath) => path.resolve(packageDirectory, relativePath)),
);
const daemonTransportModules = new Set(
  [
    'src/daemon/client.ts',
    'src/daemon/commands.ts',
    'src/daemon/endpoint.ts',
    'src/daemon/exit.ts',
    'src/daemon/protocol.ts',
    'src/daemon/snapshot-wire.ts',
    'src/execution/internal-process-entry.ts',
    'src/utils/runtime-directory.ts',
  ].map((relativePath) => path.resolve(packageDirectory, relativePath)),
);
const distributionState = { hasCleaned: false };
const packageExternalDependencies = [
  ...Object.keys(package_.dependencies || {}),
  ...Object.keys(package_.peerDependencies || {}),
  // @ts-expect-error No type checking is needed here.
  ...Object.keys(package_.optionalDependencies ?? {}),
];

function isPackageExternal(id: string): boolean {
  return packageExternalDependencies.some(
    (dependencyName) =>
      id === dependencyName || id.startsWith(`${dependencyName}/`),
  );
}

const cleanDistributionPlugin = (): NonNullable<
  RolldownOptions['plugins']
> => ({
  name: 'rolldown-plugin-clean-dist',
  async buildStart() {
    if (distributionState.hasCleaned) {
      return;
    }

    distributionState.hasCleaned = true;
    await rm(path.resolve(packageDirectory, 'dist'), {
      force: true,
      recursive: true,
    });
  },
});

const moduleConfig: RolldownOptions = defineConfig({
  input: {
    cli: 'src/cli.ts',
    'checker-host-process': 'src/typecheck/host-process.ts',
    'mcp-worker': 'src/mcp/worker.ts',
    'daemon-process': 'src/daemon/server.ts',
    'flow-renderer-process': 'src/flow/renderer-process.ts',
    index: 'src/index.ts',
    'bin/limina': 'bin/limina.js',
  },
  platform: 'node',
  preserveEntrySignatures: 'strict',
  external: (id) => id !== 'typescript' && isPackageExternal(id),
  plugins: [
    cleanDistributionPlugin(),
    {
      name: 'typescript-peer',
      resolveId(source, _importer, { kind }) {
        return source === 'typescript'
          ? kind === 'import-statement' && typescriptPeer
          : null;
      },
    },
    packagePlugin(),
    licensePlugin(
      path.resolve(packageDirectory, 'LICENSE.md'),
      'limina license',
      'limina',
      path.resolve(packageDirectory, '../../LICENSE'),
    ),
  ],
  output: {
    dir: 'dist',
    entryFileNames: '[name].js',
    chunkFileNames: 'chunks/dep-[hash].js',
    codeSplitting: {
      groups: [
        {
          name: 'define-config',
          test: (id) => path.resolve(id) === defineConfigModule,
          priority: 110,
        },
        {
          name: 'typescript-peer',
          test: (id) => path.resolve(id) === typescriptPeer,
          priority: 100,
        },
        {
          name: 'cross-process-lease',
          test: (id) => crossProcessLeaseModules.has(path.resolve(id)),
          priority: 85,
        },
        {
          name: 'cli-shared',
          test: (id) => cliSharedModules.has(path.resolve(id)),
          priority: 80,
        },
        {
          name: 'daemon-transport',
          test: (id) => daemonTransportModules.has(path.resolve(id)),
          priority: 70,
        },
        {
          name: 'issue-query',
          test: (id) => path.resolve(id) === issueQueryEntry,
          priority: 60,
        },
        {
          name: 'governance-core',
          test: (id) => {
            const normalized = path.normalize(id);
            return (
              normalized.includes('/src/core/') ||
              normalized.includes('/src/preflight/') ||
              normalized.includes('/src/checker/')
            );
          },
          priority: 40,
        },
      ],
    },
    exports: 'named',
    format: 'esm',
  },
});

const dtsConfig: RolldownOptions = defineConfig({
  input: {
    index: 'src/index.ts',
  },
  platform: 'node',
  preserveEntrySignatures: 'strict',
  external: isPackageExternal,
  output: {
    dir: 'dist',
  },
  plugins: [
    dts({
      tsconfig: 'tsconfig.lib.json',
      emitDtsOnly: true,
    }),
  ],
});

const rolldownConfig: RolldownOptions[] = [moduleConfig, dtsConfig];

export default rolldownConfig;

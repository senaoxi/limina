import { defineConfig, type PipelineStep } from 'limina';

function checkCommand(command: string, arguments_: string[]): PipelineStep {
  return { type: 'command', command, args: arguments_ };
}

export default defineConfig({
  regions: {
    scope: { extendNestedPackageScopes: true },
    source: {
      include: ['...', 'docs/.vitepress/**/*.{ts,tsx,mts,cts,vue}'],
      exclude: ['...', 'examples/**'],
    },
    checkers: {
      auto: {
        exclude: ['examples/**/tsconfig.json'],
      },
      tsgo: {
        include: ['smoke/tsconfig.json'],
      },
      'vue-tsc': {
        include: [
          'tsconfig.json',
          'packages/limina/tsconfig.json',
          'packages/migrate/tsconfig.json',
          'docs/tsconfig.json',
          'packages/build-tools/tsconfig.json',
          'packages/gates/tsconfig.json',
          'packages/ecosystem-ci/tsconfig.json',
        ],
      },
    },
  },

  graph: {
    rules: [],
  },

  source: {
    forbidCrossPackageRelativeImports: true,
    knip: {
      workspaces: {
        limina: {
          entry: [
            {
              files: [
                'packages/limina/integration/formal/epoch.mjs',
                'packages/limina/integration/formal/governance.mjs',
                'packages/limina/integration/formal/managed-cache.mjs',
              ],
              reason:
                'The formal replay commands launch these scripts in Node child processes.',
            },
          ],
        },
      },
    },
  },

  proof: {
    allowlist: [],
  },

  package: {
    entries: [
      {
        name: 'limina',
        outDir: 'packages/limina/dist',
        boundary: { environment: 'node' },
      },
      {
        name: 'limina-migrate',
        outDir: 'packages/migrate/dist',
        // CLI-only package: there is no importable TypeScript API for ATTW.
        checks: ['publint', 'boundary'],
        boundary: { environment: 'node' },
      },
    ],
  },

  release: { contentHash: { baselineTag: 'latest', builtinIgnore: true } },

  pipelines: {
    // Framework typecheck runs in the default check after Astro sync.
    typecheck: ['checker:build'],
    format: [checkCommand('prettier', ['--check', '.'])],
    lint: [
      checkCommand('eslint', [
        '.',
        '--concurrency',
        'auto',
        '--config',
        './eslint.config.mjs',
      ]),
    ],
    packages: ['package:check'],
    privacy: [
      checkCommand(process.execPath, ['packages/gates/src/privacy/check.ts']),
    ],
    gates: [
      checkCommand(process.execPath, ['packages/gates/src/commit/staged.ts']),
    ],
    'release-tag': [checkCommand('tsx', ['scripts/release/check-tag-cli.ts'])],
    release: ['release:check'],
  },
});

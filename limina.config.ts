import { defineConfig, type PipelineStep } from 'limina';

function checkCommand(command: string, arguments_: string[]): PipelineStep {
  return { type: 'command', command, args: arguments_ };
}

export default defineConfig({
  regions: {
    scope: { extendNestedPackageScopes: true },
    checkers: {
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
      root: {
        entry: [
          {
            files: ['limina.config.ts', 'scripts/**/*.spec.ts'],
            reason:
              'Limina loads its own config and the tooling test script invokes Node test files directly.',
          },
          {
            files: [
              'scripts/docs/capture-command-transcripts.ts',
              'scripts/docs/export-evals.ts',
              'scripts/docs/export-evals-calibration.ts',
              'scripts/docs/export-evals-supplement.ts',
              'scripts/release/check-tag-cli.ts',
              'scripts/release/publish-approved.ts',
            ],
            reason: 'Maintainers and release jobs run these commands directly.',
          },
        ],
      },
      workspaces: {
        '@limina/evals': {
          entry: [
            {
              files: [
                'packages/evals/src/**/*.spec.ts',
                'packages/evals/src/cli.ts',
                'packages/evals/src/trace-cli.ts',
              ],
              reason: 'Node runs these tests and evaluation commands directly.',
            },
          ],
        },
        '@limina/docs': {
          entry: [
            {
              files: [
                'docs/.vitepress/theme/index.ts',
                'docs/.vitepress/theme/evals-cohorts.spec.ts',
              ],
              reason:
                'VitePress loads the theme and the root tooling tests run the cohort cases.',
            },
          ],
        },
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
    requireAncestorEntry: true,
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
      // Private artifacts are built independently by tsc -p tsconfig.bootstrap.json.
      { name: '@limina/gates', outDir: 'packages/gates/dist', checks: [] },
      {
        name: '@limina/build-tools',
        outDir: 'packages/build-tools/dist',
        checks: [],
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

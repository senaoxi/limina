import { mkdir, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { loadConfig } from '../../config/loader';
import { createSemanticRepairFixture } from './semantic-repair';

const require = createRequire(import.meta.url);

export async function linkPackages(
  root: string,
  entries: readonly (readonly [string, string])[],
) {
  const targetDirectory = path.join(root, 'node_modules');
  await mkdir(targetDirectory, { recursive: true });
  for (const [name, installed] of entries) {
    await symlink(
      path.dirname(require.resolve(`${installed}/package.json`)),
      path.join(targetDirectory, name),
      'junction',
    );
  }
}

export async function createSvelteProducerWorkspace() {
  const fixture = await createSemanticRepairFixture({
    'package.json': JSON.stringify({
      name: 'handoff-workspace',
      private: true,
      type: 'module',
    }),
    'pnpm-workspace.yaml': 'packages:\n  - shared\n  - app\n',
    'limina.config.json': JSON.stringify({
      scope: {
        checkers: {
          tsc: { include: ['shared/tsconfig.json'] },
          'svelte-check': { include: ['app/tsconfig.json'] },
        },
      },
    }),
    'shared/package.json': JSON.stringify({
      name: '@fixture/shared',
      private: true,
      type: 'module',
      exports: './src/index.ts',
    }),
    'shared/src/index.ts': 'export const greet = (name: string) => name;\n',
    'shared/tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022'],
        strict: true,
        types: [],
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src/**/*.ts'],
    }),
    'app/package.json': JSON.stringify({
      name: '@fixture/app',
      private: true,
      type: 'module',
      dependencies: { '@fixture/shared': 'workspace:*' },
      devDependencies: { svelte: '4.0.0', 'svelte-check': '4.0.0' },
    }),
    'app/src/App.svelte':
      '<script lang="ts">import { greet } from "@fixture/shared"; export const msg = greet("hi");</script><p>{msg}</p>\n',
    'app/src/helper.ts': 'export { greet } from "@fixture/shared";\n',
    'app/tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM'],
        strict: true,
        types: [],
        rootDir: '.',
      },
      include: ['src/**/*.ts', 'src/**/*.svelte'],
    }),
  });
  await linkPackages(fixture.path('app'), [
    ['typescript', 'typescript'],
    ['svelte', 'svelte-v4-min'],
    ['svelte-check', 'svelte-check-v4-min'],
    ['svelte2tsx', 'svelte2tsx'],
  ]);
  await mkdir(fixture.path('app', 'node_modules', '@fixture'), {
    recursive: true,
  });
  await symlink(
    fixture.path('shared'),
    fixture.path('app', 'node_modules', '@fixture', 'shared'),
    'junction',
  );
  const config = await loadConfig({
    configPath: fixture.path('limina.config.json'),
  });
  return { fixture, config };
}

import { execFileSync } from 'node:child_process';
import { mkdir, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../../config/loader';
import { createSemanticRepairFixture } from './semantic-repair';

const require = createRequire(import.meta.url);

export function observeConfig(configPath: string) {
  // Observe the real config in the CLI loader environment. Vitest installs
  // a custom loader, which correctly disqualifies its own configuration.
  const loader = new URL('../../config/loader.ts', import.meta.url).href;
  const transfer = new URL(
    '../../preflight/config-observation.ts',
    import.meta.url,
  ).href;
  return execFileSync(process.execPath, [
    '--import',
    pathToFileURL(require.resolve('tsx')).href,
    '--input-type=module',
    '--eval',
    [
      `import { loadConfig } from ${JSON.stringify(loader)};`,
      `import { prepareDaemonConfigTransfer } from ${JSON.stringify(transfer)};`,
      `process.stdout.write(prepareDaemonConfigTransfer(await loadConfig({ configPath: ${JSON.stringify(configPath)} })).payload);`,
    ].join('\n'),
  ]);
}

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

export async function createSvelteProducerWorkspace(vuePlugin?: string) {
  const fixture = await createSemanticRepairFixture({
    'package.json': JSON.stringify({
      name: 'handoff-workspace',
      private: true,
      type: 'module',
    }),
    'pnpm-workspace.yaml': `packages:\n  - shared\n  - app\n${vuePlugin ? '  - widget\n' : ''}`,
    'limina.config.json': JSON.stringify({
      regions: {
        checkers: {
          tsc: { include: ['shared/tsconfig.json'] },
          ...(vuePlugin && {
            'vue-tsc': { include: ['widget/tsconfig.json'] },
          }),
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
    ...(vuePlugin && {
      'widget/package.json': JSON.stringify({
        name: '@fixture/widget',
        type: 'module',
        dependencies: { vue: '*' },
      }),
      'widget/tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          module: 'ESNext',
          moduleResolution: 'Bundler',
          types: [],
          rootDir: 'src',
          outDir: 'dist',
        },
        include: ['src/**/*.ts', 'src/**/*.vue'],
        vueCompilerOptions: { plugins: ['fixture-plugin'] },
      }),
      'widget/src/index.ts': 'export { default as Comp } from "./Comp.vue";',
      'widget/src/Comp.vue': '<template><span /></template>',
      'node_modules/fixture-plugin/package.json': JSON.stringify({
        name: 'fixture-plugin',
        version: '1.0.0',
        main: './plugin.cjs',
      }),
      'node_modules/fixture-plugin/plugin.cjs': vuePlugin,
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
  if (vuePlugin)
    await linkPackages(fixture.root, [
      ['vue-tsc', 'vue-tsc'],
      ['vue', 'vue'],
      ['typescript', 'typescript'],
    ]);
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

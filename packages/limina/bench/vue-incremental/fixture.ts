import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { pnpm, writeJson } from '../cli-benchmark';

const projects = [
  { name: 'core', count: 80, dependencies: [] },
  { name: 'shared', count: 80, dependencies: ['core'] },
  { name: 'app', count: 60, dependencies: ['core', 'shared'] },
] as const;

export const appEdits = {
  'same-edge': 'export { value as directShared } from "@bench/shared";\n',
  edited: 'export { value as directCore } from "@bench/core";\n',
} as const;

function writeSources(
  source: string,
  count: number,
  dependency: string | undefined,
  hasVue: boolean,
): void {
  mkdirSync(source, { recursive: true });
  for (let index_ = 0; index_ < count; index_++) {
    const lines: string[] = [];
    const terms = [String(index_ + 1)];
    if (index_ > 0) {
      lines.push(`import { value as prev } from "./module-${index_ - 1}.js";`);
      terms.push('prev');
    }
    if (dependency) {
      lines.push(`import { value as dep } from "@bench/${dependency}";`);
      terms.push('dep');
    }
    lines.push(`export const value: number = ${terms.join(' + ')};\n`);
    writeFileSync(path.join(source, `module-${index_}.ts`), lines.join('\n'));
  }
  let index = `export { value } from "./module-${count - 1}.js";\n`;
  if (hasVue) {
    for (let index_ = 0; index_ < 16; index_++) {
      writeFileSync(
        path.join(source, `Widget${index_}.vue`),
        `<script setup lang="ts">\nimport { value } from "./module-${index_}.js";\n</script>\n<template><div>{{ value }}</div></template>\n`,
      );
      index += `export { default as Widget${index_} } from "./Widget${index_}.vue";\n`;
    }
  }
  writeFileSync(path.join(source, 'index.ts'), index);
}

export function createFixture(
  work: string,
  repo: string,
): Record<string, string> {
  const links: Record<string, string> = {};
  const versions: Record<string, string> = {};
  for (const name of ['typescript', 'vue', 'vue-tsc']) {
    const directory = realpathSync(
      path.join(repo, 'packages/limina/node_modules', name),
    );
    const manifest = JSON.parse(
      readFileSync(path.join(directory, 'package.json'), 'utf8'),
    ) as { version: string };
    links[name] = `link:${directory.split(path.sep).join('/')}`;
    versions[name] = manifest.version;
  }
  const { packageManager } = JSON.parse(
    readFileSync(path.join(repo, 'package.json'), 'utf8'),
  ) as { packageManager: string };
  writeJson(path.join(work, 'package.json'), {
    name: 'vue-incremental-benchmark',
    private: true,
    type: 'module',
    packageManager,
    devDependencies: links,
  });
  writeFileSync(
    path.join(work, 'pnpm-workspace.yaml'),
    'packages:\n  - packages/*\nautoInstallPeers: false\n',
  );
  writeJson(path.join(work, 'tsconfig.json'), {
    files: [],
    references: projects.map(({ name }) => ({ path: `./packages/${name}` })),
  });
  writeFileSync(
    path.join(work, 'limina.config.mjs'),
    'export default { regions: { checkers: { "vue-tsc": { include: ["packages/app/tsconfig.json"] } }, source: { include: ["...", "packages/app/src/**/*.vue"] } } };\n',
  );

  for (const { name, count, dependencies } of projects) {
    const directory = path.join(work, 'packages', name);
    writeSources(
      path.join(directory, 'src'),
      count,
      dependencies.at(-1),
      name === 'app',
    );
    writeJson(path.join(directory, 'package.json'), {
      name: `@bench/${name}`,
      version: '1.0.0',
      private: true,
      type: 'module',
      exports: { '.': './src/index.ts' },
      dependencies: {
        ...Object.fromEntries(
          dependencies.map((dependency) => [
            `@bench/${dependency}`,
            'workspace:*',
          ]),
        ),
        ...(name === 'app' && { vue: links.vue }),
      },
    });
    writeJson(path.join(directory, 'tsconfig.json'), {
      compilerOptions: {
        composite: true,
        declaration: true,
        strict: true,
        module: 'NodeNext',
        target: 'ES2022',
        rootDir: 'src',
        outDir: 'dist',
        types: [],
        paths: Object.fromEntries(
          dependencies.map((dependency) => [
            `@bench/${dependency}`,
            [`../${dependency}/src/index.ts`],
          ]),
        ),
      },
      include:
        name === 'app' ? ['src/**/*.ts', 'src/**/*.vue'] : ['src/**/*.ts'],
    });
  }
  // Check the running binary directly: an empty offline cache has no pnpm registry metadata.
  assert.equal(
    `pnpm@${pnpm(work, ['--pm-on-fail=ignore', '--version'])}`,
    packageManager,
  );
  pnpm(work, [
    'install',
    '--offline',
    '--ignore-scripts',
    '--pm-on-fail=ignore',
  ]);
  return versions;
}

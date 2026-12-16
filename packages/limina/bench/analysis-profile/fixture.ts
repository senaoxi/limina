import assert from 'node:assert/strict';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { CheckIssueSnapshot } from '../../src/check-reporting/snapshot/types';
import { digest, writeJson } from '../cli-benchmark';

export const cases = [
  'cold',
  'warm',
  'changed',
  'framework',
  'concurrent',
] as const;
export type Scenario = (typeof cases)[number];

export function seed(work: string, scenario: Scenario, modules: string) {
  const isFramework = scenario === 'framework';
  const isConcurrent = scenario === 'concurrent';
  const checker = isFramework ? 'vue-tsc' : 'tsc';
  mkdirSync(path.join(work, 'node_modules'), { recursive: true });
  const dependencies: Record<string, string> = {};
  const tools = isFramework ? ['typescript', 'vue', 'vue-tsc'] : ['typescript'];
  for (const name of tools) {
    const source = realpathSync(path.join(modules, name));
    symlinkSync(source, path.join(work, 'node_modules', name), 'dir');
    dependencies[name] = JSON.parse(
      readFileSync(path.join(source, 'package.json'), 'utf8'),
    ).version;
  }
  const manifest = {
    name: 'profile-benchmark',
    private: true,
    type: 'module',
    packageManager: 'npm@11.6.1',
    devDependencies: dependencies,
  };
  writeJson(path.join(work, 'package.json'), manifest);
  writeJson(path.join(work, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: { '': manifest },
  });
  const sources = isConcurrent
    ? ', "source": {"include": ["a/src/**/*.ts", "b/src/**/*.ts"]}'
    : '';
  const concurrency = isConcurrent ? ', "concurrency": {"tasks": 4}' : '';
  writeFileSync(
    path.join(work, 'limina.config.mjs'),
    `export default {"regions": {"checkers": {"${checker}": {"include": ["tsconfig.json"]}}${sources}}, "pipelines": {"probe": ["graph:prepare", "graph:check"]}${concurrency}};\n`,
  );
  if (isConcurrent) {
    const bin = path.join(work, 'node_modules/.bin');
    mkdirSync(bin);
    if (process.platform === 'win32')
      writeFileSync(
        path.join(bin, 'tsc.cmd'),
        '@node "%~dp0..\\typescript\\bin\\tsc" %*\r\n',
      );
    else
      symlinkSync(
        realpathSync(path.join(modules, 'typescript/bin/tsc')),
        path.join(bin, 'tsc'),
      );
  }
  const project = {
    compilerOptions: {
      composite: true,
      declaration: true,
      types: [],
      ...(!isConcurrent && { noLib: true }),
      module: 'NodeNext',
      outDir: 'dist',
      ...(isConcurrent && { lib: ['es5'], skipDefaultLibCheck: true }),
    },
    include: ['src/**/*'],
  };
  if (isFramework) {
    writeJson(path.join(work, 'tsconfig.json'), project);
    mkdirSync(path.join(work, 'src'));
    writeFileSync(path.join(work, 'src/lib.ts'), 'export const value = 1;\n');
    writeFileSync(
      path.join(work, 'src/App.vue'),
      '<script setup lang="ts">import { value } from "./lib.js"</script>\n<template>{{ value }}</template>\n',
    );
  } else {
    writeJson(path.join(work, 'tsconfig.json'), {
      files: [],
      references: [{ path: './a' }, { path: './b' }],
    });
    for (const leaf of ['a', 'b']) {
      mkdirSync(path.join(work, leaf, 'src'), { recursive: true });
      writeJson(path.join(work, leaf, 'tsconfig.json'), project);
    }
    writeFileSync(
      path.join(work, 'a/src/main.ts'),
      "export { value } from '../../b/src/main.js';\n",
    );
    writeFileSync(
      path.join(work, 'b/src/main.ts'),
      'export const value = 1;\n',
    );
  }
}

export function editSeed(work: string, scenario: Scenario) {
  if (scenario === 'changed') {
    const file = path.join(work, 'b/tsconfig.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.compilerOptions.strict = true;
    writeJson(file, config);
  } else if (scenario === 'framework') {
    const file = path.join(work, 'src/App.vue');
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace('{{ value }}', '{{ value + 1 }}'),
    );
  }
}

export function checkedWork(work: string, scenario: Scenario) {
  const cache = path.join(work, '.limina');
  const check = JSON.parse(
    readFileSync(path.join(cache, 'check/last-run.json'), 'utf8'),
  ) as CheckIssueSnapshot;
  assert.ok(
    check.status === 'completed' && check.run?.result === 'passed',
    'the CLI did not publish a successful check',
  );
  const { tasks } = check.run;
  assert.ok(
    tasks.some(
      (t) =>
        t.label === 'graph:check' &&
        t.state === 'passed' &&
        t.checksPassed === t.checksTotal &&
        (t.checksTotal ?? 0) > 0,
    ),
    'graph:check did not pass any checks',
  );
  if (scenario === 'concurrent') {
    const bounds = ['graph:check', 'proof:check'].map((label) => {
      const task = tasks.find((t) => t.label === label && t.state === 'passed');
      assert.ok(
        task?.startedAt && task.completedAt,
        'concurrent graph/proof tasks did not pass',
      );
      return {
        start: Date.parse(task.startedAt),
        end: Date.parse(task.completedAt),
      };
    });
    assert.ok(
      Math.max(...bounds.map((b) => b.start)) <
        Math.min(...bounds.map((b) => b.end)),
      'scheduler did not overlap the graph and proof tasks',
    );
  }
  const root = path.join(cache, 'tsconfig');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
    (p) => p.endsWith('.json'),
  );
  const portable = (file: string) => file.split(path.sep).join('/');
  const references = Object.fromEntries(
    files.map((file) => {
      const config = JSON.parse(
        readFileSync(path.join(root, file), 'utf8'),
      ) as { references?: { path: string }[] };
      return [portable(file), (config.references ?? []).map((r) => r.path)];
    }),
  );
  assert.deepEqual(
    references,
    scenario === 'framework'
      ? {
          'checkers/vue-tsc/projects/tsconfig.dts.json': [],
          'checkers/vue-tsc/tsconfig.build.json': [
            './projects/tsconfig.dts.json',
          ],
        }
      : {
          'checkers/tsc/projects/a/tsconfig.dts.json': [
            '../b/tsconfig.dts.json',
          ],
          'checkers/tsc/projects/b/tsconfig.dts.json': [],
          'checkers/tsc/solutions/tsconfig.build.json': [
            '../projects/a/tsconfig.dts.json',
            '../projects/b/tsconfig.dts.json',
          ],
          'checkers/tsc/tsconfig.build.json': [
            './projects/a/tsconfig.dts.json',
            './projects/b/tsconfig.dts.json',
          ],
        },
    'unexpected generated graph references',
  );
  assert.ok(
    readdirSync(cache, { recursive: true, encoding: 'utf8' }).some(
      (file) => path.basename(file) === 'index.liminainfo',
    ),
    'missing analysis snapshot',
  );
  return {
    tasks: tasks.map((t) => [
      t.label,
      t.state,
      t.checksPassed ?? null,
      t.checksTotal ?? null,
    ]),
    graphFiles: Object.fromEntries(
      files.map((file) => [
        portable(path.relative(work, path.join(root, file))),
        digest(path.join(root, file)),
      ]),
    ),
  };
}

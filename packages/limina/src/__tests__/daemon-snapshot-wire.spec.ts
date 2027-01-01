import { deserialize, serialize } from 'node:v8';
import { expect, it } from 'vitest';
import {
  graphExecutionInputScope,
  graphSourceExecutionPaths,
} from '../core/analysis-cache/execution-inputs';
import {
  rehydrateArtifactPlan,
  serializeArtifactPlan,
  serializePreparedGraph,
} from '../daemon/compute-snapshot';
import { projectSnapshot, restoreSnapshot } from '../daemon/snapshot-wire';
import {
  ArtifactNamespaceContainmentError,
  createLiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import {
  bindVirtualFileSources,
  copyVirtualFiles,
} from '../domain/artifacts/virtual-files';
import { createEmptyFixtureArtifactPlan } from './helpers/artifact-plan';
import { tsConfig, withFixture } from './helpers/generated-graph-fixture';

it('keeps each serialized source selection equal to its own execution scope', async () => {
  await withFixture(
    {
      'packages/a/tsconfig.json': tsConfig(['index.ts'], { noLib: true }),
      'packages/a/index.ts': 'export const a = 1;',
      'packages/b/tsconfig.json': tsConfig(['other.ts'], { noLib: true }),
      'packages/b/other.ts': 'export const b = 2;',
    },
    async (fixture) => {
      const graph = await fixture.prepare();
      const configs = ['a', 'b'].map((name) =>
        fixture.path('packages', name, 'tsconfig.json'),
      );
      const expected = new Map<string, readonly string[]>();
      for (const config of configs) {
        const scope = graphExecutionInputScope(
          graph,
          new Set([config]),
          new Set(),
        );
        expected.set(config, [...scope.paths]);
      }
      expect(
        serializePreparedGraph(graph).executionInputData.bySourceConfig,
      ).toStrictEqual(expected);
      expect(() =>
        graphSourceExecutionPaths(
          graph,
          new Set([...configs, fixture.path('missing.json')]),
        ),
      ).toThrow(/Unobserved execution config/);
      const reversed = new Set(configs.toReversed());
      const paths = graphSourceExecutionPaths(graph, reversed);
      expect([...paths]).toStrictEqual([...expected].toReversed());
    },
  );
});

it('keeps generated content and ordered execution inputs local to one preparation', async () => {
  await withFixture(
    {
      'packages/a/tsconfig.json': tsConfig(['index.ts'], { noLib: true }),
      'packages/a/index.ts': 'export const value = 1;',
    },
    async (fixture) => {
      const graph = serializePreparedGraph(await fixture.prepare());
      const small = {
        kind: 'prepared' as const,
        id: 'first',
        response: { generation: 0, snapshotId: 'original', graph },
      };
      expect(projectSnapshot(small)).toBe(small);
      const generatedFiles = copyVirtualFiles(graph.generatedFiles);
      const byGeneratedConfig = new Map(
        graph.executionInputData.byGeneratedConfig,
      );
      const shared = Array.from({ length: 32 }, (_, index) =>
        fixture.path('packages/a', `file-${index}.ts`),
      );
      const inputs = new Map(graph.executionInputData.byGeneratedConfig);
      for (let index = 0; index < 16; index++) {
        const config = fixture.path('.limina', `project-${index}.json`);
        inputs.set(config, {
          paths: [...shared, config],
          stagedFiles: [config],
          vuePaths: shared.toReversed(),
        });
      }
      const repeated = {
        ...small,
        response: {
          ...small.response,
          graph: {
            ...graph,
            executionInputData: {
              ...graph.executionInputData,
              byGeneratedConfig: inputs,
            },
          },
        },
      };
      const encoded = serialize(projectSnapshot(repeated));
      expect(encoded.length).toBeLessThan(serialize(repeated).length);
      expect(restoreSnapshot(deserialize(encoded))).toStrictEqual(
        deserialize(serialize(repeated)),
      );
      for (let index = 0; index < 256; index++) {
        const path = fixture.path('.limina', `generated-${index}.json`);
        generatedFiles.set(path, '{}');
        byGeneratedConfig.set(path, {
          paths: [...shared, path],
          stagedFiles: [path],
          vuePaths: shared.toReversed(),
        });
      }
      const message = {
        ...small,
        response: {
          ...small.response,
          graph: {
            ...graph,
            generatedFiles,
            executionInputData: {
              ...graph.executionInputData,
              byGeneratedConfig,
            },
          },
        },
      };
      const projected = projectSnapshot(message);
      if (!('indexed' in projected))
        throw new Error('Expected a projected graph.');
      const bytes = serialize(projected);
      expect(bytes.length).toBeLessThan(serialize(message).length);
      expect(restoreSnapshot(deserialize(bytes))).toStrictEqual(
        deserialize(serialize(message)),
      );
      const stale = {
        ...projected,
        response: { ...projected.response, snapshotId: 'next' },
      };
      expect(() => restoreSnapshot(stale)).toThrow(/projection/);
      const corrupted = Buffer.from(projected.indexed);
      corrupted[0] = corrupted[0]! ^ 1;
      expect(() =>
        restoreSnapshot({ ...projected, indexed: corrupted }),
      ).toThrow(/projection/);
      const [first] = generatedFiles.keys();
      generatedFiles.set(first!, 'a different file');
      const next = {
        ...message,
        kind: 'consumer-prepared' as const,
        id: 'second',
      };
      const nextBytes = serialize(projectSnapshot(next));
      expect(restoreSnapshot(deserialize(nextBytes))).toStrictEqual(
        deserialize(serialize(next)),
      );

      const lazy = {
        read(): never {
          throw new Error('Unexpected lazy manifest read.');
        },
      };
      bindVirtualFileSources(generatedFiles, new Map([[first!, lazy]]));
      const remote = {
        ...next,
        response: {
          ...next.response,
          graph: {
            ...next.response.graph,
            artifactPlan: {
              ...graph.artifactPlan,
              changes: [],
              remote: true as const,
            },
          },
        },
      };
      const remoteBytes = serialize(projectSnapshot(remote));
      expect(restoreSnapshot(deserialize(remoteBytes))).toStrictEqual(
        deserialize(serialize(remote)),
      );
    },
  );
});

it('interns shared source, framework, and staged execution paths while rejecting malformed prefix tables', async () => {
  await withFixture(
    {
      'packages/a/tsconfig.json': tsConfig(['index.ts'], { noLib: true }),
      'packages/a/index.ts': 'export const value = 1;',
    },
    async (fixture) => {
      const graph = serializePreparedGraph(await fixture.prepare());
      const sharedTopology = Array.from({ length: 64 }, (_, index) =>
        fixture.path('packages', `pkg-${index}`, 'package.json'),
      );
      const bySourceConfig = new Map<string, readonly string[]>();
      const frameworkBySourceConfig = new Map<string, readonly string[]>();
      const byGeneratedConfig = new Map(
        graph.executionInputData.byGeneratedConfig,
      );
      for (let index = 0; index < 32; index++) {
        const sourceConfig = fixture.path(
          'packages',
          `pkg-${index}`,
          'tsconfig.json',
        );
        const generatedConfig = fixture.path(
          '.limina',
          `gen-${index}`,
          'tsconfig.dts.json',
        );
        bySourceConfig.set(
          sourceConfig,
          index % 2 === 0
            ? sharedTopology
            : [
                ...sharedTopology,
                fixture.path('packages', `pkg-${index}`, 'src', 'index.ts'),
              ],
        );
        frameworkBySourceConfig.set(sourceConfig, [
          ...sharedTopology.slice(0, 16),
          fixture.path('packages', `pkg-${index}`, 'src', 'App.vue'),
        ]);
        byGeneratedConfig.set(generatedConfig, {
          paths: [...sharedTopology.slice(0, 16), generatedConfig],
          stagedFiles: [...sharedTopology.slice(0, 8), generatedConfig],
          vuePaths: [],
        });
      }
      const message = {
        kind: 'prepared' as const,
        id: 'prefix-test',
        response: {
          generation: 1,
          snapshotId: 'snap-prefix',
          graph: {
            ...graph,
            executionInputData: {
              ...graph.executionInputData,
              byGeneratedConfig,
              bySourceConfig,
              frameworkBySourceConfig,
            },
          },
        },
      };
      const projected = projectSnapshot(message);
      if (!('indexed' in projected)) {
        throw new Error(
          'Expected projected snapshot for repeated source paths.',
        );
      }
      const encoded = serialize(projected);
      const raw = serialize(message);
      expect(encoded.length).toBeLessThan(Math.floor(raw.length / 4));
      const restored = restoreSnapshot(deserialize(encoded));
      expect(restored).toStrictEqual(deserialize(raw));
    },
  );
});

it('rejects unsafe ownership segments before normalizing a daemon plan', () => {
  const namespace = createLiminaArtifactNamespace({
    generation: 0,
    rootDir: process.cwd(),
  });
  const plan = serializeArtifactPlan(createEmptyFixtureArtifactPlan(namespace));
  const restore = (path: string) =>
    rehydrateArtifactPlan(namespace, { ...plan, baseOwnedPaths: [path] });
  expect(restore('目录/.state/list.json').baseOwnedPaths).toEqual([
    '目录/.state/list.json',
  ]);
  for (const path of [
    '',
    '/a',
    'a/',
    'a//b',
    'a/./b',
    'a/../b',
    '../a',
    'a\\b',
  ]) {
    expect(() => restore(path)).toThrow(ArtifactNamespaceContainmentError);
  }
});

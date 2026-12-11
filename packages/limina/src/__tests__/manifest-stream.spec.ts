import { CheckerProjectConfigCache } from '#checkers';
import { workflowMode } from '#utils/workflow-mode';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  copyGeneratedFiles,
  stageGeneratedByteSource,
} from '../core/build-graph/artifact-writer';
import type { CheckerOwnershipPlan } from '../core/build-graph/checker-ownership-types';
import { assertGeneratedManifestBinding } from '../core/build-graph/generated-manifest-binding';
import { mergeManifestEdges } from '../core/build-graph/manifest-edge-merge';
import {
  type ManifestConsumerBindings,
  type ManifestFields,
  prepareManifestByteSource,
} from '../core/build-graph/manifest-stream';
import {
  CorruptMaterializationStateError,
  getMaterializationMarkerPath,
  readMaterializationStateSnapshot,
} from '../core/build-graph/materialization-state';
import { materializeGeneratedArtifactPlan } from '../core/build-graph/materializer';
import {
  prepareGeneratedTsconfigGraph,
  prepareProducerBuildPlan,
} from '../core/build-graph/prepare';
import type {
  GeneratedDependencyEdge,
  GeneratedGraphWriteContext,
  GeneratedTsconfigGraphManifest,
} from '../core/build-graph/types';
import { configInputIdentity } from '../core/tsconfig/input-identity';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import {
  EvidenceBudgetError,
  reserveEvidenceBytes,
} from '../utils/evidence-budget';
import { createFixtureArtifactPlan } from './helpers/artifact-plan';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';

async function fixture() {
  const directory = await mkdtemp(
    path.join(tmpdir(), 'limina-manifest-stream-'),
  );
  const root = await realpath(directory);
  const at = createFixturePathResolver(root);
  const fromConfig = 'src/tsconfig.json';
  const toConfig = 'lib/tsconfig.json';
  const ownershipPlan: CheckerOwnershipPlan = {
    dependencyFacts: [],
    solutions: new Map(),
    sourceConfigPathsByEntry: new Map(),
    typeConfigs: new Map(
      [fromConfig, toConfig].map((config) => [
        at(config),
        {
          configPath: at(config),
          evidence: [],
          finalOwner: 'tsc',
          kind: 'type',
          localOwner: { kind: 'resolved', checker: 'tsc' },
          semanticAuthority: { kind: 'pending', baseline: 'typescript' },
        },
      ]),
    ),
  };
  const fields: ManifestFields = {
    version: 7,
    purpose: 'complete',
    generatedBy: 'limina',
    checkers: {},
    knip: { diagnostics: [], packages: [] },
    ownedArtifacts: ['manifest.json'],
    ownership: {
      configs: [toConfig, fromConfig].map((config) => ({
        config,
        owner: 'tsc',
        role: 'type',
      })),
      solutions: [],
    },
    targets: { build: [], framework: [] },
  };
  const edge = (
    index: number,
    specifier = 'import',
  ): GeneratedDependencyEdge => ({
    kind: 'declaration-provider',
    fromChecker: 'tsc',
    fromConfigPath: at(fromConfig),
    toChecker: 'tsc',
    toConfigPath: at(toConfig),
    file: 'src/file.ts:1:1',
    importedSpecifier: specifier,
    resolvedFilePath: at(`lib/字-${index}.ts`),
    cacheReuse: 'reusable',
  });
  return {
    at,
    root,
    edge,
    fields,
    ownershipPlan,
    fromConfig,
    toConfig,
    stage: (
      edges: readonly GeneratedDependencyEdge[],
      consumerView?: ManifestConsumerBindings,
      view?: GeneratedTsconfigGraphManifest,
    ) =>
      prepareManifestByteSource({
        edges,
        fields,
        ownedArtifacts: ['manifest.json'],
        ownershipPlan,
        root,
        consumerView,
        view,
      }),
    cleanup: () => rm(root, { force: true, recursive: true }),
  };
}

function oldEdge(index: number) {
  return {
    file: 'src/file.ts:1:1',
    fromChecker: 'tsc',
    fromConfig: 'src/tsconfig.json',
    importedSpecifier: 'import',
    kind: 'declaration-provider',
    resolvedFile: `lib/字-${index}.ts`,
    toChecker: 'tsc',
    toConfig: 'lib/tsconfig.json',
    cacheReuse: 'reusable',
  };
}

function oldManifest(
  fields: ManifestFields,
  dependencyEdges: ReturnType<typeof oldEdge>[],
): string {
  return `${JSON.stringify({ ...fields, dependencyEdges }, null, 2)}\n`;
}

async function incumbentFixture() {
  const f = await fixture();
  const namespace = createLiminaArtifactNamespace({
    rootDir: f.root,
    generation: 0,
  });
  await mkdir(namespace.rootDir);
  return { ...f, namespace, manifest: f.at('.limina', 'manifest.json') };
}

function holdDecodeHeadroom(bytes: number) {
  const usage = channel('limina:evidence-budget');
  let available = 0;
  const observe = (event: unknown) => {
    const state = event as {
      memoryLimit: number;
      treeLimit: number;
      memory: number;
      process: number;
    };
    available =
      Math.min(state.memoryLimit, state.treeLimit - state.process) -
      state.memory;
  };
  usage.subscribe(observe);
  try {
    const pressure = reserveEvidenceBytes('decode', 0);
    pressure.resize(available - bytes);
    return pressure;
  } finally {
    usage.unsubscribe(observe);
  }
}

describe('incumbent v7 manifest without a separate ledger', () => {
  it.runIf(workflowMode() === 'active')(
    'reads a large old edge inventory under a small decode budget and preserves the byte revision',
    async () => {
      const f = await incumbentFixture();
      const pressure = holdDecodeHeadroom(2 * 1024 * 1024);
      try {
        const raw = oldManifest(
          {
            ...f.fields,
            ownedArtifacts: ['manifest.json', 'generated.json', 'missing.json'],
          },
          Array.from({ length: 16_000 }, (_, index) => oldEdge(index)),
        );
        const generated = '{"files":[]}\n';
        await writeFile(f.manifest, raw);
        await writeFile(f.at('.limina', 'generated.json'), generated);
        const revision = createHash('sha256')
          .update('generated.json\0')
          .update(generated)
          .update('\0manifest.json\0')
          .update(raw)
          .update('\0missing.json\0missing\0')
          .digest('hex');
        await expect(
          readMaterializationStateSnapshot(f.namespace),
        ).resolves.toEqual({
          ownedPaths: ['generated.json', 'manifest.json', 'missing.json'],
          revision,
        });
      } finally {
        pressure.release();
        await f.cleanup();
      }
    },
  );

  it.runIf(workflowMode() === 'active')(
    'freezes producer incumbent bytes across complete publication while rejecting live materialization drift',
    async () => {
      const f = await incumbentFixture();
      try {
        await writeFile(
          f.at('package.json'),
          '{"name":"producer-manifest","private":true,"type":"module"}',
        );
        await writeFile(
          f.at('tsconfig.json'),
          '{"compilerOptions":{"composite":true,"types":[]},"files":["input.ts"]}',
        );
        await writeFile(f.at('input.ts'), 'export const input = 1;');
        const config = withFixtureGovernanceRoot({
          rootDir: f.root,
          configPath: f.at('limina.config.mjs'),
          scope: { checkers: { tsc: { include: ['tsconfig.json'] } } },
        });
        const original = oldManifest(
          f.fields,
          Array.from({ length: 500 }, (_, index) => oldEdge(index)),
        );
        await writeFile(f.manifest, original);
        const prepare = () =>
          prepareProducerBuildPlan(config, { artifactNamespace: f.namespace });
        const first = await prepare();
        await materializeGeneratedArtifactPlan(f.namespace, first.artifactPlan);
        expect(await readFile(f.manifest, 'utf8')).toBe(original);
        const complete = await prepareGeneratedTsconfigGraph(config, {
          artifactNamespace: f.namespace,
        });
        await materializeGeneratedArtifactPlan(
          f.namespace,
          complete.artifactPlan,
        );
        expect(await readFile(f.manifest, 'utf8')).not.toBe(original);
        expect(first.generatedFiles.get(f.manifest)).toBe(original);
        const preserved = first.artifactPlan.changes.find(
          (entry) =>
            entry.status !== 'delete' && entry.artifact.path === f.manifest,
        );
        expect(preserved).toMatchObject({ artifact: { content: original } });
        const pending = await prepare();
        const changed = oldManifest(f.fields, [oldEdge(1)]);
        await expect(
          materializeGeneratedArtifactPlan(f.namespace, pending.artifactPlan, {
            afterPlanSafetyValidation: () => writeFile(f.manifest, changed),
          }),
        ).rejects.toThrow(
          'Incumbent generated manifest changed before the producer handoff.',
        );
        expect(await readFile(f.manifest, 'utf8')).toBe(changed);
        await expect(
          readFile(getMaterializationMarkerPath(f.namespace), 'utf8'),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await f.cleanup();
      }
    },
  );

  it('accepts older compact and mixed wrapped ownership formats', async () => {
    const f = await incumbentFixture();
    const pressure =
      workflowMode() === 'active' ? holdDecodeHeadroom(128 * 1024) : undefined;
    try {
      const fields = JSON.stringify(f.fields, null, 2);
      for (const raw of [
        '{"version": 6, "generatedBy": "limina",\n "ownedArtifacts": ["manifest.json"]}',
        '{"version": 7, "generatedBy": "limina",\n "ownedArtifacts": ["manifest.json"]}',
      ]) {
        await writeFile(f.manifest, raw);
        const snapshot = await readMaterializationStateSnapshot(f.namespace);
        expect(snapshot.ownedPaths).toEqual(['manifest.json']);
      }
      await writeFile(
        f.manifest,
        `${fields.slice(0, -2)},\n  "dependencyEdges": ${JSON.stringify([oldEdge(0)])}\n}\n`,
      );
      const wrapped = await readMaterializationStateSnapshot(f.namespace);
      expect(wrapped.ownedPaths).toEqual(['manifest.json']);
    } finally {
      pressure?.release();
      await f.cleanup();
    }
  });

  it.runIf(workflowMode() === 'active')(
    'refuses trailing data and missing v7 fields before exposing the ownership set',
    async () => {
      const f = await incumbentFixture();
      try {
        const baseline = oldManifest(f.fields, [oldEdge(0)]);
        const missingTargets = {
          ...f.fields,
          targets: undefined,
          dependencyEdges: [oldEdge(0)],
        };
        const missingRelation = JSON.stringify(f.fields, null, 2);
        const malformed = [
          `${baseline}{}\n`,
          `${JSON.stringify(missingTargets, null, 2)}\n`,
          `${missingRelation}\n`,
          baseline.replace('"file": "src/file.ts:1:1",', ''),
        ];
        for (const raw of malformed) {
          await writeFile(f.manifest, raw);
          await expect(
            readMaterializationStateSnapshot(f.namespace),
          ).rejects.toThrow(CorruptMaterializationStateError);
        }
      } finally {
        await f.cleanup();
      }
    },
  );
});

describe('generated v7 manifest stream', () => {
  it('keeps six-key ties in original order across oversized pages and a final append', async () => {
    const f = await fixture();
    try {
      const edges = Array.from({ length: 5000 }, (_, index) =>
        f.edge(5000 - index, index % 2 === 0 ? 'tie' : 'later'),
      );
      edges.reverse();
      edges.push(f.edge(1, 'tie'));
      const dependencyEdges = [
        ...edges.filter((edge) => edge.importedSpecifier === 'later'),
        ...edges.filter((edge) => edge.importedSpecifier === 'tie'),
      ].map((edge) => ({
        file: 'src/file.ts:1:1',
        fromChecker: 'tsc',
        fromConfig: f.fromConfig,
        importedSpecifier: edge.importedSpecifier,
        kind: 'declaration-provider',
        resolvedFile: `lib/${path.basename(edge.resolvedFilePath)}`,
        toChecker: 'tsc',
        toConfig: f.toConfig,
        cacheReuse: 'reusable',
      }));
      mergeManifestEdges(edges);
      const { source } = f.stage(edges);
      const expected = `${JSON.stringify({ ...f.fields, dependencyEdges }, null, 2)}\n`;
      const actual = [...source.chunks()].join('');
      expect(actual).toBe(expected);
      const bytes = Buffer.from(actual);
      const cut = bytes.indexOf(Buffer.from('字')) + 1;
      expect(() =>
        source.verify([bytes.subarray(0, cut), bytes.subarray(cut)]),
      ).not.toThrow();
    } finally {
      await f.cleanup();
    }
  });

  it('streams declaration mirrors without changing their receipt and insertion order', async () => {
    const f = await fixture();
    try {
      const names = Array.from(
        { length: 1000 },
        (_, index) => `decl-${1000 - index}.d.ts`,
      );
      const bindings = new Map(
        names.map((name) => [
          f.at('mirrors', name),
          {
            checker: 'tsc',
            sourceConfig: f.at(f.fromConfig),
            generatedConfig: f.at('.limina', 'declaration.json'),
            sourceFile: f.at('src', name),
            outputFile: f.at('out', name),
            mirrorFile: f.at('mirrors', name),
            content: 'export {}',
            contentIdentity: 'test-content',
          },
        ]),
      );
      const { source } = f.stage([], {
        bindings,
        receiptIdentity: 'observed-receipt',
      });
      const expected = {
        ...f.fields,
        dependencyEdges: [],
        declarationBindings: names.map((name) => ({
          sourceConfig: f.fromConfig,
          sourceFile: `src/${name}`,
          outputFile: `out/${name}`,
          mirrorFile: `mirrors/${name}`,
          contentIdentity: 'test-content',
          receipt: 'observed-receipt',
        })),
      };
      const actual = [...source.chunks()].join('');
      expect(actual).toBe(`${JSON.stringify(expected, null, 2)}\n`);
      expect(() =>
        source.verify([
          actual.replace('"observed-receipt"', '"changed-receipt"'),
        ]),
      ).toThrow(/declaration mirror identity/);
    } finally {
      await f.cleanup();
    }
  });

  it('rejects independently changed version, owned paths, endpoints, and edge counts', async () => {
    const f = await fixture();
    try {
      const { source } = f.stage([f.edge(1)]);
      const bytes = [...source.chunks()].join('');
      const value = JSON.parse(bytes);
      for (const [changed, message] of [
        [{ ...value, version: 6 }, /version/],
        [{ ...value, ownedArtifacts: [] }, /ownedArtifacts/],
        [
          {
            ...value,
            dependencyEdges: [
              { ...value.dependencyEdges[0], toChecker: 'astro' },
            ],
          },
          /endpoint/,
        ],
        [{ ...value, dependencyEdges: [] }, /count/],
      ] as const) {
        expect(() =>
          source.verify([`${JSON.stringify(changed, null, 2)}\n`]),
        ).toThrow(message);
      }
      expect(() =>
        source.verify([
          bytes.replace('"fromChecker": "tsc"', '"fromChecker":   "tsc"'),
        ]),
      ).toThrow(/staged stream binding/);
    } finally {
      await f.cleanup();
    }
  });

  it('keys staged virtual files from their sealed digest while preserving live map inputs', async () => {
    const f = await incumbentFixture();
    try {
      const configPath = f.at('tsconfig.json');
      const otherPath = f.at('other.json');
      const config = '{"files":[]}';
      await writeFile(configPath, config);
      let reads = 0;
      const prepare = async (edge: GeneratedDependencyEdge) => {
        const sourceEdges = [edge];
        const staged = f.stage(sourceEdges);
        const context: GeneratedGraphWriteContext = {
          changed: false,
          changes: [],
          expectedFiles: new Set(),
          files: new Map([
            [configPath, config],
            [otherPath, 'original'],
          ]),
          rootDir: f.root,
        };
        stageGeneratedByteSource({
          context,
          filePath: f.manifest,
          digest: staged.digest,
          source: {
            verify: staged.source.verify,
            chunks() {
              reads++;
              return staged.source.chunks();
            },
          },
        });
        const plan = await createFixtureArtifactPlan(
          f.namespace,
          context.changes,
          [f.manifest],
        );
        return {
          digest: staged.digest,
          sourceEdges,
          plan,
          files: copyGeneratedFiles(context.files, plan),
        };
      };
      const original = await prepare(f.edge(0));
      const sameBytes = await prepare(f.edge(0));
      const replacement = await prepare(f.edge(1));
      const cache = new CheckerProjectConfigCache();
      const key = (
        virtualFiles: ReadonlyMap<string, string>,
        selectedConfig = configPath,
      ) =>
        cache.key({
          checkerPresets: ['tsc'],
          configPath: selectedConfig,
          extensions: ['.ts'],
          generation: 0,
          projectRootDir: f.root,
          virtualFiles,
        });
      const baselineReads = reads;
      const initial = key(original.files);
      expect(key(original.files)).toBe(initial);
      expect(key(sameBytes.files)).toBe(initial);
      expect(key(replacement.files)).not.toBe(initial);
      key(original.files, f.manifest);
      const copied = copyGeneratedFiles(original.files);
      expect(key(copied)).toBe(initial);
      copied.set(otherPath, 'changed');
      expect(key(copied)).not.toBe(initial);
      copied.set(otherPath, 'original');
      expect(key(copied)).toBe(initial);
      expect(reads).toBe(baselineReads);

      copied.set(f.manifest, original.digest);
      const overwritten = key(copied);
      expect(overwritten).not.toBe(initial);
      const inherited = copyGeneratedFiles(copied, original.plan);
      expect(key(inherited)).toBe(overwritten);
      inherited.delete(f.manifest);
      expect(key(inherited)).not.toBe(overwritten);
      const cleared = copyGeneratedFiles(original.files);
      cleared.clear();
      expect(key(cleared)).toBe(key(new Map()));
      expect(reads).toBe(baselineReads);

      const ordinary = new Map([
        [configPath, config],
        [otherPath, original.digest],
      ]);
      const reordered = new Map([...ordinary].toReversed());
      expect(key(ordinary)).toBe(key(reordered));
      ordinary.set(otherPath, '\u{D800}');
      const surrogate = key(ordinary);
      ordinary.set(otherPath, '\u{FFFD}');
      expect(key(ordinary)).not.toBe(surrogate);
      expect(reads).toBe(baselineReads);

      expect(configInputIdentity(original.files)).toBe(
        configInputIdentity(sameBytes.files),
      );
      expect(configInputIdentity(original.files)).not.toBe(
        configInputIdentity(replacement.files),
      );
      expect(configInputIdentity(original.files)).not.toBe(
        configInputIdentity(inherited),
      );
      expect(reads).toBe(baselineReads);

      const direct = original.files.get(f.manifest);
      expect(createHash('sha256').update(direct!).digest('hex')).toBe(
        original.digest,
      );
      expect(reads).toBe(baselineReads + 1);
      original.sourceEdges[0] = f.edge(99);
      expect(() => original.files.get(f.manifest)).toThrow(
        /staged stream binding/,
      );
    } finally {
      await f.cleanup();
    }
  });

  it('charges a direct manifest read for the entire accumulated decoded text', async () => {
    const f = await incumbentFixture();
    try {
      const staged = f.stage(
        Array.from({ length: 5000 }, (_, index) => f.edge(index)),
      );
      const context: GeneratedGraphWriteContext = {
        changes: [],
        changed: false,
        expectedFiles: new Set(),
        files: new Map(),
        rootDir: f.root,
      };
      stageGeneratedByteSource({
        ...staged,
        context,
        filePath: f.manifest,
      });
      const plan = await createFixtureArtifactPlan(
        f.namespace,
        context.changes,
        [f.manifest],
      );
      const files = copyGeneratedFiles(context.files, plan);
      const pressure = holdDecodeHeadroom(2 * 1024 * 1024);
      try {
        expect(() => files.get(f.manifest)).toThrow(EvidenceBudgetError);
      } finally {
        pressure.release();
      }
      const bytes = files.get(f.manifest)!;
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(
        staged.digest,
      );
    } finally {
      await f.cleanup();
    }
  });

  it('binds copied manifest sections even when the staged source is unchanged', async () => {
    const f = await incumbentFixture();
    try {
      const edges = [f.edge(0), f.edge(1)];
      const dependencyEdges: GeneratedTsconfigGraphManifest['dependencyEdges'] =
        [
          {
            ...oldEdge(0),
            kind: 'declaration-provider',
            cacheReuse: 'reusable',
          },
          {
            ...oldEdge(1),
            kind: 'declaration-provider',
            cacheReuse: 'reusable',
          },
        ];
      const manifest: GeneratedTsconfigGraphManifest = {
        ...f.fields,
        get dependencyEdges(): GeneratedTsconfigGraphManifest['dependencyEdges'] {
          throw new Error(
            'The native manifest view should stream its edge projection.',
          );
        },
      };
      const { source } = f.stage(edges, undefined, manifest);
      const artifactPlan = await createFixtureArtifactPlan(
        f.namespace,
        [
          {
            status: 'create',
            artifact: {
              kind: 'generated-manifest',
              origin: { domain: 'test' },
              path: f.manifest,
              content: '',
              byteSource: source,
            },
          },
        ],
        [f.manifest],
      );
      const graph = {
        manifest,
        manifestPath: f.manifest,
        artifactPlan,
        dependencyEdges: edges,
        ownershipPlan: f.ownershipPlan,
        checkerEntries: new Map(),
        configToOutputBuild: new Map(),
        dtsToSource: new Map(),
        governedSources: new Map(),
        sourceToBuild: new Map(),
        sourceToDts: new Map(),
      };
      const copy = { ...f.fields, dependencyEdges };
      const check = (candidate: GeneratedTsconfigGraphManifest) =>
        assertGeneratedManifestBinding(
          { ...graph, manifest: candidate },
          f.root,
        );
      expect(() => check(manifest)).not.toThrow();
      expect(() => check(copy)).not.toThrow();
      for (const changed of [
        dependencyEdges.toReversed(),
        dependencyEdges.slice(1),
        [...dependencyEdges, ...dependencyEdges],
      ])
        expect(() => check({ ...copy, dependencyEdges: changed })).toThrow(
          'Manifest dependencyEdges differ from current source and execution projections.',
        );
      const corruptions: [Partial<GeneratedTsconfigGraphManifest>, RegExp][] = [
        [{ purpose: 'producer-build' }, /purpose/],
        [{ ownedArtifacts: ['foreign.json'] }, /ownedArtifacts/],
        [{ ownership: { ...copy.ownership, configs: [] } }, /ownership/],
        [
          {
            targets: {
              ...copy.targets,
              build: [{ checker: 'tsc', entry: 'foreign.json', roots: [] }],
            },
          },
          /targets/,
        ],
        [
          {
            knip: {
              ...copy.knip,
              diagnostics: [
                {
                  packageJsonPath: 'package.json',
                  packageName: null,
                  reason: 'forged',
                },
              ],
            },
          },
          /knip/,
        ],
        [{ declarationBindings: [] }, /declarationBindings/],
      ];
      for (const [change, message] of corruptions)
        expect(() => check({ ...copy, ...change })).toThrow(message);
    } finally {
      await f.cleanup();
    }
  });

  it('keeps the incumbent manifest when staged producer bytes change during publication and recovers', async () => {
    const f = await fixture();
    try {
      const namespace = createLiminaArtifactNamespace({
        rootDir: f.root,
        generation: 0,
      });
      const manifest = f.at('.limina', 'manifest.json');
      await mkdir(namespace.rootDir);
      const incumbent = `${JSON.stringify({ version: 7, generatedBy: 'limina', ownedArtifacts: ['manifest.json'] }, null, 2)}\n`;
      await writeFile(manifest, incumbent);
      const edges = [f.edge(1)];
      const { source } = f.stage(edges);
      const buildPlan = () =>
        createFixtureArtifactPlan(
          namespace,
          [
            {
              artifact: {
                content: '',
                byteSource: source,
                kind: 'generated-manifest',
                origin: { domain: 'test' },
                path: manifest,
              },
              status: 'update',
            },
          ],
          [manifest],
        );
      const plan = await buildPlan();
      await expect(
        materializeGeneratedArtifactPlan(namespace, plan, {
          beforeMutation() {
            edges[0] = f.edge(2);
          },
        }),
      ).rejects.toThrow(/staged stream binding/);
      expect(await readFile(manifest, 'utf8')).toBe(incumbent);
      await expect(
        readFile(getMaterializationMarkerPath(namespace), 'utf8'),
      ).resolves.toContain('desiredRevision');
      edges[0] = f.edge(1);
      await materializeGeneratedArtifactPlan(namespace, plan, {
        replan: async () => ({ namespace, plan: await buildPlan() }),
      });
      expect(await readFile(manifest, 'utf8')).toBe(
        [...source.chunks()].join(''),
      );
      await expect(
        readFile(getMaterializationMarkerPath(namespace), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await f.cleanup();
    }
  });
});

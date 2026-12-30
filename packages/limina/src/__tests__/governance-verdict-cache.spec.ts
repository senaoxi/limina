import { loadConfig } from '#config/runner';
import { receiveConfig, transferConfig } from '#config/transfer';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { afterEach, expect, it } from 'vitest';
import { analysisHash } from '../core/analysis-cache/identity';
import type { SourceProjectEntry } from '../core/facts/source-entries';
import {
  createLiminaArtifactNamespace,
  resolveArtifactNamespacePath,
} from '../domain/artifacts/namespace';
import { projectProofMembership } from '../governance/proof-membership';
import { computeSourceImportPolicyDigests } from '../governance/source-inputs';
import {
  canUseVerdictCache,
  type GraphVerdictCacheData,
  hashFileContentList,
  type PendingVerdict,
  type ProofVerdictCacheData,
  readVerdictCache,
  type SourceVerdictCacheData,
  verdictCacheRevision,
  writeVerdictCache,
} from '../governance/verdict-cache';
import { publishVerdict } from '../governance/verdict-store';
import { createFixturePathResolver } from './helpers/path';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createWorkspace(
  configBody = `export default ({ mode }) => (
  mode === 'disabled'
    ? { cache: false }
    : mode === 'updated'
      ? { source: { knip: false } }
      : {}
);\n`,
) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-verdict-unit-'));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  roots.push(root);
  mkdirSync(file('src'), { recursive: true });
  writeFileSync(
    file('package.json'),
    JSON.stringify({ name: 'verdict-unit', private: true, type: 'module' }),
  );
  writeFileSync(file('limina.config.mjs'), configBody);
  writeFileSync(file('src', 'index.ts'), 'export const value = 1;\n');
  return { file, root };
}

it('shares Source policy across config transfer while separating aliases and per-project compiler options', async () => {
  const { file, root } = createWorkspace(
    'export default {source:{knip:false,forbidCrossPackageRelativeImports:true}};\n',
  );
  const config = await loadConfig({ command: 'check', cwd: root });
  const entry = (name: string): SourceProjectEntry => ({
    checkerNames: ['tsc'],
    companionFileNames: [],
    fileNames: [],
    project: {
      analysisGeneration: 0,
      checkerPresets: ['tsc'],
      configClosure: [],
      extensions: [],
      configPath: file(name, 'tsconfig.dts.json'),
      resolverConfigPath: file(name, 'tsconfig.json'),
      fileNames: [],
      ownedFileNames: [],
      options: { strict: true },
      references: new Set(),
      resolverProjectReferences: [],
    },
  });
  const a = entry('a');
  const b = entry('b');
  const aliases = new Map(
    [a, b].map(({ project }) => [
      project.resolverConfigPath,
      project.configPath,
    ]),
  );
  const options = {
    config,
    entries: [a, b],
    pathAliases: aliases,
    solutionConfigPaths: [],
    sourceConfigPaths: aliases.keys().toArray(),
    scopeVersion: 'workspace',
  };
  const first = computeSourceImportPolicyDigests(options);
  const transferred = receiveConfig(transferConfig(config)!);
  expect(transferred.source).toEqual({ knip: false });
  expect(
    computeSourceImportPolicyDigests({ ...options, config: transferred }),
  ).toEqual(first);
  const remapped = computeSourceImportPolicyDigests({
    ...options,
    pathAliases: new Map(aliases).set(
      a.project.resolverConfigPath,
      file('a', 'other.json'),
    ),
  });
  expect(remapped.policy).not.toBe(first.policy);
  expect(remapped.contexts).toEqual(first.contexts);
  for (const { project } of [a, b])
    expect(remapped.imports.get(project.configPath)).not.toBe(
      first.imports.get(project.configPath),
    );
  a.project.references.add(b.project.configPath);
  const linked = computeSourceImportPolicyDigests(options);
  expect(linked.policy).toBe(first.policy);
  expect(linked.contexts.get(a.project.configPath)).not.toBe(
    first.contexts.get(a.project.configPath),
  );
  expect(linked.contexts.get(b.project.configPath)).toBe(
    first.contexts.get(b.project.configPath),
  );
  a.project.references.clear();
  a.project.options.strict = false;
  const changed = computeSourceImportPolicyDigests(options);
  expect(changed.policy).toBe(first.policy);
  expect(changed.imports.get(a.project.configPath)).not.toBe(
    first.imports.get(a.project.configPath),
  );
  expect(changed.imports.get(b.project.configPath)).toBe(
    first.imports.get(b.project.configPath),
  );
});

it('gates verdict cache activation on config.cache, --force, and custom mocks', async () => {
  const { root } = createWorkspace();
  const config = await loadConfig({
    command: 'check',
    cwd: root,
  });

  expect(canUseVerdictCache({ config })).toBe(true);
  expect(canUseVerdictCache({ config, force: true })).toBe(false);
  expect(canUseVerdictCache({ config, hasCustomMocks: true })).toBe(false);

  const disabledConfig = await loadConfig({
    command: 'check',
    cwd: root,
    mode: 'disabled',
  });
  expect(canUseVerdictCache({ config: disabledConfig })).toBe(false);
});

it('persists graph, source, and proof verdicts in isolated domain files and invalidates on config change', async () => {
  const { root, file } = createWorkspace();
  const config = await loadConfig({
    command: 'check',
    cwd: root,
  });
  const namespace = createLiminaArtifactNamespace({
    generation: 1,
    rootDir: root,
  });
  const scope = { config, enabled: true, namespace };

  const graphData: GraphVerdictCacheData = {
    projects: {
      [file('tsconfig.json')]: {
        checks: 3,
        completenessChecks: 4,
        factsDigest: 'g-facts',
        digest: 'g-1',
        findings: [],
      },
    },
  };
  const sourceData: SourceVerdictCacheData = {
    importAuthority: {
      [file('tsconfig.json')]: {
        checks: 2,
        files: {
          main: {
            checks: 2,
            records: { a: { region: 'r' }, b: { region: 'c' } },
          },
        },
        factsDigest: 's-facts',
        digest: 's-1',
        findings: [],
      },
    },
    ownership: {},
    tsconfigGovernance: {
      [file('tsconfig.json')]: { checks: 1, digest: 'ts-1', findings: [] },
    },
  };
  const proofData: ProofVerdictCacheData = {
    coverage: { digest: 'p-1', policy: 'policy', allowed: [] },
    ancestors: { [file('tsconfig.json')]: 'a-1' },
  };

  await writeVerdictCache(scope, 'proof', {
    ...proofData,
    ancestors: { key: 1 },
  });
  await writeVerdictCache(scope, 'proof', {
    ...proofData,
    coverage: { allowed: [true] },
  });
  expect(readVerdictCache({ ...scope }, 'proof')).toBeUndefined();
  await Promise.all([
    writeVerdictCache(scope, 'graph', graphData),
    writeVerdictCache(scope, 'source', sourceData),
    writeVerdictCache(scope, 'proof', proofData),
  ]);

  expect(readVerdictCache<GraphVerdictCacheData>(scope, 'graph')).toEqual(
    graphData,
  );
  expect(readVerdictCache<SourceVerdictCacheData>(scope, 'source')).toEqual(
    sourceData,
  );
  expect(readVerdictCache<ProofVerdictCacheData>(scope, 'proof')).toEqual(
    proofData,
  );

  // Corrupting graph.v8 falls back to undefined without impacting source.v8 or proof.v8.
  const graphFile = resolveArtifactNamespacePath(
    namespace,
    'cache',
    'governance-v1',
    analysisHash(config.configPath),
    'graph.v8',
  );
  writeFileSync(graphFile, Buffer.from([0, 1, 2, 3, 4]));
  expect(
    readVerdictCache<GraphVerdictCacheData>(scope, 'graph'),
  ).toBeUndefined();
  expect(readVerdictCache<SourceVerdictCacheData>(scope, 'source')).toEqual(
    sourceData,
  );

  // Proof and Source qualify each record against the effective rule inputs.
  const updatedConfig = await loadConfig({
    command: 'check',
    cwd: root,
    mode: 'updated',
  });
  const updatedScope = { config: updatedConfig, enabled: true, namespace };
  expect(
    readVerdictCache<SourceVerdictCacheData>(updatedScope, 'source'),
  ).toEqual(sourceData);
  expect(
    readVerdictCache<ProofVerdictCacheData>(updatedScope, 'proof'),
  ).toEqual(proofData);
});

it('hashes file content lists deterministically with precomputed digest reuse and disk fallback', () => {
  const { file } = createWorkspace();
  const fileA = file('src', 'a.ts');
  const fileB = file('src', 'b.ts');
  writeFileSync(fileA, 'export const a = 1;\n');
  writeFileSync(fileB, 'export const b = 2;\n');

  const first = hashFileContentList([fileB, fileA]);
  const second = hashFileContentList([fileA, fileB, fileA]);
  expect(first).toEqual(second);

  const withOverride = hashFileContentList(
    [fileA, fileB],
    new Map([[fileA, 'known-version-override']]),
  );
  expect(withOverride).not.toEqual(first);
});

it.each(['graph', 'source', 'proof'] as const)(
  'rejects a bit flip and a validly encoded malformed %s verdict',
  async (domain) => {
    const { root } = createWorkspace();
    const config = await loadConfig({ command: 'check', cwd: root });
    const namespace = createLiminaArtifactNamespace({
      generation: 1,
      rootDir: root,
    });
    const scope = { config, enabled: true, namespace };
    const cache = resolveArtifactNamespacePath(
      namespace,
      'cache',
      'governance-v1',
      analysisHash(config.configPath),
      `${domain}.v8`,
    );
    const row = { checks: 1, digest: 'input-digest', findings: [] };
    const data = {
      graph: {
        projects: { main: { ...row, completenessChecks: 3, factsDigest: 'g' } },
      },
      source: {
        ownership: {},
        importAuthority: {
          main: {
            ...row,
            factsDigest: 's',
            files: { f: { checks: 1, records: { ident: { region: 'r' } } } },
          },
        },
      },
      proof: {
        ancestors: { main: 'input-digest' },
        coverage: { policy: 'p', digest: 'd', allowed: [] },
      },
    }[domain];
    await writeVerdictCache(scope, domain, data);
    expect(readVerdictCache(scope, domain)).toEqual(data);
    const valid = readFileSync(cache);
    const flipped = Buffer.from(valid);
    const offset = flipped.indexOf('input-digest');
    expect(offset).toBeGreaterThan(32);
    flipped[offset] = flipped[offset]! ^ 1;
    writeFileSync(cache, flipped);
    expect(readVerdictCache(scope, domain)).toBeUndefined();

    const envelope = deserialize(valid.subarray(32));
    const stale = serialize({ ...envelope, schema: envelope.schema - 1 });
    writeFileSync(
      cache,
      Buffer.concat([createHash('sha256').update(stale).digest(), stale]),
    );
    expect(readVerdictCache({ ...scope }, domain)).toBeUndefined();
    envelope.data = {
      graph: {
        projects: {
          main: { ...row, factsDigest: 'g', completenessChecks: -1 },
        },
      },
      source: {
        ownership: {},
        importAuthority: { main: { ...row, factsDigest: 's', files: {} } },
      },
      proof: { ...data, ancestors: { key: null } },
    }[domain];
    const payload = serialize(envelope);
    writeFileSync(
      cache,
      Buffer.concat([createHash('sha256').update(payload).digest(), payload]),
    );
    const recovery = { ...scope };
    expect(readVerdictCache(recovery, domain)).toBeUndefined();
    await writeVerdictCache(recovery, domain, data);
    expect(readVerdictCache(scope, domain)).toEqual(data);
  },
);

async function graphStore() {
  const { root } = createWorkspace();
  const config = await loadConfig({ command: 'check', cwd: root });
  const namespace = createLiminaArtifactNamespace({
    generation: 1,
    rootDir: root,
  });
  const cachePath = resolveArtifactNamespacePath(
    namespace,
    'cache',
    'governance-v1',
    analysisHash(config.configPath),
    'graph.v8',
  );
  return { cachePath, scope: { config, enabled: true, namespace } };
}

function graphVerdict(digest: string): GraphVerdictCacheData {
  return {
    projects: {
      main: {
        checks: 2,
        completenessChecks: 1,
        factsDigest: 'facts',
        digest,
        findings: [],
      },
    },
  };
}

it('keeps a newer writer even when the domain transitions from A through B back to A', async () => {
  const { scope, cachePath } = await graphStore();
  const first = graphVerdict('A');
  await writeVerdictCache(scope, 'graph', first);
  const delayed = { ...scope };
  expect(readVerdictCache(delayed, 'graph')).toEqual(first);
  const initial = readFileSync(cachePath);
  for (const digest of ['B', 'A']) {
    const current = { ...scope };
    expect(readVerdictCache(current, 'graph')).toBeDefined();
    await writeVerdictCache(current, 'graph', graphVerdict(digest));
  }
  const latest = readFileSync(cachePath);
  await writeVerdictCache(delayed, 'graph', graphVerdict('stale'));
  expect(readVerdictCache({ ...scope }, 'graph')).toEqual(first);
  expect(readFileSync(cachePath)).toEqual(latest);
  expect(latest).not.toEqual(initial);
});

it('allows only the first writer to replace a missing verdict', async () => {
  const { scope } = await graphStore();
  const other = { ...scope };
  expect(readVerdictCache(scope, 'graph')).toBeUndefined();
  expect(readVerdictCache(other, 'graph')).toBeUndefined();
  await writeVerdictCache(other, 'graph', graphVerdict('winner'));
  await writeVerdictCache(scope, 'graph', graphVerdict('stale'));
  expect(readVerdictCache({ ...scope }, 'graph')).toEqual(
    graphVerdict('winner'),
  );
});

it('checks physical bytes before borrowing an immutable resident verdict', async () => {
  const { scope, cachePath } = await graphStore();
  const cache = new ResidentAnalysis(() => {});
  const data = graphVerdict('original');
  const disabled = { ...scope, enabled: false };
  await writeVerdictCache(disabled, 'graph', data);
  expect(readVerdictCache({ ...scope }, 'graph')).toBeUndefined();
  await writeVerdictCache(scope, 'graph', data);
  expect(readVerdictCache(disabled, 'graph')).toBeUndefined();
  const read = () =>
    cache.run(() =>
      readVerdictCache<GraphVerdictCacheData>({ ...scope }, 'graph'),
    );
  const first = read();
  expect(first).toEqual(data);
  expect(read()).toBe(first);
  expect(Object.isFrozen(first?.projects.main)).toBe(true);
  const prior = statSync(cachePath);
  const damaged = readFileSync(cachePath);
  const offset = damaged.indexOf('original');
  expect(offset).toBeGreaterThan(32);
  damaged[offset] = damaged[offset]! ^ 1;
  writeFileSync(cachePath, damaged);
  utimesSync(cachePath, prior.atime, prior.mtime);
  expect(read()).toBeUndefined();
});

it('skips unchanged writes and publishes the new physical revision only after validation', async () => {
  const { scope, cachePath } = await graphStore();
  const events: string[] = [];
  const writer = {
    ...scope,
    beforePublish: async () => {
      events.push('validated');
    },
    assertCurrent: () => {
      events.push('current');
    },
  };
  const data = graphVerdict('initial');
  const published = await writeVerdictCache(writer, 'graph', data);
  expect(events).toEqual(['validated', 'current']);
  expect(published).toBeDefined();
  const current = { ...scope };
  expect(readVerdictCache(current, 'graph')).toEqual(data);
  expect(verdictCacheRevision(current, 'graph')).toBe(published);
  const initial = readFileSync(cachePath);
  events.length = 0;
  expect(readVerdictCache(writer, 'graph')).toEqual(data);
  await writeVerdictCache(writer, 'graph', graphVerdict('initial'));
  expect(events).toEqual([]);
  expect(readFileSync(cachePath)).toEqual(initial);
});

it('detaches the candidate from the task view and preserves its original disk parent', async () => {
  const { scope } = await graphStore();
  const pending: PendingVerdict[] = [];
  let isReleased = false;
  const writer = {
    ...scope,
    pending,
    assertCurrent() {
      if (isReleased) throw new Error('Released view');
    },
  };
  const first = graphVerdict('initial');
  const next = graphVerdict('next');
  const external = graphVerdict('external');
  expect(readVerdictCache(writer, 'graph')).toBeUndefined();
  await writeVerdictCache(writer, 'graph', first);
  isReleased = true;
  expect(readVerdictCache(scope, 'graph')).toBeUndefined();
  const commit = async (candidate: PendingVerdict) =>
    publishVerdict(
      { namespace: candidate.namespace },
      candidate.file,
      candidate.baseline,
      candidate.bytes,
    );
  expect(pending).toHaveLength(1);
  await commit(pending[0]!);
  expect(readVerdictCache({ ...scope }, 'graph')).toEqual(first);

  const another = { ...writer };
  isReleased = false;
  expect(readVerdictCache(another, 'graph')).toEqual(first);
  await writeVerdictCache(another, 'graph', next);
  isReleased = true;
  const competing = { ...scope };
  expect(readVerdictCache(competing, 'graph')).toEqual(first);
  await writeVerdictCache(competing, 'graph', external);
  expect(pending).toHaveLength(2);
  await expect(commit(pending[1]!)).resolves.toBeUndefined();
  expect(readVerdictCache({ ...scope }, 'graph')).toEqual(external);
});

it('aborts publication on input drift and releases the per-domain lease', async () => {
  const { scope } = await graphStore();
  const drift = new Error('input drift');
  const invalid = {
    ...scope,
    beforePublish: async () => {
      throw drift;
    },
  };
  await expect(
    writeVerdictCache(invalid, 'graph', graphVerdict('stale')),
  ).rejects.toBe(drift);
  expect(readVerdictCache(scope, 'graph')).toBeUndefined();
  await writeVerdictCache(scope, 'graph', graphVerdict('current'));
  expect(readVerdictCache({ ...scope }, 'graph')).toEqual(
    graphVerdict('current'),
  );
});

it('excludes a competing publication without blocking a different domain', async () => {
  const { scope } = await graphStore();
  const source = { ownership: {}, importAuthority: {} };
  const writer = {
    ...scope,
    beforePublish: async () => {
      await writeVerdictCache({ ...scope }, 'graph', graphVerdict('competing'));
      await writeVerdictCache({ ...scope }, 'source', source);
    },
  };
  await writeVerdictCache(writer, 'graph', graphVerdict('first'));
  expect(readVerdictCache(scope, 'graph')).toEqual(graphVerdict('first'));
  expect(readVerdictCache(scope, 'source')).toEqual(source);
});

it('checks the baseline again if an independent writer replaces the file during publication', async () => {
  const { scope, cachePath } = await graphStore();
  await writeVerdictCache(scope, 'graph', graphVerdict('first'));
  const original = readFileSync(cachePath);
  const next = { ...scope };
  readVerdictCache(next, 'graph');
  await writeVerdictCache(next, 'graph', graphVerdict('second'));
  const delayed = {
    ...scope,
    beforePublish: async () => {
      writeFileSync(cachePath, original);
    },
  };
  expect(readVerdictCache(delayed, 'graph')).toEqual(graphVerdict('second'));
  await writeVerdictCache(delayed, 'graph', graphVerdict('stale'));
  expect(readVerdictCache({ ...scope }, 'graph')).toEqual(
    graphVerdict('first'),
  );
});

it('reuses unchanged proof membership references without rewriting disk cache while persisting edits', async () => {
  const { root, file } = createWorkspace();
  const config = await loadConfig({ command: 'check', cwd: root });
  const namespace = createLiminaArtifactNamespace({
    generation: 1,
    rootDir: root,
  });
  const sourceA = file('src', 'a.ts');
  const sourceB = file('src', 'b.ts');
  const tsconfigPath = file('tsconfig.json');
  const expected = new Set([sourceA, sourceB]);
  const describeGap = (filePath: string) => ({
    file: filePath,
  });
  const projects = [
    {
      checker: 'tsc' as const,
      configPath: tsconfigPath,
      entries: [tsconfigPath],
      family: 'typescript' as const,
      files: [sourceA, sourceB],
    },
  ];

  const initial = projectProofMembership(expected, projects, describeGap);
  const scope1 = { config, enabled: true, namespace };
  const initialRevision = await writeVerdictCache(scope1, 'proof', {
    membership: initial.membership,
    ancestors: { [tsconfigPath]: 'a-1' },
  });
  expect(initialRevision).toBeDefined();

  const scope2 = { config, enabled: true, namespace };
  const cached = readVerdictCache<ProofVerdictCacheData>(scope2, 'proof')!;
  const unchanged = projectProofMembership(
    expected,
    projects,
    describeGap,
    cached.membership,
  );
  expect(unchanged.membership).toBe(cached.membership);
  expect(unchanged.changes).toEqual({ compared: 0, configs: 0, removed: 0 });
  const skippedRevision = await writeVerdictCache(scope2, 'proof', {
    membership: unchanged.membership,
    ancestors: cached.ancestors,
  });
  expect(skippedRevision).toBeUndefined();

  // Modifying any top-level property or dropping a file must bypass the no-op fast path and publish.
  const narrowed = projectProofMembership(
    expected,
    [{ ...projects[0]!, files: [sourceA] }],
    describeGap,
    cached.membership,
  );
  expect(narrowed.membership).not.toBe(cached.membership);
  expect(narrowed.membership.counts).toEqual({ [sourceA]: 1 });
  expect(narrowed.membership.gaps).toEqual([sourceB]);
  const updatedRevision = await writeVerdictCache(scope2, 'proof', {
    membership: narrowed.membership,
    ancestors: cached.ancestors,
  });
  expect(updatedRevision).toBeDefined();
  expect(updatedRevision).not.toBe(initialRevision);
  expect(
    readVerdictCache<ProofVerdictCacheData>(
      { config, enabled: true, namespace },
      'proof',
    )?.membership?.gaps,
  ).toEqual([sourceB]);
});

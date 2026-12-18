import assert from 'node:assert/strict';
import ts from 'typescript';
import { afterAll, bench } from 'vitest';
import { emptyMetrics } from '../src/core/analysis-cache/cache-metrics';
import type { InputKind } from '../src/core/analysis-cache/contracts';
import { analysisHash } from '../src/core/analysis-cache/identity';
import { AnalysisInputs } from '../src/core/analysis-cache/inputs';
import { AnalysisInvalidation } from '../src/core/analysis-cache/invalidation';
import {
  ResolutionQueries,
  type ResolutionQuery,
} from '../src/core/analysis-cache/resolution-queries';
import { physicalInputId } from '../src/core/analysis-cache/shard-codec';
import { emptySnapshot } from '../src/core/analysis-cache/snapshot-records';

const compilerOptions = { moduleResolution: ts.ModuleResolutionKind.Bundler };
const snapshot = emptySnapshot('module-resolution');
const seed = new AnalysisInputs({}, emptyMetrics());
const owners = new Map<string, string[]>();
const directories = new Set<string>();
const host: ts.ModuleResolutionHost = {
  directoryExists: (directory) => directories.has(directory),
  fileExists: (file) => owners.has(file),
  readFile() {
    throw new Error('A module lookup requested file contents.');
  },
};

function observe(path: string, kind: InputKind, value: unknown) {
  const inputId = physicalInputId(kind, path);
  seed.records[inputId] = { kind, path, version: analysisHash(value) };
  return seed.observe(path, kind);
}

const targets = Array.from({ length: 8 }, (_, projectIndex) => {
  const directory = `/workspace/packages/lib-${projectIndex}/src`;
  const file = `${directory}/index.ts`;
  directories.add(directory);
  owners.set(file, [`/workspace/packages/lib-${projectIndex}/tsconfig.json`]);
  observe(directory, 'binding', directory);
  observe(directory, 'directory', true);
  observe(file, 'binding', file);
  observe(file, 'file', true);
  return file;
});

type Resolution = ts.ResolvedModuleWithFailedLookupLocations;
const requests: ResolutionQuery<Resolution>[] = [];
const cold = new ResolutionQueries({
  inputs: seed,
  metrics: seed.metrics,
  previous: {},
  dirty: new Set(),
  records: snapshot.queries,
});
const importers = Array.from({ length: 32 }, (_, projectIndex) => {
  const contextId = `/workspace/packages/app-${projectIndex}/tsconfig.json`;
  return targets.map((target, moduleIndex) => {
    const file = `/workspace/packages/app-${projectIndex}/src/mod-${moduleIndex}.ts`;
    const specifier = `../../lib-${moduleIndex}/src/index`;
    const source = observe(file, 'content', `export * from '${specifier}';`);
    const query: ResolutionQuery<Resolution> = {
      contextId,
      file,
      identity: ['module', specifier, compilerOptions],
      owners: (path) => owners.get(path),
      host,
      resolve: (resolverHost) =>
        ts.resolveModuleName(specifier, file, compilerOptions, resolverHost),
    };
    const resolution = cold.query(query);
    assert.equal(resolution.resolvedModule?.resolvedFileName, target);
    requests.push(query);
    snapshot.importers[file] = {
      contextId,
      filePath: file,
      sourceVersion: source.expectedVersion,
      membershipVersion: 'members-v1',
      environmentVersion: 'env-v1',
      dependencies: [source],
      coverage: 'complete',
      queryIds: [...cold.byFile(contextId).get(file)!],
      occurrences: [],
      facts: {},
    };
    return file;
  });
});
snapshot.inputs = seed.records;

const warmInputs = new AnalysisInputs(snapshot.inputs, emptyMetrics());
Object.assign(warmInputs.records, snapshot.inputs);
const options = {
  inputs: warmInputs,
  metrics: warmInputs.metrics,
  previous: snapshot.queries,
  dirty: new Set<string>(),
};
const result: {
  restored?: Resolution[];
  hits?: number;
  invalidation?: AnalysisInvalidation;
} = {};

bench(
  'restore 256 TypeScript module resolutions with current inputs and owners',
  () => {
    const before = warmInputs.metrics.queryHits;
    const queries = new ResolutionQueries(options);
    result.restored = requests.map((query) => queries.query(query));
    result.hits = warmInputs.metrics.queryHits - before;
  },
);

const changed = new Set([
  physicalInputId('binding', targets[0]!),
  physicalInputId('content', importers[0]![1]!),
]);
const edited = new AnalysisInputs(snapshot.inputs, emptyMetrics());
Object.assign(edited.records, snapshot.inputs);
for (const id of changed)
  edited.records[id] = { ...snapshot.inputs[id]!, version: 'edited' };

bench(
  'invalidate resolution and importer facts after source and binding edits',
  () => {
    result.invalidation = new AnalysisInvalidation(snapshot, edited, changed);
  },
);

afterAll(() => {
  const { restored, invalidation } = result;
  assert.ok(restored && invalidation);
  assert.equal(warmInputs.metrics.resolverCalls, 0);
  assert.equal(result.hits, requests.length);
  assert.deepStrictEqual(
    restored.map((entry) => entry.resolvedModule?.resolvedFileName),
    importers.flatMap(() => targets),
  );
  const users = importers.map((group) => group[0]!);
  const editedSource = importers[0]![1]!;
  assert.deepStrictEqual(invalidation.syntaxDirty, new Set([editedSource]));
  assert.deepStrictEqual(
    invalidation.semanticDirty,
    new Set([...users, editedSource]),
  );
  assert.deepStrictEqual(
    invalidation.resolutionDirty,
    new Set(users.flatMap((file) => snapshot.importers[file]!.queryIds)),
  );
  assert.equal(edited.metrics.probes, 0);
});

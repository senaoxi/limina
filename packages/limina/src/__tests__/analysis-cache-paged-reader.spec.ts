import * as evidenceBudget from '#utils/evidence-budget';
import { withRequestSignal } from '#utils/request-signal';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { workflowMode } from '#utils/workflow-mode';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import {
  isAnalysisRecord,
  readAnalysisRecord,
} from '../core/analysis-cache/analysis-record-origin';
import type {
  AnalysisSnapshot,
  CaptureStoredStartup,
  StoredSnapshotStartup,
} from '../core/analysis-cache/contracts';
import { EvidenceScope } from '../core/analysis-cache/evidence-scope';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { materializePagedAnalysisSnapshot } from '../core/analysis-cache/paged-analysis-records';
import { analysisRecordEntries } from '../core/analysis-cache/record-iteration';
import {
  readVerifiedRecords,
  stageResidentPublication,
} from '../core/analysis-cache/resident-block';
import * as residentData from '../core/analysis-cache/resident-data';
import { openStoredAnalysisSnapshot } from '../core/analysis-cache/snapshot-paged-reader';
import { emptySnapshot } from '../core/analysis-cache/snapshot-records';
import { hasStoredNativeBindings } from '../core/analysis-cache/snapshot-schema';
import {
  ANALYSIS_STORAGE,
  type AnalysisBlockReference,
  captureProjectBlocks,
  checkBlockDigest,
  emptyRecords,
  encodeAnalysisBlocks,
  encodeScopedAnalysisBlocks,
} from '../core/analysis-cache/snapshot-shards';
import { refreshStoredStartup } from '../core/analysis-cache/snapshot-startup';
import * as validation from '../core/analysis-cache/snapshot-validation';

function stored(
  snapshot: AnalysisSnapshot,
  captureStartup?: CaptureStoredStartup,
  blocks = [...encodeAnalysisBlocks(snapshot)],
) {
  const disk = new Map(
    blocks.map(({ reference, bytes }) => [reference.digest, bytes]),
  );
  const index = {
    header: snapshot.header,
    configModules: snapshot.configModules,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: blocks.map(({ reference }) => reference),
    },
  };
  const read = (reference: AnalysisBlockReference) => {
    const bytes = disk.get(reference.digest);
    if (bytes === undefined) throw new Error('Snapshot scope was removed.');
    return bytes;
  };
  return {
    disk,
    open: () =>
      openStoredAnalysisSnapshot(
        index,
        read,
        snapshot.header.identity,
        snapshot.header.configVersion!,
        { captureStartup },
      ),
  };
}

it('replays distinct importer versions in order when the stored baseline is reused', () => {
  const filePath = fileURLToPath(import.meta.url);
  const version = new NativeAnalysisCache('identity').inputs.observe(
    filePath,
    'content',
  ).expectedVersion;
  const snapshot = emptySnapshot('identity', 'config-version');
  for (const id of ['a', 'b', 'c'])
    snapshot.importers[id] = {
      contextId: id,
      filePath,
      sourceVersion: id === 'b' ? 'changed' : version,
      environmentVersion: 'env',
      membershipVersion: 'members',
      coverage: 'unknown',
      occurrences: [],
      dependencies: [],
      queryIds: [],
      facts: {},
    };
  let startup: StoredSnapshotStartup | undefined;
  const fixture = stored(snapshot, (value) => {
    startup = value;
  });
  const previous = fixture.open()!;
  fixture.disk.clear();
  const versions = startup!.importerVersions;
  const first = [...versions];
  expect(first.map(([id, row]) => [id, row.sourceVersion])).toEqual([
    ['a', version],
    ['b', 'changed'],
    ['c', version],
  ]);
  if (workflowMode() === 'active') {
    expect(first[0]![1]).toBe(first[2]![1]);
    expect(Object.isFrozen(first[0]![1])).toBe(true);
    expect([...versions][0]).not.toBe(first[0]);
  }
  const dirty = (candidate: AnalysisSnapshot) =>
    new NativeAnalysisCache('identity', candidate, {
      configVersion: 'config-version',
      startup: refreshStoredStartup(previous, versions),
    }).invalidation.syntaxDirty;
  expect(dirty(previous)).toEqual(new Set(['b']));
  snapshot.importers.c!.sourceVersion = 'edited';
  expect(dirty(snapshot)).toEqual(new Set(['b', 'c']));
  expect(dirty(previous)).toEqual(new Set(['b']));
});

it('keeps admitted bytes readable and keeps an exposed row after unrelated scopes load', () => {
  const snapshot = emptySnapshot('identity', 'config-version');
  const scopes = ['scope-a', 'scope-b', 'scope-c', 'scope-d'];
  for (const scope of scopes)
    snapshot.sourceConfigs[scope] = {
      authority: {
        family: 'typescript',
        source: 'config',
        provider: scope,
        toolchain: 'toolchain',
      },
      projections: {},
    };

  const fixture = stored(snapshot);
  const invocation = new EvidenceScope();
  const producer = invocation.run(() => new EvidenceScope(true));
  try {
    const previous = producer.run(fixture.open)!;
    producer.dispose();
    expect(hasStoredNativeBindings(previous)).toBe(true);

    for (const bytes of fixture.disk.values()) bytes.fill(0);
    fixture.disk.clear();
    const first = previous.sourceConfigs['scope-a']!;
    expect(first).toEqual(snapshot.sourceConfigs['scope-a']);
    first.authority.provider = 'exposed';

    for (const scope of scopes.slice(1))
      expect(readAnalysisRecord(previous.sourceConfigs, scope)).toEqual(
        snapshot.sourceConfigs[scope],
      );

    expect(previous.sourceConfigs['scope-a']).toBe(first);
    expect(materializePagedAnalysisSnapshot(previous)).toBe(previous);
    expect(previous.sourceConfigs['scope-a']).toBe(first);
    expect(
      structuredClone(previous).sourceConfigs['scope-a']!.authority.provider,
    ).toBe('exposed');
  } finally {
    producer.dispose();
    invocation.dispose();
  }
});

it('reuses only local structure when the decoded page cannot stay resident', () => {
  const cache = new ResidentAnalysis(() => {});
  const snapshot = emptySnapshot('identity', 'config-version');
  const filePath = fileURLToPath(import.meta.url);
  snapshot.importers.main = {
    contextId: 'main',
    filePath,
    sourceVersion: 'v1',
    membershipVersion: 'm'.repeat(40 * 1024),
    environmentVersion: 'e',
    queryIds: [],
    coverage: 'unknown',
    facts: {},
    occurrences: [],
    dependencies: [],
  };
  const fixture = stored(snapshot);
  const detach = vi
    .spyOn(residentData, 'detachResidentData')
    .mockReturnValue(undefined);
  const validate = vi.spyOn(validation, 'hasValidSnapshotRecords');
  try {
    const first = cache.run(fixture.open)!;
    expect(first.importers.main!.sourceVersion).toBe('v1');
    expect(validate).toHaveBeenCalled();
    validate.mockClear();
    const second = cache.run(fixture.open)!;
    expect(second.importers.main).toStrictEqual(first.importers.main);
    expect(second.importers.main).not.toBe(first.importers.main);
    expect(validate).not.toHaveBeenCalled();
    for (const bytes of fixture.disk.values()) bytes.fill(0);
    expect(() => cache.run(fixture.open)).toThrow();
    snapshot.importers.main!.queryIds = ['absent'];
    expect(cache.run(stored(snapshot).open)).toBeUndefined();
    expect(validate).toHaveBeenCalled();
    cache.clear();
    snapshot.importers.main!.queryIds = [];
    validate.mockClear();
    expect(cache.run(stored(snapshot).open)).toBeDefined();
    expect(validate).toHaveBeenCalled();
  } finally {
    validate.mockRestore();
    detach.mockRestore();
  }
});

it('rechecks ledger joins for an unchanged project when a detached copy is unavailable', () => {
  const cache = new ResidentAnalysis(() => {});
  const filePath = fileURLToPath(import.meta.url);
  const open = (version: string) => {
    const blocks = [
      ...encodeScopedAnalysisBlocks({
        projectScopes: ['project'],
        readScope(scope) {
          const rows = emptyRecords();
          if (scope === null)
            rows.inputs.external = { kind: 'content', path: filePath, version };
          else
            rows.importers.main = {
              contextId: 'project',
              filePath,
              sourceVersion: 'source',
              membershipVersion: 'members'.repeat(6000),
              environmentVersion: 'environment',
              queryIds: [],
              coverage: 'unknown',
              facts: {},
              occurrences: [],
              dependencies: [{ inputId: 'external', expectedVersion: 'v1' }],
            };
          return rows;
        },
      }),
    ];
    return cache.run(
      stored(emptySnapshot('identity', 'config-version'), undefined, blocks)
        .open,
    );
  };
  const detach = vi
    .spyOn(residentData, 'detachResidentData')
    .mockReturnValue(undefined);
  try {
    expect(open('v1')).toBeDefined();
    expect(open('v2')).toBeUndefined();
    expect(open('v1')).toBeDefined();
  } finally {
    detach.mockRestore();
  }
});

it('keeps the same qualified root in repeated explicit snapshots of an unchanged cache', () => {
  const fixture = stored(emptySnapshot('identity', 'config-version'));
  const previous = fixture.open()!;
  const cache = new NativeAnalysisCache('identity', previous, 'config-version');
  expect(cache.isUnchanged()).toBe(true);

  const snapshot = cache.snapshot();
  expect(snapshot).toBe(previous);
  expect(cache.snapshot()).toBe(snapshot);
  expect(hasStoredNativeBindings(snapshot)).toBe(true);
  expect(Object.isFrozen(snapshot.contexts)).toBe(true);
  expect(structuredClone(snapshot)).toEqual(snapshot);
});

it('charges large prior blocks until the last owner releases and rolls back partial adoption', () => {
  const budget = evidenceBudget.EVIDENCE_DISK_BYTES;
  const capacity = evidenceBudget.residentSnapshotRoom;
  const initial = capacity(budget);
  expect(capacity((3 * budget) / 4)).toBe(0);
  expect(initial).toBeLessThanOrEqual(Math.floor(budget / 5));
  const selector = vi
    .spyOn(evidenceBudget, 'residentSnapshotRoom')
    .mockImplementation(() => capacity(budget));
  const invocation = new EvidenceScope();
  const producer = invocation.run(() => new EvidenceScope(true));
  const snapshot = emptySnapshot('identity', 'config-version');
  const scopes = ['a', 'b', 'c', 'd'];
  for (const scope of scopes)
    snapshot.sourceConfigs[scope] = {
      authority: {
        family: 'typescript',
        source: 'config',
        toolchain: 'toolchain',
        provider: scope,
      },
      projections: {},
    };
  try {
    const failed = stored(snapshot);
    const digest = failed.disk.keys().toArray().at(-1)!;
    failed.disk.delete(digest);
    expect(() => producer.run(failed.open)).toThrow(
      'Snapshot scope was removed.',
    );
    expect(capacity(budget)).toBe(initial);

    const corrupt = stored(snapshot);
    corrupt.disk.get(corrupt.disk.keys().toArray().at(-1)!)!.fill(0);
    expect(() => producer.run(corrupt.open)).toThrow();
    expect(capacity(budget)).toBe(initial);

    const rejected = stored(snapshot, () => {
      throw new Error('Aborted');
    });
    expect(() => producer.run(rejected.open)).toThrow('Aborted');
    expect(capacity(budget)).toBe(initial);

    snapshot.importers.bad = {
      contextId: 'bad',
      filePath: 'bad',
      sourceVersion: 'current',
      membershipVersion: 'm',
      environmentVersion: 'e',
      queryIds: ['absent'],
      coverage: 'unknown',
      facts: {},
      occurrences: [],
      dependencies: [],
    };
    expect(producer.run(stored(snapshot).open)).toBeUndefined();
    expect(capacity(budget)).toBe(initial);
    delete snapshot.importers.bad;
    const valid = stored(snapshot);
    const prior = producer.run(valid.open)!;
    valid.disk.clear();
    producer.dispose();
    if (workflowMode() === 'active')
      expect(capacity(budget)).toBeLessThan(initial);
    for (const scope of scopes)
      expect(readAnalysisRecord(prior.sourceConfigs, scope)).toEqual(
        snapshot.sourceConfigs[scope],
      );
    invocation.dispose();
    expect(capacity(budget)).toBe(initial);
    if (workflowMode() === 'active')
      expect(() => readAnalysisRecord(prior.sourceConfigs, 'a')).toThrow(
        'pages are closed',
      );
  } finally {
    selector.mockRestore();
    producer.dispose();
    invocation.dispose();
  }
});

it.each([false, true])(
  'keeps mixed ledger and project records in index order and rejects duplicate keys (reversed: %s)',
  (reversed) => {
    const snapshot = emptySnapshot('identity', 'config-version');
    const open = (projectKey: string) => {
      const blocks = [
        ...encodeScopedAnalysisBlocks({
          projectScopes: ['project'],
          readScope(scope) {
            const rows = emptyRecords();
            const key = scope === null ? 'ledger' : projectKey;
            rows.sourceConfigs[key] = {
              authority: {
                family: 'typescript',
                source: 'config',
                provider: key,
                toolchain: 'toolchain',
              },
              projections: {},
            };
            return rows;
          },
        }),
      ];
      return stored(
        snapshot,
        undefined,
        reversed ? blocks.toReversed() : blocks,
      ).open()!;
    };
    const previous = open('project');
    const table = previous.sourceConfigs;
    const keys = reversed ? ['project', 'ledger'] : ['ledger', 'project'];
    expect(Object.keys(table)).toEqual(keys);
    expect([...analysisRecordEntries(table)].map(([key]) => key)).toEqual(keys);
    const row = readAnalysisRecord(table, 'ledger')!;
    expect(table.ledger).toBe(row);
    expect(isAnalysisRecord(table, 'ledger', row)).toBe(true);
    expect(isAnalysisRecord(table, 'ledger', { ...row })).toBe(false);
    expect(isAnalysisRecord(table, 'project', row)).toBe(false);
    expect(isAnalysisRecord(open('project').sourceConfigs, 'ledger', row)).toBe(
      false,
    );
    expect(
      materializePagedAnalysisSnapshot(previous).sourceConfigs.ledger,
    ).toBe(row);
    expect(() => open('ledger')).toThrow('Duplicate analysis record');
  },
);

function stageScopes(cache: ResidentAnalysis, signal?: AbortSignal) {
  const filePath = fileURLToPath(
    new URL('shared%20%23输入.ts', import.meta.url),
  );
  const shared = { path: filePath, kind: 'content' as const, version: 'v1' };
  const scopes = ['zeta', 'alpha'];
  return cache.run(() => {
    const staged = stageResidentPublication()!;
    try {
      const blocks = captureProjectBlocks(
        {
          projectScopes: scopes,
          readScope(scope) {
            const rows = emptyRecords();
            if (scope === null) return rows;
            rows.inputs.shared = shared;
            rows.inputs[scope] = {
              ...shared,
              path: fileURLToPath(new URL(`${scope}.ts`, import.meta.url)),
            };
            rows.files[filePath] = {
              version: 1,
              compilerVersion: 'compiler',
              filePath,
              sourceVersion: 'source',
              physicalVersion: 'physical',
              externalModule: true,
              declaration: false,
              containsJsx: false,
              noDefaultLib: false,
              jsxRuntime: undefined,
              requests: [],
              libraries: [],
            };
            return rows;
          },
        },
        (block, rows) => {
          staged.capture(block, rows!);
          return block;
        },
      );
      const stagedBytes = cache.status().stagedBytes!;
      expect(stagedBytes).toBeGreaterThan(0);
      expect(cache.status().entries).toBe(0);
      shared.version = 'producer-released';
      if (signal) withRequestSignal(signal, () => staged.commit());
      else staged.commit();
      // The staging estimate includes path indexes.
      expect(cache.status().bytes).toBeLessThanOrEqual(stagedBytes);
      return blocks;
    } finally {
      staged.close();
    }
  }, 'publication');
}

it('discards the staged publication when cancellation reaches the commit boundary', () => {
  const cache = new ResidentAnalysis(() => {});
  stageScopes(cache, AbortSignal.abort());
  expect(cache.status()).toMatchObject({
    entries: 0,
    bytes: 0,
    stagedBytes: 0,
  });
});

it('matches the physical decoder across shared inputs and reloads only the evicted page', () => {
  const cache = new ResidentAnalysis(() => {});
  const blocks = stageScopes(cache);
  expect(blocks).toHaveLength(3);
  expect(cache.status()).toMatchObject({ entries: 3, stagedBytes: 0 });
  const read = () =>
    blocks.map(({ reference, bytes }) => {
      checkBlockDigest(reference, bytes);
      return readVerifiedRecords(reference, bytes);
    });
  const independent = read();
  const shared = cache.run(read);
  expect(shared).toStrictEqual(independent);
  for (const [index, page] of shared.entries()) {
    expect(Object.keys(page.inputs)).toEqual(
      Object.keys(independent[index]!.inputs),
    );
    if (!page.inputs.shared) {
      continue;
    }

    expect(page.inputs.shared.version).toBe('v1');
    expect(Object.isFrozen(page.inputs.shared)).toBe(true);
  }
  expect(cache.status()).toMatchObject({ hits: 3, misses: 0 });
  cache.run(() => {
    for (const { reference, bytes } of blocks.slice(1)) {
      checkBlockDigest(reference, bytes);
      readVerifiedRecords(reference, bytes);
    }
  }, 'publication');
  expect(cache.status()).toMatchObject({ entries: 2, evictions: 1 });
  expect(cache.run(read)).toStrictEqual(independent);
  expect(cache.status()).toMatchObject({ entries: 3, misses: 1, evictions: 1 });
  const hits = cache.status().hits!;
  expect(cache.run(read)).toStrictEqual(independent);
  expect(cache.status()).toMatchObject({ hits: hits + 3, misses: 1 });
  cache.clear();
  expect(cache.status().bytes).toBe(0);
  expect(cache.run(read)).toStrictEqual(independent);
});

it('shares a large immutable page across identical publications and reopens after eviction', () => {
  const cache = new ResidentAnalysis(() => {});
  const scope = fileURLToPath(new URL('项目/tsconfig.json', import.meta.url));
  const rows = emptyRecords();
  const longText = 'x'.repeat(40 * 1024);
  rows.inputs.source = { path: scope, kind: 'content', version: longText };
  const publish = () =>
    cache.run(() => {
      const staged = stageResidentPublication()!;
      try {
        const blocks = captureProjectBlocks(
          {
            projectScopes: [scope],
            readScope: (key) => (key === null ? emptyRecords() : rows),
          },
          (block, records) => {
            staged.capture(block, records!);
            return block;
          },
        );
        const reserved = cache.status().stagedBytes!;
        staged.commit();
        return { reserved, blocks };
      } finally {
        staged.close();
      }
    });
  const { blocks, reserved } = publish();
  expect(reserved).toBeGreaterThan(0);
  expect(publish().reserved).toBe(0);
  rows.inputs.source.version = 'replaced';
  const read = () =>
    blocks.map(({ reference, bytes }) => {
      checkBlockDigest(reference, bytes);
      return readVerifiedRecords(reference, bytes);
    });
  const expected = read();
  expect(
    expected.some((page) => page.inputs.source?.version === longText),
  ).toBe(true);
  expect(cache.run(read)).toStrictEqual(expected);
  cache.clear();
  expect(cache.run(read)).toStrictEqual(expected);
  expect(cache.run(read)).toStrictEqual(expected);
});

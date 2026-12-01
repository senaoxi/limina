import { expect, it } from 'vitest';
import { readAnalysisRecord } from '../core/analysis-cache/analysis-record-origin';
import type { AnalysisSnapshot } from '../core/analysis-cache/contracts';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { materializePagedAnalysisSnapshot } from '../core/analysis-cache/paged-analysis-records';
import { openStoredAnalysisSnapshot } from '../core/analysis-cache/snapshot-paged-reader';
import { emptySnapshot } from '../core/analysis-cache/snapshot-records';
import { hasStoredNativeBindings } from '../core/analysis-cache/snapshot-schema';
import {
  ANALYSIS_STORAGE,
  type AnalysisBlockReference,
  encodeAnalysisBlocks,
} from '../core/analysis-cache/snapshot-shards';

function stored(snapshot: AnalysisSnapshot) {
  const blocks = [...encodeAnalysisBlocks(snapshot)];
  const disk = new Map(
    blocks.map(({ reference, text }) => [reference.digest, Buffer.from(text)]),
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
      ),
  };
}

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
  const previous = fixture.open()!;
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

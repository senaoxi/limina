import { expect, it } from 'vitest';
import { EvidenceSpool } from '../core/analysis-cache/evidence-spool';
import { detachResidentData } from '../core/analysis-cache/resident-data';
import { freezeNativeData } from '../domain/analysis/native-evidence-freeze';
import {
  availableEvidenceMemoryBytes,
  reserveEvidenceBytes,
} from '../utils/evidence-budget';
import { ResidentAnalysis, residentAnalysis } from '../utils/resident-analysis';
import { readFixtureSourceCoverage } from './helpers/native-coverage';

it('prevents work started before invalidation from reinserting stale evidence', () => {
  const observed = new Set<string>();
  const cache = new ResidentAnalysis((file) => observed.add(file));
  expect(residentAnalysis()).toBeUndefined();
  cache.run(() => {
    expect(residentAnalysis()).toBe(cache);
    cache.retain('project', 'old', 50, ['input', 'manifest']);
    cache.retain('unrelated', 'keep', 20, ['other']);
    cache.invalidate('input');
    cache.retain('project', 'obsolete', 50, ['input']);
  });
  expect(residentAnalysis()).toBeUndefined();
  expect(cache.get('project')).toBeUndefined();
  expect(cache.get('unrelated')).toBe('keep');
  expect(observed).toEqual(new Set(['input', 'manifest', 'other']));
  cache.run(() => cache.retain('project', 'new', 50, ['input']));
  cache.invalidate('manifest');
  expect(cache.get('project')).toBe('new');
  cache.invalidate('input');
  expect(cache.get('project')).toBeUndefined();
});

it('keeps a large active set and staging together without size-based rejection or eviction', () => {
  const cache = new ResidentAnalysis(() => {});
  const unit = 1024 ** 2;
  cache.run(() => {
    cache.retain('project', 1, 140 * unit, ['input'], 'history');
    cache.retain('index', 2, 8 * unit, [], 'index');
    cache.retain('view', 3, 16 * unit, [], 'projection');
    const release = cache.reserveStaging(150 * unit)!;
    expect(cache.borrow('project')).toBe(1);
    expect(cache.borrow('index')).toBe(2);
    expect(cache.borrow('view')).toBe(3);
    expect(cache.status()).toMatchObject({
      entries: 3,
      evictions: 0,
      stagedBytes: 150 * unit,
    });
    expect(cache.status().indexBytes).toBeGreaterThan(8 * unit);
    expect(cache.status().projectionBytes).toBeGreaterThan(16 * unit);
    release();
    release();
  }, 'prepare');
  expect(cache.status().bytes).toBeGreaterThan(164 * unit);
  expect(cache.status().stagedBytes).toBe(0);
  cache.clear();
  expect(cache.status()).toMatchObject({
    entries: 0,
    bytes: 0,
    indexBytes: 0,
    projectionBytes: 0,
  });
});

it('keeps late continuations bound to their original generation', async () => {
  const cache = new ResidentAnalysis(() => {});
  const barrier = Promise.withResolvers<void>();
  const pending = cache.run(async () => {
    await barrier.promise;
    cache.retain('candidate', 'late', 1, []);
  });
  cache.clear();
  cache.run(() => cache.retain('candidate', 'fresh', 1, []));
  barrier.resolve();
  await pending;
  expect(cache.get('candidate')).toBe('fresh');
});

it('isolates temporary evidence and accounts for it until the last borrower releases it', () => {
  const cache = new ResidentAnalysis(() => {});
  const memory = availableEvidenceMemoryBytes();
  const spool = new EvidenceSpool();
  const input = Buffer.from('evidence');
  const [held, other] = cache.run(
    () => [spool.write(input), spool.write(input)] as const,
  );
  const release = held.borrow();
  try {
    input.fill(0);
    held.read().fill(1);
    expect(other.read().toString()).toBe('evidence');
    expect(availableEvidenceMemoryBytes()).toBe(memory - input.length);
    cache.clear();
    spool.dispose();
    expect(held.read().toString()).toBe('evidence');
    expect(() => other.read()).toThrow(/closed/u);
    expect(() => held.borrow()).toThrow(/closed/u);
    expect(cache.status().temporaryBytes).toBe(input.length);
  } finally {
    release();
    release();
    spool.dispose();
  }
  expect(() => held.verify()).toThrow(/closed/u);
  expect(availableEvidenceMemoryBytes()).toBe(memory);
  expect(cache.status().temporaryBytes).toBe(0);
});

it('spills excess evidence to disk when a different spool uses the temporary allowance', () => {
  const cache = new ResidentAnalysis(() => {});
  const first = new EvidenceSpool();
  const second = new EvidenceSpool();
  const full = Buffer.alloc(4 * 1024 * 1024, 42);
  try {
    cache.run(() => {
      const original = first.write(full);
      const overflow = second.write(Buffer.from('spill'));
      expect(cache.status().temporaryBytes).toBe(full.length);
      original.verify();
      first.dispose();
      expect(cache.status().temporaryBytes).toBe(0);
      expect(overflow.read().toString()).toBe('spill');
    });
  } finally {
    second.dispose();
    first.dispose();
  }
});

it('spills only when request evidence is full, regardless of retained analysis size', () => {
  const cache = new ResidentAnalysis(() => {});
  const spool = new EvidenceSpool();
  try {
    cache.run(() => {
      cache.retain('existing', 1, 160 * 1024 * 1024, []);
      const large = spool.write(Buffer.alloc(1024, 42));
      expect(cache.get('existing')).toBe(1);
      expect(cache.status().temporaryBytes).toBe(1024);
      cache.clear();
      const reservation = reserveEvidenceBytes(
        'buffer',
        availableEvidenceMemoryBytes(),
      );
      try {
        const small = spool.write(Buffer.from('small'));
        expect(cache.status().temporaryBytes).toBe(1024);
        expect(small.read().toString()).toBe('small');
      } finally {
        reservation.release();
      }
      large.verify();
    });
  } finally {
    spool.dispose();
  }
});

it('keeps evicted rows charged through the last reader and drops abandoned staging', async () => {
  const cache = new ResidentAnalysis(() => {});
  const barrier = Promise.withResolvers<void>();
  cache.run(() => cache.retain('facts', 'old', 1024, ['input']));
  const pending = cache.run(async () => {
    expect(cache.borrow('facts')).toBe('old');
    expect(cache.borrow('facts')).toBe('old');
    await barrier.promise;
  });
  const bytes = cache.status().bytes;
  cache.invalidate('input');
  expect(cache.status()).toMatchObject({ entries: 0, bytes });
  cache.run(() => {
    expect(cache.borrow('facts')).toBeUndefined();
    const release = cache.reserveStaging(1024)!;
    cache.clear();
    expect(cache.reserveStaging(1)).toBeUndefined();
    expect(cache.status().stagedBytes).toBe(1024);
    release();
    release();
  });
  barrier.resolve();
  await pending;
  expect(cache.status()).toMatchObject({ bytes: 0, stagedBytes: 0 });
});

it('retires old revisions only after the last consuming phase advances', async () => {
  const cache = new ResidentAnalysis(() => {});
  cache.run(() => {
    cache.retain('source:v1', 1, 500, ['a'], 'history');
    cache.retain('shared', 2, 500, []);
    cache.retain('config', 3, 500, []);
  }, 'prepare');
  cache.run(() => cache.borrow('shared'), 'consumer');
  const barrier = Promise.withResolvers<void>();
  const reader = cache.run(async () => {
    expect(cache.borrow('source:v1')).toBe(1);
    await barrier.promise;
  });
  const before = cache.status().bytes!;
  cache.invalidate('a');
  cache.run(() => {
    expect(cache.get('config')).toBe(3);
    cache.retain('source:v2', 4, 500, ['a'], 'history');
  }, 'prepare');
  expect(cache.get('source:v1')).toBeUndefined();
  expect(cache.get('shared')).toBe(2);
  expect(cache.status().bytes).toBeGreaterThan(before);
  barrier.resolve();
  await reader;
  expect(cache.status().bytes).toBe(before);
  cache.run(() => {}, 'consumer');
  expect(cache.get('shared')).toBeUndefined();
  expect(cache.get('source:v2')).toBe(4);
  expect(cache.get('config')).toBe(3);
});

it('does not let failed, invalidated or late passes retire a newer working set', async () => {
  const cache = new ResidentAnalysis(() => {});
  cache.run(() => cache.retain('prior', 1, 100, []), 'prepare');
  expect(() =>
    cache.run(() => {
      cache.retain('partial', 2, 100, []);
      throw new Error('failed');
    }, 'prepare'),
  ).toThrow('failed');
  expect(cache.get('partial')).toBeUndefined();
  cache.run(() => {
    cache.retain('changed', 3, 100, []);
    cache.invalidate('observed', true);
    expect(cache.reserveStaging(1)).toBeUndefined();
  }, 'prepare');
  expect(cache.get('changed')).toBeUndefined();
  expect(cache.get('prior')).toBe(1);
  // A name already in the previous set cannot admit a failed replacement.
  expect(() =>
    cache.run(() => {
      cache.retain('prior', 'uncommitted', 100, []);
      throw new Error('failed replacement');
    }, 'prepare'),
  ).toThrow('failed replacement');
  expect(cache.get('prior')).not.toBe('uncommitted');
  const barrier = Promise.withResolvers<void>();
  const pending = cache.run(async () => {
    cache.retain('same', 4, 100, []);
    await barrier.promise;
    cache.retain('late', 5, 100, []);
  }, 'prepare');
  cache.run(() => cache.retain('same', 6, 100, []), 'prepare');
  barrier.resolve();
  await pending;
  expect(cache.get('late')).toBeUndefined();
  expect(cache.get('same')).toBe(6);
  expect(cache.status().entries).toBe(1);
});

it('owns immutable rows without multiplying shared evidence or merging distinct occurrences', () => {
  const source = { target: '入口.ts', paths: ['lib.ts'] };
  const first = { position: 1, source };
  const second = { position: 1, source };
  const rows = [first, second, first];
  const retained = detachResidentData(rows, true)!;
  const [a, b, alias] = retained.data;
  expect(a).not.toBe(b);
  expect(alias).toBe(a);
  expect(a!.source).toBe(b!.source);
  expect(Object.isFrozen(a!.source.paths)).toBe(true);
  expect(retained.bytes).toBeGreaterThan(0);
  source.paths.push('new.ts');
  expect(a!.source.paths).toEqual(['lib.ts']);
  expect(Object.isFrozen(first)).toBe(false);
});

it('retains the same published coverage across projects without lending mutable inputs or snapshot roots', () => {
  const index = readFixtureSourceCoverage([]);
  const capture = () => {
    const coverageIndexes = freezeNativeData([index]);
    return detachResidentData({ coverageIndexes }, true, coverageIndexes)!;
  };
  const a = capture();
  const b = capture();
  expect(a.data).not.toBe(b.data);
  expect(a.data.coverageIndexes[0]).toBe(b.data.coverageIndexes[0]);
  expect(a.bytes).toBe(b.bytes);
  expect(b.bytes).toBeGreaterThan(detachResidentData(index, true)!.bytes);

  const mutable = structuredClone(index);
  const untrusted = Object.freeze([mutable]);
  const plain = detachResidentData(
    { coverageIndexes: untrusted },
    true,
    untrusted,
  )!;
  expect(plain.data.coverageIndexes[0]).not.toBe(mutable);
  expect(Object.isFrozen(plain.data.coverageIndexes[0])).toBe(true);
  expect(Object.isFrozen(mutable)).toBe(false);

  // Published coverage indexes are also preserved without cloning when
  // detaching mutable templates or measuring freshly decoded blocks.
  const publishedIndex = freezeNativeData(index);
  const ownedPayload = { coverageIndexes: [publishedIndex], tag: '测试-α' };
  const detachedMutable = detachResidentData(ownedPayload, false, [
    publishedIndex,
  ])!;
  expect(detachedMutable.data.coverageIndexes[0]).toBe(publishedIndex);
  expect(Object.isFrozen(detachedMutable.data)).toBe(false);
  const measuredOwned = detachResidentData(
    ownedPayload,
    false,
    [publishedIndex],
    { ownedPlainData: true },
  )!;
  expect(measuredOwned.data).toBe(ownedPayload);
  expect(measuredOwned.bytes).toBe(detachedMutable.bytes);
});

it('rejects live state and getters without running them during resident admission', () => {
  let calls = 0;
  const live = {
    get contents() {
      calls++;
      return 'current';
    },
  };
  for (const item of [live, new Map(), () => live, Promise.resolve(live)]) {
    expect(detachResidentData([item], true)).toBeUndefined();
  }
  expect(calls).toBe(0);
});

it('allows a new version to replace a rejected view without reclaiming live borrowers', () => {
  const cache = new ResidentAnalysis(() => {});
  cache.run(() => {
    cache.retain('project', 'old', 1000, []);
    const before = cache.status().bytes!;
    expect(
      cache.borrow('project', (version) => version === 'new'),
    ).toBeUndefined();
    cache.retain('project', 'current', 1000, []);
    expect(cache.status().bytes).toBe(before);
    expect(cache.borrow('project')).toBe('current');
    cache.retain('project', 'replacement', 1000, []);
    expect(cache.status().bytes).toBe(2 * before);
  });
  expect(cache.get('project')).toBe('replacement');
  expect(cache.status().bytes).toBeLessThan(2000);
});

it('keeps changes that arrive while an older project queue is running', () => {
  const cache = new ResidentAnalysis(() => {});
  const subscribers = new Map([
    ['lib.ts', new Set(['lib', 'app'])],
    ['other.ts', new Set(['other'])],
  ]);
  const publish = () => cache.retainSchedule('build', 'order', 10, subscribers);
  cache.run(publish);
  cache.invalidate('lib.ts');
  cache.run(() => {
    const active = cache.pendingProjects('build');
    cache.invalidate('other.ts');
    publish();
    expect([...active]).toEqual(['lib', 'app']);
  });
  expect([...cache.pendingProjects('build')]).toEqual(['lib', 'app', 'other']);
  cache.run(publish);
  expect(cache.pendingProjects('build').size).toBe(0);
  cache.clear();
  cache.invalidate('lib.ts');
  expect(cache.pendingProjects('build').size).toBe(0);
});

it.each(['failure', 'event', 'declined', 'commit'] as const)(
  'publishes same-key replacements and subscriptions together (%s)',
  async (outcome) => {
    const cache = new ResidentAnalysis(() => {});
    const retain = (name: string) => {
      cache.retain('project', name, 100, [], 'projection');
      cache.retainSchedule(
        'order',
        name,
        10,
        new Map([[name, new Set(['A'])]]),
      );
    };
    cache.run(() => retain('old'), 'prewarm');
    const gate = Promise.withResolvers<void>();
    let published = 'old';
    const next = cache.runBatch(async (): Promise<(() => void) | undefined> => {
      retain('next');
      expect(cache.borrow('project')).toBe('next');
      await gate.promise;
      if (outcome === 'declined') return undefined;
      return () => {
        published = 'next';
      };
    });
    expect(cache.get('project')).toBe('old');
    if (outcome === 'event') cache.invalidate('another', true);
    if (outcome === 'failure') {
      gate.reject(new Error('final validation failed'));
      await expect(next).rejects.toThrow('final validation failed');
    } else {
      gate.resolve();
      expect(await next).toBe(outcome === 'commit');
    }
    const expected = outcome === 'commit' ? 'next' : 'old';
    expect(published).toBe(expected);
    expect(cache.get('project')).toBe(expected);
    expect(cache.get('order')).toBe(expected);
    cache.invalidate(expected);
    expect([...cache.pendingProjects('order')]).toEqual(['A']);
    cache.clear();
    expect(cache.status().bytes).toBe(0);
  },
);

it.each(['event', 'failure', 'overlap'] as const)(
  'commits the project queue only after its owner succeeds (%s)',
  async (interruption) => {
    const cache = new ResidentAnalysis(() => {});
    const index = new Map([
      ['a.ts', new Set(['a'])],
      ['b.ts', new Set(['b'])],
    ]);
    const publish = (version: string) =>
      cache.retainSchedule('build', version, 10, index);
    cache.run(() => publish('initial'), 'prepare');
    cache.invalidate('a.ts');
    const gate = Promise.withResolvers<void>();
    const inFlight = cache.run(async () => {
      cache.borrow('build');
      publish('pending');
      await gate.promise;
    }, 'prepare');
    if (interruption === 'event') cache.invalidate('b.ts');
    else if (interruption === 'overlap') {
      cache.run(() => publish('newer'), 'prepare');
      cache.invalidate('b.ts');
    }
    if (interruption === 'failure') {
      gate.reject(new Error('incomplete'));
      await expect(inFlight).rejects.toThrow('incomplete');
    } else {
      gate.resolve();
      await inFlight;
    }
    expect(cache.get('build')).toBe(
      interruption === 'overlap' ? 'newer' : 'initial',
    );
    expect([...cache.pendingProjects('build')]).toEqual(
      interruption === 'overlap'
        ? ['b']
        : interruption === 'event'
          ? ['a', 'b']
          : ['a'],
    );
    cache.run(() => publish('recovered'), 'prepare');
    expect(cache.get('build')).toBe('recovered');
    expect(cache.pendingProjects('build').size).toBe(0);
  },
);

it('keeps the current project set across Source deltas until the next full batch', () => {
  const cache = new ResidentAnalysis();
  try {
    cache.run(() => {
      cache.retain('project-b', 'unchanged', 500, [], 'projection');
      cache.retain('input-a', 'old', 100, ['a.ts']);
    }, 'prewarm');
    for (let index = 0; index < 4; index++) {
      cache.invalidate('a.ts', true);
      cache.run(() => {
        cache.retain('delta-a', index, 100, ['a.ts']);
      }, 'source:delta');
    }
    expect(cache.get('input-a')).toBeUndefined();
    expect(cache.get('project-b')).toBe('unchanged');
    cache.run(() => {}, 'prewarm');
    expect(cache.get('project-b')).toBeUndefined();
  } finally {
    cache.clear();
  }
});

it('can evict the current project set under byte pressure during a Source delta', () => {
  const cache = new ResidentAnalysis(undefined, { maxBytes: 1024 });
  try {
    cache.run(() => {
      cache.retain('project-b', 'unchanged', 500, [], 'projection');
    }, 'prewarm');
    expect(cache.get('project-b')).toBe('unchanged');
    cache.run(() => {
      cache.retain('delta-a', 'new', 500, []);
    }, 'source:delta');
    expect(cache.get('project-b')).toBeUndefined();
    expect(cache.get('delta-a')).toBe('new');
  } finally {
    cache.clear();
  }
});

it('expires dormant lagging-generation working sets across multi-owner edit cycles without leaking history', () => {
  const cache = new ResidentAnalysis(() => {});
  const dormantOwners = [
    'export',
    'consumer',
    'graph',
    'source',
    'proof',
    'verdict:graph',
    'verdict:source',
    'verdict:proof',
  ] as const;
  const payloadBytes = 128 * 1024;
  for (let cycle = 1; cycle <= 16; cycle += 1) {
    cache.run(() => {
      cache.retain(
        `shard:gen-${cycle}`,
        { cycle },
        payloadBytes,
        ['/ws/src/a.ts'],
        'history',
      );
    }, 'prepare');
    const secondary = dormantOwners[(cycle - 1) % dormantOwners.length]!;
    cache.run(() => {
      cache.borrow(`shard:gen-${cycle}`);
    }, secondary);
    cache.invalidate('/ws/src/a.ts', true);
  }
  const status = cache.status();
  // Dormant owners lagging behind active generations expire rather than pinning all 16 cycles.
  expect(status.entries).toBeLessThanOrEqual(3);
  expect(status.historyBytes).toBeLessThanOrEqual(3 * (payloadBytes + 1024));
  expect(status.evictions).toBeGreaterThanOrEqual(13);
  expect(cache.get('shard:gen-1')).toBeUndefined();
  cache.clear();
});

it('enforces LRU byte budget eviction integrated with evidence-budget while protecting borrowed entries', async () => {
  const cache = new ResidentAnalysis(() => {});
  const budget = availableEvidenceMemoryBytes();
  // Constrain available memory to 512 KiB so ResidentAnalysis budget drops to 256 KiB.
  const pressure = reserveEvidenceBytes('buffer', budget - 512 * 1024);
  const barrier = Promise.withResolvers<void>();
  try {
    cache.run(() => {
      cache.retain(
        'old-invalidated',
        'v0',
        100 * 1024,
        ['/ws/old.ts'],
        'history',
      );
      cache.retain('borrowed-entry', 'keep', 100 * 1024, [], 'history');
    }, 'prepare');
    cache.invalidate('/ws/old.ts');

    const reader = cache.run(async () => {
      expect(cache.borrow('borrowed-entry')).toBe('keep');
      await barrier.promise;
    });

    cache.run(() => {
      cache.retain('fresh-1', 'v1', 100 * 1024, [], 'ordinary');
      cache.retain('fresh-2', 'v2', 100 * 1024, [], 'ordinary');
    }, 'prepare');

    // Invalidated entry evicted first; active borrowed entry stays protected until release.
    expect(cache.get('old-invalidated')).toBeUndefined();
    expect(cache.status().evictions).toBeGreaterThan(0);

    barrier.resolve();
    await reader;
    expect(cache.status().bytes).toBeLessThanOrEqual(256 * 1024);
  } finally {
    barrier.resolve();
    pressure.release();
    cache.clear();
  }
});

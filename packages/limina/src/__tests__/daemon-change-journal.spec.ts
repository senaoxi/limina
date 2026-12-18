import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ChangeJournal } from '../daemon/change-journal';
import { WorkspaceSession } from '../daemon/session';
import { createFixturePathResolver } from './helpers/path';

it('coalesces repeated paths and requires full qualification after loss or overflow', () => {
  const changes = new ChangeJournal();
  changes.record('input', 'updated');
  const started = changes.version;
  changes.record('input', 'deleted');
  changes.record('input', 'created');
  expect(changes.since(started)).toMatchObject({
    files: ['input'],
    overflow: false,
  });
  for (let index = 0; index < 4096; index++)
    changes.record(String(index), 'updated');
  expect(changes.since(started).overflow).toBe(true);
  expect(changes.status()).toMatchObject({ paths: 4096, evictions: 1 });
  const beforeLoss = changes.version;
  changes.record(undefined, 'unknown');
  expect(changes.since(beforeLoss).overflow).toBe(true);
  const checked = changes.version;
  changes.record('other', 'created');
  expect(changes.since(checked)).toMatchObject({
    files: ['other'],
    overflow: false,
  });
});

it('invalidates new inputs and observed managed files without scheduling unrelated output', () => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-journal-'));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  const session = new WorkspaceSession();
  try {
    const manifest = file('.limina', 'manifest.json');
    const config = file('.limina', 'inputs.json');
    const added = file('new.ts');
    session.observePaths([config]);
    const generation = session.cache.generation;
    session.recordChange(manifest, 'created');
    session.recordChange(file('.tsbuild'), 'unknown');
    session.recordChange(file('..', 'profile.json'), 'unknown');
    expect(session.cache.generation).toBe(generation);
    session.recordChange(added, 'created');
    const started = session.changes.version;
    session.recordChange(config, 'updated');
    expect(session.cache.generation).toBe(generation + 2);
    expect(session.changes.since(started).files).toEqual([config]);
    expect(session.changes.since(0).files).toEqual([added, config]);
    session.recordChange(added, 'deleted');
    session.recordChange(added, 'created');
    expect(session.changes.status()).toMatchObject({
      created: 2,
      deleted: 1,
      updated: 1,
    });
    expect(session.changes.since(started).files).toEqual([config, added]);
    const last = session.changes.version;
    session.recordChange(added, 'unknown');
    session.recordChange(added, 'updated');
    expect(session.changes.since(last).overflow).toBe(true);
  } finally {
    session.close();
    rmSync(root, { recursive: true, force: true });
  }
});

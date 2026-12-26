import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAllDocuments, stringify } from 'yaml';
import { candidateLock } from './lock.ts';

const archive = 'file:limina-abcdef.tgz';

function pnpmLock(limina: string, other: string) {
  return {
    lockfileVersion: '9.0',
    importers: {
      '.': {
        devDependencies: {
          limina: { specifier: limina, version: limina },
          other,
        },
      },
    },
    packages: {
      ['limina@' + limina]: { resolution: { integrity: limina } },
      other,
    },
    snapshots: {
      ['limina@' + limina]: {},
      tinyglobby: { dependencies: { picomatch: other } },
    },
  };
}

test('pnpm preserves its manager document and unrelated dependency resolutions when inserting a tarball', () => {
  const manager = "lockfileVersion: '9.0'\npackageManager: pnpm@12.21.0\n---\n";
  const before = manager + stringify(pnpmLock('0.6.0', '4.0.2'));
  const after = stringify(pnpmLock(archive, '4.0.4'));
  const lock = candidateLock(before, after, false);
  assert.ok(lock.startsWith(manager));
  const documents = parseAllDocuments(lock);
  assert.equal(documents.length, 2);
  assert.deepEqual(documents[1].errors, []);
  assert.deepEqual(documents[1].toJS(), pnpmLock(archive, '4.0.2'));
});

test('pnpm refuses an unexpected second Limina resolution', () => {
  const original = pnpmLock('0.6.0', '4.0.2');
  original.packages['limina@0.5.0'] = { resolution: { integrity: 'second' } };
  const updated = stringify(pnpmLock(archive, '4.0.4'));
  assert.throws(
    () => candidateLock(stringify(original), updated, false),
    /single Limina pin/u,
  );
});

function npmLock(limina: string, other: string) {
  return {
    lockfileVersion: 2,
    packages: {
      '': { devDependencies: { limina, other } },
      'node_modules/limina': { resolved: limina },
      'node_modules/other': { version: other },
    },
    dependencies: {
      limina: { version: limina },
      other: { version: other, requires: {} },
    },
  };
}

test('npm changes both v2 dependency tables while retaining unrelated legacy entries', () => {
  const before = JSON.stringify(npmLock('0.6.0', '1.0.0'));
  const after = JSON.stringify(npmLock(archive, '2.0.0'));
  const lock = candidateLock(before, after, true);
  assert.deepEqual(JSON.parse(lock), npmLock(archive, '1.0.0'));
});

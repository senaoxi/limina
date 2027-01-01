import assert from 'node:assert/strict';
import { parse, stringify } from 'yaml';

interface PackageLock {
  lockfileVersion: number;
  packages: {
    '': { devDependencies: { limina: string } };
    'node_modules/limina': unknown;
  };
  dependencies: { limina: unknown };
}

// pnpm can prepend a separate document for the package manager itself.
function lastDocument(text: string) {
  const separator = '\n---\n';
  const index = text.lastIndexOf(separator);
  return index === -1 ? 0 : index + separator.length;
}

// pnpm 11 also deduplicates unrelated tinyglobby and picomatch edges on this
// workspace.
export function candidateLock(
  before: string,
  after: string,
  isNpm: boolean,
): string {
  if (isNpm) {
    const original: PackageLock = JSON.parse(before);
    const updated: PackageLock = JSON.parse(after);
    assert.equal(original.lockfileVersion, 2);
    assert.equal(updated.lockfileVersion, 2);
    original.packages[''].devDependencies.limina =
      updated.packages[''].devDependencies.limina;
    original.packages['node_modules/limina'] =
      updated.packages['node_modules/limina'];
    original.dependencies.limina = updated.dependencies.limina;
    return JSON.stringify(original, null, 4) + '\n';
  }
  const original = parse(before.slice(lastDocument(before)));
  const updated = parse(after.slice(lastDocument(after)));
  original.importers['.'].devDependencies.limina =
    updated.importers['.'].devDependencies.limina;
  for (const section of ['packages', 'snapshots']) {
    const previous = Object.keys(original[section]).filter((key) =>
      key.startsWith('limina@'),
    );
    const next = Object.keys(updated[section]).filter((key) =>
      key.startsWith('limina@file:'),
    );
    assert.equal(previous.length, 1, 'Expected a single Limina pin');
    assert.equal(next.length, 1, 'Expected a single candidate package');
    delete original[section][previous[0]];
    original[section][next[0]] = updated[section][next[0]];
  }
  return (
    before.slice(0, lastDocument(before)) +
    stringify(original, { lineWidth: 0 })
  );
}

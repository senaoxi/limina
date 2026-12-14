import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { TextDecoder } from 'node:util';
import { digest, hashObject, invariant, sha } from './io.ts';

export function git(
  arguments_: string[],
  cwd = process.cwd(),
  input?: Buffer | string,
): Buffer {
  return execFileSync('git', arguments_, {
    cwd,
    input,
    maxBuffer: 128 * 1024 * 1024,
    timeout: 15_000,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
}
export function gitText(arguments_: string[], cwd?: string): string {
  return git(arguments_, cwd).toString('utf8').trim();
}
export function nul(buffer: Buffer): string[] {
  if (buffer.length === 0) return [];
  invariant(buffer.at(-1) === 0, 'Truncated NUL-delimited Git output');
  const value = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  return value.slice(0, -1).split('\0');
}
export function isAncestor(
  base: string,
  target: string,
  cwd?: string,
): boolean {
  sha(base);
  sha(target);
  try {
    git(['merge-base', '--is-ancestor', base, target], cwd);
    return true;
  } catch {
    return false;
  }
}
export function assertHead(target: string): void {
  invariant(
    gitText(['rev-parse', 'HEAD']) === sha(target),
    'Checkout HEAD does not equal planned target',
  );
}
export function parseDiff(buffer: Buffer): string[] {
  const fields = nul(buffer);
  invariant(fields.length % 2 === 0, 'Malformed Git name-status output');
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    invariant(
      ['A', 'M', 'D'].includes(fields[index]!),
      'Unsupported Git change kind',
    );
    const name = fields[index + 1]!;
    invariant(
      name.length > 0 &&
        !name.startsWith('/') &&
        !name.split('/').includes('..'),
      'Invalid Git path',
    );
    paths.push(name);
  }
  invariant(new Set(paths).size === paths.length, 'Duplicate Git path');
  return paths.sort((left, right) =>
    left < right ? -1 : Number(left > right),
  );
}
export function treeEntries(
  target: string,
  cwd?: string,
): { mode: string; type: string; path: string }[] {
  return nul(git(['ls-tree', '-r', '-t', '-z', sha(target)], cwd)).map(
    (entry) => {
      const tab = entry.indexOf('\t');
      invariant(tab > 0, 'Malformed Git tree');
      const [mode, type] = entry.slice(0, tab).split(' ', 2);
      invariant(mode && type, 'Malformed Git tree mode');
      return { mode, type, path: entry.slice(tab + 1) };
    },
  );
}
export function diff(
  base: string,
  target: string,
  cwd?: string,
): { paths: string[]; diffDigest: string } {
  invariant(isAncestor(base, target, cwd), 'Untrusted diff ancestry');
  const bytes = git(
    [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--name-status',
      '-z',
      sha(base),
      sha(target),
      '--',
    ],
    cwd,
  );
  const paths = parseDiff(bytes);
  invariant(
    paths.length <= 1000 && JSON.stringify(paths).length * 2 <= 32 * 1024,
    'Diff exceeds bounded classification budget',
  );
  const before = treeEntries(base, cwd);
  const after = treeEntries(target, cwd);
  const directories = new Set(
    before.filter((entry) => entry.type === 'tree').map((entry) => entry.path),
  );
  const changed = new Set(paths);
  invariant(
    [...before, ...after].every(
      (entry) =>
        !(
          changed.has(entry.path) &&
          (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))
        ),
    ),
    'Special Git entry requires full CI',
  );
  for (const name of paths) {
    const parts = name.split('/');
    parts.pop();
    while (parts.length > 0) {
      invariant(
        directories.has(parts.join('/')),
        'New directory requires full CI',
      );
      parts.pop();
    }
  }
  return { paths, diffDigest: digest(bytes) };
}
function isControlPath(name: string): boolean {
  return (
    name.startsWith('.github/') ||
    name.startsWith('packages/gates/src/ci/') ||
    /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.jsonc?)$/.test(
      name,
    ) ||
    /(?:^|\/)[^/]*\.config\.[^/]+$/.test(name) ||
    name.startsWith('scripts/') ||
    [
      'packages/limina/packagePlugin.ts',
      'packages/migrate/packagePlugin.ts',
    ].includes(name)
  );
}
function blobSize(header: string, oid: string): number {
  const parts = header.split(' ');
  invariant(
    parts.length === 3 && parts[0] === oid && parts[1] === 'blob',
    'Unexpected Git batch entry: ' + header,
  );
  const size = Number(parts[2]);
  invariant(Number.isSafeInteger(size) && size >= 0, 'Invalid Git blob size');
  return size;
}
function hashBlobBatch(
  oids: string[],
  hashes: Map<string, string>,
  cwd?: string,
): void {
  const output = git(['cat-file', '--batch'], cwd, oids.join('\n') + '\n');
  let offset = 0;
  for (const expectedOid of oids) {
    const newline = output.indexOf(0x0a, offset);
    invariant(newline > offset, 'Truncated Git batch header');
    const header = output.subarray(offset, newline).toString('utf8');
    const size = blobSize(header, expectedOid);
    const start = newline + 1;
    const end = start + size;
    invariant(
      end < output.length && output[end] === 0x0a,
      'Truncated Git batch blob payload',
    );
    hashes.set(expectedOid, digest(output.subarray(start, end)));
    offset = end + 1;
  }
  invariant(offset === output.length, 'Unexpected trailing Git batch output');
}
function hashGitBlobs(oids: string[], cwd?: string): Map<string, string> {
  const unique = [...new Set(oids)];
  const hashes = new Map<string, string>();
  if (unique.length === 0) return hashes;
  for (const oid of unique) sha(oid);
  const headers = git(
    ['cat-file', '--batch-check'],
    cwd,
    unique.join('\n') + '\n',
  )
    .toString('utf8')
    .trimEnd()
    .split('\n');
  invariant(headers.length === unique.length, 'Incomplete Git blob inventory');
  // Only preflight control blobs. Large single blobs keep the normal Git buffer limit.
  const batchBytes = 32 * 1024 * 1024;
  let batch: string[] = [];
  let bytes = 0;
  for (const [index, oid] of unique.entries()) {
    const header = headers[index]!;
    const length = blobSize(header, oid) + header.length + 2;
    if (batch.length > 0 && bytes + length > batchBytes) {
      hashBlobBatch(batch, hashes, cwd);
      batch = [];
      bytes = 0;
    }
    batch.push(oid);
    bytes += length;
  }
  hashBlobBatch(batch, hashes, cwd);
  return hashes;
}
export function contractHash(
  target: string,
  rollingNode: string,
  cwd?: string,
): string {
  const entries = nul(git(['ls-tree', '-r', '-z', sha(target)], cwd)).map(
    (entry) => {
      const tab = entry.indexOf('\t');
      invariant(tab > 0, 'Malformed Git tree');
      const [mode, type, oid] = entry.slice(0, tab).split(' ', 3);
      invariant(mode && type && oid, 'Malformed Git tree entry');
      return { mode, type, oid, path: entry.slice(tab + 1) };
    },
  );
  const controls = entries.filter((entry) => isControlPath(entry.path));
  for (const entry of controls)
    invariant(
      entry.type === 'blob',
      'Unsupported control Git entry: ' + entry.path,
    );
  const blobHashes = hashGitBlobs(
    controls.map((entry) => entry.oid),
    cwd,
  );
  return hashObject({
    version: 1,
    rollingNode,
    files: controls.map((entry) => [entry.path, blobHashes.get(entry.oid)!]),
  });
}
export function lockHash(): string {
  return digest(readFileSync('pnpm-lock.yaml'));
}
export function prBase(
  target: string,
  head: unknown,
  base: unknown,
): string | undefined {
  const parents = gitText(['show', '-s', '--format=%P', sha(target)]).split(
    ' ',
  );
  return parents.length === 2 && parents[0] === base && parents[1] === head
    ? parents[0]
    : undefined;
}

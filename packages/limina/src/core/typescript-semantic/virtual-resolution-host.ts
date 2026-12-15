import { analysisHash } from '#utils/analysis-hash';
import {
  observeAnalysisRead,
  readAnalysisInput,
  withoutAnalysisReads,
} from '#utils/analysis-input';
import { normalizeAbsolutePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { randomUUID } from 'node:crypto';
import path from 'pathe';
import type ts from 'typescript';

// Positive and negative overlay probes are distinct from their physical
// fallbacks. Retain only queried membership and consumed bytes.
export class VirtualResolutionInputs {
  readonly directories: Map<string, boolean> = new Map();
  readonly files: Map<string, boolean> = new Map();
  readonly contents: Map<string, string> = new Map();
}

export function areVirtualResolutionInputsCurrent(
  prior: VirtualResolutionInputs,
  files: ReadonlyMap<string, string>,
): boolean {
  for (const [file, exists] of prior.files)
    if (files.has(file) !== exists) return false;
  for (const [file, digest] of prior.contents) {
    const text = files.get(file);
    if (text === undefined || analysisHash(text) !== digest) return false;
  }
  const directories = stagedDirectories(files, []);
  for (const [directory, exists] of prior.directories)
    if (directories.has(directory) !== exists) return false;
  return true;
}

/**
Staged files and compiler-planned outputs expose their directory ancestry.
Planned outputs supply no file content, membership, or write authority.
*/
export function withVirtualResolutionFiles<T extends ts.ModuleResolutionHost>(
  host: T,
  files: ReadonlyMap<string, string> | undefined,
  plannedOutputs: readonly string[] = [],
  options?: { observeStaged?: true; overlay?: VirtualResolutionInputs },
): T {
  if (!files?.size && plannedOutputs.length === 0) return host;
  const exists = host.fileExists.bind(host);
  const read = host.readFile.bind(host);
  const directoryExists = host.directoryExists?.bind(host);
  const realpath = host.realpath?.bind(host);
  const stagedScope = options?.observeStaged ? randomUUID() : undefined;
  const directories = stagedDirectories(files, plannedOutputs);
  return {
    ...host,
    ...(stagedScope !== undefined &&
      realpath !== undefined && {
        // The compiler still chooses the canonical path. Materialization may add
        // the planned regular file, while a link change alters its selection.
        realpath: (file: string) =>
          files?.has(normalizeAbsolutePath(file))
            ? readAnalysisInput(
                file,
                () => withoutAnalysisReads(() => realpath(file)),
                'staged-realpath',
              )
            : realpath(file),
      }),
    fileExists: (file) => {
      const stagedPath = normalizeAbsolutePath(file);
      const isPresent = files?.has(stagedPath);
      options?.overlay?.files.set(stagedPath, isPresent === true);
      if (!files || !isPresent) return exists(file);
      observeOverlayFile(stagedScope, stagedPath, 'exists', true, () =>
        files.has(stagedPath),
      );
      return true;
    },
    readFile: (file) => {
      const stagedPath = normalizeAbsolutePath(file);
      const value = files?.get(stagedPath);
      if (value === undefined) {
        options?.overlay?.files.set(stagedPath, false);
        return read(file);
      }
      options?.overlay?.contents.set(stagedPath, analysisHash(value));
      observeOverlayFile(stagedScope, stagedPath, 'read', value, () =>
        files?.get(stagedPath),
      );
      return value;
    },
    directoryExists: (directory) => {
      const name = normalizeAbsolutePath(directory);
      const isPresent = directories.has(name);
      options?.overlay?.directories.set(name, isPresent);
      return isPresent || directoryExists?.(directory) === true;
    },
  };
}

function observeOverlayFile(
  scope: string | undefined,
  file: string,
  kind: 'exists' | 'read',
  value: boolean | string,
  read: () => boolean | string | undefined,
): void {
  if (scope === undefined) return;
  observeAnalysisRead({
    path: file,
    key: JSON.stringify(['staged-file', scope, kind, file]),
    value,
    read,
    virtual: true,
    stagedFile: true,
  });
}

const ancestry = new WeakMap<
  ReadonlyMap<string, string>,
  { keys: readonly string[]; directories: Set<string> }
>();

function stagedDirectories(
  files: ReadonlyMap<string, string> | undefined,
  planned: readonly string[],
): ReadonlySet<string> {
  const canShare =
    workflowMode() === 'active' && files !== undefined && planned.length === 0;
  const previous = canShare ? ancestry.get(files) : undefined;
  const keys = Array.from(files?.keys() ?? []);
  if (
    previous?.keys.length === keys.length &&
    keys.every((file, index) => file === previous.keys[index])
  )
    return previous.directories;
  const directories = new Set<string>();
  for (const file of keys) addDirectories(directories, file);
  for (const file of planned)
    addDirectories(directories, normalizeAbsolutePath(file));
  if (canShare) ancestry.set(files, { keys, directories });
  return directories;
}

function addDirectories(directories: Set<string>, file: string): void {
  let directory = path.dirname(file);
  while (!directories.has(directory)) {
    directories.add(directory);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}

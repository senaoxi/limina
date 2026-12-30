import { digestFile } from '#utils/file-digest';
import {
  isPathInsideDirectory,
  normalizedParentDirectory,
  toPosixPath,
} from '#utils/path';
import { optionalLstat } from '#utils/path-binding';
import {
  canonicalProjectedPathSync,
  createCanonicalProjectedPathCache,
} from '#utils/physical-file-identity';
import { lstatSync, readlinkSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'pathe';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import type {
  WorkspaceRegionPathIndex,
  WorkspaceSourceLink,
  WorkspaceWatchScope,
} from '../core/workspace/validated-context';

interface Observation {
  readonly names: Map<string, string>;
  readonly target?: string;
  readonly missing?: string;
}

// A missing name has no realpath. The native event may use different case
// or Unicode composition. This key selects candidates only. A read of the
// exact owned path must still prove a change, including on sensitive volumes.
function eventKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

function readEntry(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  if (stat.isDirectory())
    return {
      identity,
      directory: true,
      cut: ['package.json', 'pnpm-workspace.yaml'].some((marker) => {
        const entry = optionalLstat(path.join(file, marker));
        return entry?.isFile() || entry?.isSymbolicLink();
      }),
    };
  const link = stat.isSymbolicLink() ? readlinkSync(file) : undefined;
  return {
    identity: [identity, stat.mtimeNs, stat.ctimeNs, stat.size, link].join(':'),
    link,
    file: stat.isFile(),
  };
}

// Share observations of a linked parent only within a synchronous pass.
// Membership and recovery must never rely on an earlier pass's realpath.
class LinkScan {
  readonly #entries = new Map<string, ReturnType<typeof readEntry>>();
  readonly #projectedPaths = createCanonicalProjectedPathCache();
  readonly #scope: WorkspaceWatchScope;

  constructor(scope: WorkspaceWatchScope) {
    this.#scope = scope;
  }

  #walk(
    source: WorkspaceSourceLink,
    spelling: string,
    names: Map<string, string>,
  ): Observation {
    const { root, manifest } = source;
    let directory = root;
    const remaining = path.relative(root, spelling).split('/').toReversed();
    let links = 0;
    while (remaining.length > 0) {
      const part = remaining.pop()!;
      if (!part || part === '.') continue;
      if (part === '..') {
        directory = normalizedParentDirectory(directory);
        // A relative path can spell its own package again via its parent.
        // Do not record or inspect any of the unowned ancestor names.
        while (
          directory !== root &&
          isPathInsideDirectory(root, directory) &&
          remaining.length > 0
        )
          directory = path.resolve(directory, remaining.pop()!);
        if (!isPathInsideDirectory(directory, root)) break;
        continue;
      }
      const name = path.join(directory, part);
      if (this.#scope.sourceScope(name) !== manifest) break;
      if (!this.#entries.has(name)) this.#entries.set(name, readEntry(name));
      const entry = this.#entries.get(name);
      if (!entry) {
        names.set(name, 'missing');
        return { names, missing: name };
      }
      names.set(name, entry.identity);
      if (entry.directory) {
        // A newly arrived tree can introduce a cut before the next discovery.
        if (entry.cut) break;
        directory = name;
      } else if (entry.link === undefined) {
        if (remaining.length === 0 && entry.file)
          return { names, target: name };
        break;
      } else {
        if (++links > 64) break;
        let destination = toPosixPath(entry.link);
        if (path.isAbsolute(destination)) {
          const logical = this.#scope.roots.get(root);
          if (destination === root || destination.startsWith(`${root}/`))
            destination = destination.slice(root.length);
          else if (
            logical &&
            (destination === logical || destination.startsWith(`${logical}/`))
          )
            destination = destination.slice(logical.length);
          else {
            // E.g. /tmp versus /private/tmp on macOS. Only route the
            // projected in-package spelling, never the external prefix.
            // Resolve the link itself first to preserve a literal ".."
            // after another link. A dangling link still needs its payload.
            const resolved = canonicalProjectedPathSync(
              name,
              this.#projectedPaths,
            );
            const projected =
              resolved === name
                ? canonicalProjectedPathSync(destination, this.#projectedPaths)
                : resolved;
            if (!isPathInsideDirectory(projected, root)) break;
            destination = path.relative(root, projected);
          }
          directory = root;
        }
        // Resolve '..' after preceding links, just as the filesystem does.
        remaining.push(...destination.split('/').toReversed());
      }
    }
    return { names };
  }

  read(source: WorkspaceSourceLink): Observation {
    const names = new Map<string, string>();
    const observed = this.#walk(source, source.spelling, names);
    if (observed.missing || observed.target === source.target) return observed;
    // An intermediate link can be outside our watch scope while the
    // endpoint is admitted. Check the canonical path independently, also
    // covering a different on-disk case. Never register the skipped names.
    const physical = canonicalProjectedPathSync(
      source.file,
      this.#projectedPaths,
    );
    return physical !== observed.target &&
      physical !== source.spelling &&
      isPathInsideDirectory(physical, source.root)
      ? this.#walk(source, physical, names)
      : observed;
  }
}

interface Binding {
  readonly source: WorkspaceSourceLink;
  readonly admitted: Observation;
  current: Observation;
  hash?: string;
}

// These names only route an existing Region event to an owned root. Neither
// the real file nor a first missing name acquires ownership or a subscription.
export class SourceLinks {
  readonly #scope: WorkspaceWatchScope;
  readonly #bindings = new Map<string, Binding>();
  readonly #targets = new Map<string, Set<string>>();
  readonly #missing = new Map<string, string>();

  constructor(scope: WorkspaceWatchScope) {
    this.#scope = scope;
  }

  #register(source: WorkspaceSourceLink, admitted: Observation): void {
    this.#bindings.set(source.file, { source, admitted, current: admitted });
    this.#add(source.file, admitted);
  }

  #add(file: string, observation: Observation): void {
    if (observation.missing) this.#missing.set(file, observation.missing);
    else this.#missing.delete(file);
    for (const name of observation.names.keys()) {
      const key = eventKey(name);
      const files = this.#targets.get(key) ?? new Set<string>();
      files.add(file);
      this.#targets.set(key, files);
    }
  }

  #replace(binding: Binding, next: Observation): void {
    const file = binding.source.file;
    for (const prior of binding.current.names.keys()) {
      if (next.names.has(prior)) continue;
      const key = eventKey(prior);
      const targets = this.#targets.get(key);
      if (targets?.delete(file) && targets.size === 0)
        this.#targets.delete(key);
    }
    this.#add(file, next);
    binding.current = next;
  }

  get size(): number {
    return this.#bindings.size;
  }

  collect(files: ReadonlySet<string>, index?: WorkspaceRegionPathIndex): void {
    const scan = new LinkScan(this.#scope);
    for (const file of files) {
      const source = this.#scope.sourceLink(file, index);
      if (!source) continue;
      const admitted = scan.read(source);
      if (admitted.target !== source.target)
        throw new AnalysisInputDriftError(file);
      this.#register(source, admitted);
    }
  }

  // A standalone region refresh (e.g. Proof) knows no new source ownership.
  // Keep only previously owned routes still inside this package and mask.
  retain(previous: SourceLinks, sources: Set<string>): void {
    const scan = new LinkScan(this.#scope);
    for (const { source } of previous.#bindings.values()) {
      const { file, spelling, manifest, root } = source;
      if (
        this.#scope.sourceScope(spelling) !== manifest ||
        this.#scope.directory(path.dirname(manifest)) !== root ||
        this.#scope.ignores(spelling, file)
      )
        continue;
      this.#register(source, scan.read(source));
      sources.add(file);
    }
  }

  has(file: string): boolean {
    return this.#bindings.has(file);
  }

  watches(name: string): boolean {
    return this.#targets.has(eventKey(name));
  }

  // Parcel only attaches inotify to the top of a populated move. The
  // failed draft cannot reopen its Region or certify new descendants.
  uncovered(isDegraded: boolean): Set<string> {
    const names = new Set<string>();
    for (const name of this.#missing.values())
      if (isDegraded || !this.#scope.directory(normalizedParentDirectory(name)))
        names.add(name);
    return names;
  }

  verify(): void {
    const scan = new LinkScan(this.#scope);
    for (const { source, admitted } of this.#bindings.values()) {
      if (!isDeepStrictEqual(scan.read(source), admitted))
        throw new AnalysisInputDriftError(source.file);
    }
  }

  // A failed graph has no draft to publish. Keep the admitted root and
  // advance only the names that can wake it, even across several failures.
  changed(name: string): string[] {
    const files = this.#targets.get(eventKey(name));
    if (!files) return [];
    const scan = new LinkScan(this.#scope);
    const changed: string[] = [];
    let content: string | undefined;
    let replay: LinkScan | undefined;
    // Replacing a missing route and replaying it can mutate this same set.
    const affected = files.values().toArray();
    for (const file of affected) {
      const binding = this.#bindings.get(file)!;
      let next: Observation;
      try {
        next = scan.read(binding.source);
        // Two writes in one filesystem tick can have identical metadata.
        // Only read bytes on a target notification, once for all its aliases.
        if (next.target === name) content ??= digestFile(name).hash;
      } catch {
        // An inaccessible path is not an absent target. Let admission
        // diagnose it and retain the last known route for the next edit.
        this.#missing.delete(file);
        changed.push(file);
        continue;
      }
      const hash = next.target === name ? content : undefined;
      if (
        isDeepStrictEqual(next, binding.current) &&
        (hash === undefined || hash === binding.hash)
      )
        continue;
      binding.hash = hash;
      this.#replace(binding, next);
      // Make the exact name visible before replaying it. A directory and
      // its last file may have arrived together in one coalesced event.
      if (next.missing) {
        replay ??= new LinkScan(this.#scope);
        try {
          const current = replay.read(binding.source);
          if (!isDeepStrictEqual(current, next))
            this.#replace(binding, current);
        } catch {
          this.#missing.delete(file);
        }
      }
      changed.push(file);
    }
    return changed;
  }
}

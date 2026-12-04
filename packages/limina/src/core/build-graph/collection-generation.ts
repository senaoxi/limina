import type { ProjectDependencyCaches } from '../project-dependencies/contracts';

export interface CollectionGeneration {
  readonly generation: number;
  readonly providerGeneration: number;
  readonly runToken: symbol;
}

const owners = new WeakMap<ProjectDependencyCaches, CollectionGeneration>();
const live = new WeakSet<CollectionGeneration>();

export function bindCollectionGeneration(
  caches: ProjectDependencyCaches,
  generation: number,
  providerGeneration: number,
): void {
  retireCollectionGeneration(caches);
  const owner = Object.freeze({
    generation,
    providerGeneration,
    runToken: Symbol(),
  });
  owners.set(caches, owner);
  live.add(owner);
}

export function collectionGeneration(
  caches: ProjectDependencyCaches,
): CollectionGeneration {
  if (!owners.has(caches)) bindCollectionGeneration(caches, 0, 0);
  return owners.get(caches)!;
}

export function restartCollectionGeneration(
  caches: ProjectDependencyCaches,
): void {
  const old = collectionGeneration(caches);
  if (live.has(old))
    bindCollectionGeneration(caches, old.generation, old.providerGeneration);
}

export function retireCollectionGeneration(
  caches: ProjectDependencyCaches,
): void {
  const owner = owners.get(caches);
  if (owner !== undefined) live.delete(owner);
}

export function isCollectionCurrent(owner: CollectionGeneration): boolean {
  return live.has(owner);
}

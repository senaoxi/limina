import type { ProjectDependencyCaches } from '../project-dependencies/contracts';

export interface CollectionGeneration {
  readonly generation: number;
  readonly providerGeneration: number;
  readonly runToken: symbol;
}

const owners = new WeakMap<ProjectDependencyCaches, CollectionGeneration>();
const providers = new WeakMap<CollectionGeneration, { retired: boolean }>();

export function bindCollectionGeneration(
  caches: ProjectDependencyCaches,
  generation: number,
  providerGeneration: number,
): void {
  const current = owners.get(caches);
  if (
    current?.generation === generation &&
    current.providerGeneration === providerGeneration &&
    isCollectionCurrent(current)
  )
    return;
  retireCollectionGeneration(caches);
  const owner = Object.freeze({
    generation,
    providerGeneration,
    runToken: Symbol(),
  });
  owners.set(caches, owner);
  providers.set(owner, { retired: false });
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
  forkCollectionGeneration(caches, caches);
  providers.delete(old);
}

export function retireCollectionGeneration(
  caches: ProjectDependencyCaches,
): void {
  const owner = owners.get(caches);
  const provider = owner && providers.get(owner);
  if (provider) provider.retired = true;
}

export function isCollectionCurrent(owner: CollectionGeneration): boolean {
  return providers.get(owner)?.retired === false;
}

export function forkCollectionGeneration(
  parent: ProjectDependencyCaches,
  child: ProjectDependencyCaches,
): void {
  const original = collectionGeneration(parent);
  const owner = Object.freeze({ ...original, runToken: Symbol() });
  owners.set(child, owner);
  providers.set(owner, providers.get(original)!);
}

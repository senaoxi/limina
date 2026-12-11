import type { DeclarationClosure } from '../typescript-semantic/declaration-closure';
import { createImportRecordIdentity } from '../typescript-semantic/import-record';
import type {
  ProjectDependencyCollection,
  ProjectDependencyRequest,
} from './contracts';
import { createProjectDependencyFailure } from './failure';

function appendItems<T>(target: T[], items: readonly T[]): void {
  for (const item of items) {
    target.push(item);
  }
}

export function addDeclarationProjection(
  collection: ProjectDependencyCollection,
  request: ProjectDependencyRequest,
  closure: DeclarationClosure | undefined,
): void {
  if (closure === undefined) return;
  mergeProjection(collection, closure);
  for (const failure of closure.incomplete)
    collection.failures.push(
      createProjectDependencyFailure({
        request,
        importRecord: failure.occurrence,
        reason: `Declaration closure is incomplete (${failure.reason}): ${failure.fileName}`,
        stage: 'module-resolution',
        identity: JSON.stringify(failure),
      }),
    );
}
function mergeProjection(
  collection: ProjectDependencyCollection,
  closure: DeclarationClosure,
): void {
  const previous = collection.declarationClosure;
  if (previous === undefined) {
    collection.declarationClosure = {
      consumer: closure.consumer,
      entryStates: [...closure.entryStates],
      entries: [...closure.entries],
      links: [...closure.links],
      records: [...closure.records],
      requirements: [...closure.requirements],
      incomplete: [...closure.incomplete],
    };
  } else {
    const offset = previous.entries.length;
    appendItems(previous.entryStates, closure.entryStates);
    appendItems(previous.entries, closure.entries);
    for (const link of closure.links) {
      previous.links.push({
        ...link,
        entry: link.entry + offset,
      });
    }
    appendItems(previous.records, closure.records);
    appendItems(previous.requirements, closure.requirements);
    appendItems(previous.incomplete, closure.incomplete);
  }
}

export function collectionReferenceInputs(
  collection: ProjectDependencyCollection,
): void {
  const eligible = new Set(
    collection.declarationClosure?.requirements.map((input) =>
      createImportRecordIdentity(input.occurrence),
    ),
  );
  const candidates = collection.dependencies.filter(
    (dependency) => dependency.referenceRequirement !== null,
  );
  collection.referenceInputs =
    collection.declarationClosure === undefined
      ? candidates
      : candidates.filter((dependency) =>
          eligible.has(createImportRecordIdentity(dependency.importRecord)),
        );
}

export function effectiveReferenceInputs(
  collection: ProjectDependencyCollection,
): ProjectDependencyCollection['dependencies'] {
  return (
    collection.referenceInputs ??
    collection.dependencies.filter(
      (dependency) => dependency.referenceRequirement !== null,
    )
  );
}

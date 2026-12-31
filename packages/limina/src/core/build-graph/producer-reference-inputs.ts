import { analysisHash } from '#utils/analysis-hash';
import { shouldInferDeclarationReferenceFromImportRecord } from '../import-graph/declaration-reference-evidence';
import type { ReferenceDependency } from '../project-dependencies/reference-facts';
import { qualifiedNativeDependencyTarget } from '../typescript-semantic/native-fact-qualification';
import type { DeclarationRequestScope } from './declaration-context-decisions';
import type { ReferenceImportContext } from './reference-import-types';
import type { SourceProject } from './types';

type Inputs = readonly ReferenceDependency[];
type Indexed = readonly { readonly value: ReferenceDependency }[];

interface Projection {
  signature: string;
  paths: string[];
}

const byIndex = new WeakMap<Indexed, Inputs>();
const byInputs = new WeakMap<Inputs, Projection>();

export function selectReferenceInputs(
  rows: Indexed,
  scope: DeclarationRequestScope,
): Inputs {
  return scope.allSourcesActive
    ? allReferenceInputs(rows)
    : rows.flatMap(({ value }) =>
        scope.isActiveSource(value.importRecord.filePath) ? [value] : [],
      );
}

function allReferenceInputs(rows: Indexed): Inputs {
  const prior = byIndex.get(rows);
  if (prior) return prior;
  const entries = Object.freeze(rows.map((row) => row.value));
  if (Object.isFrozen(rows)) byIndex.set(rows, entries);
  return entries;
}

export function primeReferenceInputs(rows: Indexed): void {
  if (rows.length > 0) projectInputs(allReferenceInputs(rows));
}

function projectInputs(dependencies: Inputs): Projection | undefined {
  const prior = byInputs.get(dependencies);
  if (prior) return prior;
  const paths = new Set<string>();
  const occurrences = [];
  for (const dependency of dependencies) {
    if (dependency.supplementalAssessment) return undefined;
    const requirement = dependency.referenceRequirement;
    if (
      requirement === null ||
      !shouldInferDeclarationReferenceFromImportRecord(dependency.importRecord)
    )
      continue;
    const evidence = dependency.nativeFact?.nativeEvidence;
    const path = dependency.resolvedFilePath;
    paths.add(requirement.targetFileName);
    if (!evidence && dependency.targetKind === 'source') paths.add(path);
    occurrences.push([
      dependency.importRecord,
      requirement,
      path,
      dependency.targetKind,
      evidence
        ? ['native', qualifiedNativeDependencyTarget(evidence)]
        : ['adapter'],
    ]);
  }
  const projection = {
    signature: analysisHash(occurrences),
    paths: [...paths],
  };
  if (Object.isFrozen(dependencies)) byInputs.set(dependencies, projection);
  return projection;
}

// A request can keep the same import and lose its owner. Recheck membership
// and region at each distinct target before skipping target selection.
export function producerReferenceVersion(
  context: ReferenceImportContext,
  project: SourceProject,
  dependencies: Inputs,
): string | undefined {
  const inputs = projectInputs(dependencies);
  if (!inputs) return undefined;
  return analysisHash([
    context.config.rootDir,
    project.checkerName,
    project.dtsConfigPath,
    inputs.signature,
    inputs.paths.map((path) => [
      context.fileOwnerLookup.get(path),
      context.activatedRegions.isInsideActivatedRegion(path),
      context.activatedRegions.isUnownedLocalPath(path),
    ]),
  ]);
}

import { createHash } from 'node:crypto';
import { isDeclarationFile } from '../core/import-graph/declaration-classifier';
import type { ManagedOutputDeclarationLookup } from '../core/import-graph/managed-output-provider';
import type {
  ProjectDependency,
  ProjectDependencyCollection,
  ProjectDependencyObservation,
} from '../core/project-dependencies/contracts';
import { effectiveReferenceInputs } from '../core/project-dependencies/declaration-projection';
import { getDependencyCheckerTarget } from '../core/project-dependencies/evidence';
import { qualifiedNativeDependencyTarget } from '../core/typescript-semantic/native-fact-qualification';
import { qualifyNativeEvidence } from '../domain/analysis/native-context';

export interface GraphFactContext {
  readonly fileOwnerLookup: ReadonlyMap<string, readonly string[]>;
  readonly managedOutputLookup: ManagedOutputDeclarationLookup;
  readonly projectCheckerNamesByPath: ReadonlyMap<string, string>;
}

function consumption(input: ProjectDependency | ProjectDependencyObservation) {
  if (!('importRecord' in input)) return null;
  return [
    input.importRecord,
    'kind' in input ? input.kind : input.resolvedFilePath,
    input.evidence.checker.kind,
    getDependencyCheckerTarget(input.evidence)?.resolvedFileName,
  ];
}

// Only after Core qualifies this generation. Capture policy inputs, including
// the absence of a target, without retaining compiler objects or run identities.
export function graphFactDigest(
  context: GraphFactContext,
  projectPath: string,
  declaration: ProjectDependencyCollection,
  runtime: ProjectDependencyCollection,
): string {
  const checker = context.projectCheckerNamesByPath.get(projectPath);
  const dependencies = declaration.dependencies.map((dependency) => {
    const file = dependency.resolvedFilePath;
    const evidence = dependency.nativeFact?.nativeEvidence;
    return [
      consumption(dependency),
      dependency.referenceRequirement !== null,
      context.fileOwnerLookup.get(file),
      checker && isDeclarationFile(file)
        ? context.managedOutputLookup.resolve(file, checker)
        : null,
      evidence === undefined
        ? null
        : [
            qualifiedNativeDependencyTarget(evidence),
            evidence.coverage?.state === 'uncovered' &&
              qualifyNativeEvidence(
                evidence.origin,
                evidence.origin.context,
                'locked-fact',
              ).eligible,
          ],
    ];
  });
  return createHash('sha256')
    .update(
      JSON.stringify([
        dependencies,
        effectiveReferenceInputs(declaration).map(
          (input) => input.importRecord,
        ),
        runtime.dependencies.map(consumption),
        runtime.observations.map(consumption),
      ]),
    )
    .digest('hex');
}

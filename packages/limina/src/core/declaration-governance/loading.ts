import type { DeclarationLoadingPlan } from '../../domain/analysis/declaration-governance';
import { declarationResponsibility } from '../../domain/analysis/declaration-governance';
import {
  deriveNativeCoverage,
  type NativeCoverage,
} from '../../domain/analysis/native-coverage';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { observeNativeFileIdentity } from '../typescript-semantic/native-file-identity';
import { inDeclarationRegion } from './regions';

export interface DeclarationLoadingDecision {
  readonly allowed: boolean;
  readonly state: NativeCoverage['state'];
  readonly completeness: NativeCoverage['completeness'];
  readonly members: string[];
}

export function evaluateDeclarationLoading(
  plan: DeclarationLoadingPlan,
  rootNames: ReadonlySet<string>,
  fileKey: (file: string) => string,
  file: string,
): DeclarationLoadingDecision {
  const identity = observeNativeFileIdentity(file, plan.coverage.inputVersion);
  const coverage = deriveNativeCoverage(plan.coverage, identity, fileKey);
  const responsibility = declarationResponsibility({
    sourceConfig: plan.sourceConfig,
    root: rootNames.has(fileKey(file)),
    coverage,
  });
  return {
    allowed:
      responsibility.kind === 'local' ||
      (responsibility.kind === 'consumer' &&
        (plan.purpose !== 'graph' ||
          inDeclarationRegion(plan.coverage, file) !== false)),
    state: coverage.state,
    completeness: coverage.completeness,
    members: coverage.members.map((member) => member.configId),
  };
}

/** A policy ceiling; the checker host must still establish a request-causal
 * grant. Resolver filesystem access never uses this source-loading ceiling. */
export function declarationLoadingCeiling(
  plan: DeclarationLoadingPlan,
  roots: readonly string[],
  fileKey: (file: string) => string,
  onDecision?: (file: string, decision: DeclarationLoadingDecision) => void,
): (file: string) => boolean {
  const rootNames = new Set(roots.map(fileKey));
  const decisions = new Map<string, boolean>();
  return (file) => {
    if (plan.purpose === 'type-provider') return true;
    if (!isDeclarationFile(file)) return rootNames.has(fileKey(file));
    const prior = decisions.get(file);
    if (prior !== undefined) return prior;
    const evaluated = evaluateDeclarationLoading(
      plan,
      rootNames,
      fileKey,
      file,
    );
    decisions.set(file, evaluated.allowed);
    onDecision?.(file, evaluated);
    return evaluated.allowed;
  };
}

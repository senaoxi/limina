/**
 * Coverage proof contract. Producers must establish the universe from activated entry
 * selection/solution traversal, before parsing its members. Neither extends
 * inputs nor generated configs become source configs by being read.
 */
import {
  coverageCandidates,
  hasVerifiedIdentity,
} from './native-coverage-members';
import {
  freezeNativeData,
  freezeOwnedNativeData,
  isPublishedNativeData,
} from './native-evidence-freeze';

export interface NativeFileIdentity {
  readonly lexicalPath: string;
  readonly physical:
    | {
        readonly state: 'verified';
        readonly canonicalId: string;
        readonly evidenceId: string;
        readonly inputVersion: string;
      }
    | { readonly state: 'unavailable'; readonly reason: string };
}

export interface SourceConfigUniverse {
  readonly id: string;
  readonly revision: string;
  readonly inputVersion: string;
  readonly selectionEvidenceId: string;
  readonly scopeFingerprint: string;
  readonly sourceConfigIds: readonly string[];
  readonly discovery: 'closed' | 'open';
}

export type SourceConfigEnumeration =
  | {
      readonly configId: string;
      readonly inputVersion: string;
      readonly state: 'enumerated';
      readonly evidenceId: string;
      readonly members: readonly NativeFileIdentity[];
      readonly complete: boolean;
    }
  | {
      readonly configId: string;
      readonly inputVersion: string;
      readonly state: 'failed';
      readonly failureId: string;
      readonly impact:
        | { readonly kind: 'unbounded' }
        | {
            readonly kind: 'proven-exclusion';
            readonly evidenceId: string;
            readonly excludedCanonicalIds: readonly string[];
          };
    };

export interface SourceConfigCoverageIndex {
  readonly universe: SourceConfigUniverse;
  readonly inputVersion: string;
  readonly configurations: readonly SourceConfigEnumeration[];
}

export interface SourceConfigMember {
  readonly configId: string;
  readonly membershipEvidenceId: string;
  readonly match: 'lexical';
}

export interface NativeCoverage {
  readonly universeId: string;
  readonly indexRevision: string;
  readonly inputVersion: string;
  readonly target: NativeFileIdentity;
  readonly members: readonly SourceConfigMember[];
  readonly completeness: 'complete' | 'incomplete';
  readonly gaps: readonly string[];
  readonly state: 'uncovered' | 'unavailable' | 'unique' | 'ambiguous';
}

/**
Compiler-key membership precedes physical binding validation in every config.
*/
export function deriveNativeCoverage(
  index: SourceConfigCoverageIndex,
  target: NativeFileIdentity,
  fileKey: (file: string) => string,
): NativeCoverage {
  const { inputVersion, universe } = index;
  const { universeGaps, candidates } = coverageCandidates(
    index,
    target,
    fileKey,
  );
  const isTargetCurrent = hasVerifiedIdentity(target, inputVersion);
  const gaps = [...universeGaps];
  if (!isTargetCurrent) gaps.push('target-identity-unavailable');
  const members: SourceConfigMember[] = [];
  for (const { config, matches } of candidates) {
    gaps.push(...config.gaps);
    const { enumeration } = config;
    if (enumeration === undefined) continue;
    if (enumeration.state === 'failed') {
      if (!hasProvenExclusion(enumeration.impact, target))
        gaps.push(enumeration.failureId);
      continue;
    }
    if (matches.some((member) => hasConflictingIdentity(member, target)))
      gaps.push('lexical-identity-conflict');
    if (
      isTargetCurrent &&
      matches.some(
        (member) =>
          hasVerifiedIdentity(member, inputVersion) &&
          !hasConflictingIdentity(member, target),
      )
    ) {
      members.push({
        configId: enumeration.configId,
        membershipEvidenceId: enumeration.evidenceId,
        match: 'lexical',
      });
    }
  }
  return freezeOwnedNativeData({
    universeId: universe.id,
    indexRevision: universe.revision,
    inputVersion,
    target: isPublishedNativeData(target) ? target : freezeNativeData(target),
    members,
    completeness: gaps.length === 0 ? 'complete' : 'incomplete',
    gaps,
    state: gaps.includes('lexical-identity-conflict')
      ? 'unavailable'
      : coverageState(members.length, gaps.length === 0),
  });
}

function hasProvenExclusion(
  impact: Extract<SourceConfigEnumeration, { state: 'failed' }>['impact'],
  target: NativeFileIdentity,
): boolean {
  return (
    impact.kind === 'proven-exclusion' &&
    target.physical.state === 'verified' &&
    impact.excludedCanonicalIds.includes(target.physical.canonicalId)
  );
}

function hasConflictingIdentity(
  a: NativeFileIdentity,
  b: NativeFileIdentity,
): boolean {
  return (
    a.physical.state === 'verified' &&
    b.physical.state === 'verified' &&
    a.physical.canonicalId !== b.physical.canonicalId
  );
}

function coverageState(
  count: number,
  isComplete: boolean,
): NativeCoverage['state'] {
  if (count > 1) return 'ambiguous';
  const singleState = (['uncovered', 'unique'] as const)[count]!;
  return isComplete ? singleState : 'unavailable';
}

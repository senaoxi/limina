import type { CheckerName } from '#config/runner';
import type { ImportRecord } from '#core/import-analysis/runner';
import type { DeclarationContextDecision } from '../../domain/analysis/declaration-context';
import type { NativeCoverage } from '../../domain/analysis/native-coverage';
import type { SupplementalResolution } from '../import-analysis/supplemental-resolution';
import type { ReferenceOccurrenceKey } from '../project-dependencies/reference-purpose-index';
import type {
  DeclarationReferenceRequirement,
  NativeDependencyFact,
} from '../typescript-semantic/dependency-fact';
import type { SupplementalAssessment } from './pending-supplemental-assessment';

export type CheckerOwner =
  | { kind: 'pending' }
  | { checker: CheckerName; kind: 'resolved' };

export type FrameworkCheckerName = Extract<
  CheckerName,
  'astro' | 'svelte-check' | 'vue-tsc'
>;

export type SemanticFamily = 'astro' | 'svelte' | 'typescript' | 'vue';

export type SemanticAuthoritySource = 'explicit' | 'config' | 'baseline';

export interface LockedSemanticAuthority {
  family: SemanticFamily;
  kind: 'locked';
  source: SemanticAuthoritySource;
}

export type SemanticAuthority =
  | LockedSemanticAuthority
  | { baseline: 'typescript'; kind: 'pending' };

export type CheckerEvidenceSource =
  | 'explicit'
  | 'config'
  | 'build-closure'
  | 'framework-promotion'
  | 'vue-promotion'
  | 'fallback';

export interface CheckerEvidence {
  checker: CheckerName;
  configPath: string;
  detail: string;
  source: CheckerEvidenceSource;
}

export interface TypeConfigOwnershipState {
  semanticAuthorityUnavailable?: string;
  authoritativeOwner?: CheckerName;
  configPath: string;
  evidence: CheckerEvidence[];
  finalOwner?: CheckerName;
  frameworkPromotion?: {
    readonly checker: FrameworkCheckerName;
  };
  frozenSemanticAuthority?: LockedSemanticAuthority;
  kind: 'type';
  localOwner: CheckerOwner;
  semanticAuthority: SemanticAuthority;
}

export interface SolutionOwnershipState {
  configPath: string;
  declaredConstraint?: CheckerName;
  // Keep nested solutions addressable for output diagnostics after flattening.
  readonly directReferencePaths?: readonly string[];
  kind: 'solution';
  sourceConfigPaths: string[];
}

export interface CheckerDependencyFact {
  supplementalDiscovery?: SupplementalResolution;
  supplementalCoverage?: NativeCoverage;
  supplementalAssessment?: SupplementalAssessment;
  nativeEvidence?: NativeDependencyFact['nativeEvidence'];
  referenceRequirement?: DeclarationReferenceRequirement | null;
  consumerConfigPath: string;
  importRecord: ImportRecord;
  physicalTargetPath: string | null;
  physicalTargetProvenance: 'checker-source' | null;
  typeEvidenceKind:
    | 'ambient'
    | 'checker-source'
    | 'concrete-declaration'
    | 'missing'
    | 'unobserved';
}

export interface CheckerOwnershipPlan {
  coloringInputs?: { version: 1; seeds: Map<string, TypeConfigOwnershipState> };
  declarationContexts?: DeclarationContextDecision[];
  dependencyFactPhase?: 'locked';
  dependencyFacts: CheckerDependencyFact[];
  promotionInputs?: PromotionInput[];
  sourceConfigPathsByEntry: Map<string, string[]>;
  solutions: Map<string, SolutionOwnershipState>;
  typeConfigs: Map<string, TypeConfigOwnershipState>;
}

export interface PromotionInput {
  readonly key: ReferenceOccurrenceKey;
  readonly fact: CheckerDependencyFact;
}

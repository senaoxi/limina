import type {
  AstroSemanticProject,
  VueProjectSemanticIdentity,
} from '#checkers';
import type {
  ImportAnalysisContext,
  ImportRecord,
} from '#core/import-analysis/runner';
import type ts from 'typescript';
import type { DeclarationCompilationEvidence } from '../../domain/analysis/declaration-governance';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { NativeContextArchiveLocator } from '../analysis-cache/context-records';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import type { VueGraphFactReader } from '../analysis-cache/vue-graph-facts';
import type { LockedSemanticAuthority } from '../build-graph/checker-ownership-types';
import type { CoreCollectionRun } from '../build-graph/core-collection-run';
import type { DeclarationContextPolicy } from '../build-graph/declaration-context-policy';
import type { SupplementalAssessment } from '../build-graph/pending-supplemental-assessment';
import type { RequirementDecision } from '../dependency-semantics';
import type { PreparedDependencyFact } from '../framework-semantic/contracts';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { SvelteSemanticProject } from '../svelte-semantic/types';
import type { TypeEvidence } from '../type-evidence/cache';
import type {
  TypeScriptSemanticDependencyContext,
  WorkspaceSourceBoundary,
} from '../typescript-semantic';
import type { DeclarationClosure } from '../typescript-semantic/declaration-closure';

import type {
  DeclarationReferenceRequirement,
  NativeDependencyFact,
} from '../typescript-semantic/dependency-fact';

import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import type { SubscriptionPlan } from '../facts/subscription';
import type { ProjectDependencyEvidence } from './evidence';
import type { NativeObservations } from './native-evidence-retention';
import type { NativeRuntimeReceiptMemo } from './native-runtime-receipts';
import type { PrivateNativeContext } from './private-native-context';
import type { ReferenceGraphFacts } from './reference-facts';
import type { RuntimeSourceResolver } from './runtime-source-resolution';

export interface ProjectSemanticContext {
  analysisChecker?: string;
  virtualFiles?: ReadonlyMap<string, string>;
  astroSemanticProject?: AstroSemanticProject;
  compilerOptions: ts.CompilerOptions;
  configPath: string;
  extensions: readonly string[];
  fileNames: readonly string[];
  generation: number;
  packageRootByFileName: ReadonlyMap<string, string>;
  packageRootDir: string;
  references: readonly ts.ProjectReference[];
  resolverConfigPath: string;
  semanticAuthority: LockedSemanticAuthority;
  sourceConfigPath?: string;
  svelteSemanticProject?: SvelteSemanticProject;
  vueSemanticIdentity?: VueProjectSemanticIdentity;
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}

interface ProjectDependencyBase {
  readonly evidence: ProjectDependencyEvidence;
  nativeFact?: NativeDependencyFact;
  supplementalAssessment?: SupplementalAssessment;
  referenceRequirement: DeclarationReferenceRequirement | null;
  importRecord: ImportRecord;
  resolutionMode: string;
  resolvedFilePath: string;
  targetKind: 'declaration' | 'source';
  typeEvidence?: TypeEvidence;
}

export interface DirectSourceDependency extends ProjectDependencyBase {
  provenance: 'direct-source';
}

export interface MappedSourceDependency extends ProjectDependencyBase {
  framework: 'astro' | 'svelte' | 'vue';
  provenance: 'strict-source-map' | 'compiler-request';
}

export interface SupplementalDependency extends ProjectDependencyBase {
  provenance: 'qualified-supplement';
  supplementalAssessment: SupplementalAssessment;
}
export type ProjectDependency =
  | DirectSourceDependency
  | MappedSourceDependency
  | SupplementalDependency;

export type ProjectDependencyObservation = {
  readonly evidence: ProjectDependencyEvidence;
} & (
  | {
      importRecord: ImportRecord;
      resolutionMode: string;
      kind: 'missing';
      typeEvidence?: Extract<TypeEvidence, { kind: 'missing' }>;
    }
  | {
      importRecord: ImportRecord;
      resolutionMode: string;
      kind: 'resource';
      typeEvidence?: Extract<TypeEvidence, { kind: 'checker-source' }>;
    }
  | {
      // The checker provides types through an ambient module declaration and
      // requires no compiler relation. This proves nothing about a runtime
      // resource; the complete specifier was never reinterpreted as a path.
      importRecord: ImportRecord;
      resolutionMode: string;
      kind: 'semantic-only';
      typeEvidence: Extract<TypeEvidence, { kind: 'ambient' }>;
    }
  | {
      generatedFilePath: string;
      kind: 'unmapped-generated';
      semanticSpecifier: string;
    }
);

export type ProjectDependencyFailureStage =
  | 'dependency-semantics'
  | 'dependency-enumeration'
  | 'generated-script-materialization'
  | 'module-resolution'
  | 'project-materialization'
  | 'resolution-host'
  | 'source-map-ambiguity'
  | 'source-map-mismatch'
  | 'toolchain-compatibility'
  | 'toolchain-resolution';

export interface ProjectDependencyFailure {
  decision?: Extract<RequirementDecision, { state: 'pending' }>;
  readonly evidence: ProjectDependencyEvidence;
  configPath: string;
  framework: 'astro' | 'svelte' | 'typescript' | 'vue';
  identity: string;
  importRecord?: ImportRecord;
  reason: string;
  stage: ProjectDependencyFailureStage;
}

export interface ProjectDependencyCollection {
  declarationEvidence?: DeclarationCompilationEvidence;
  nativeEvidence?: NativeEvidenceSnapshot;
  declarationClosure?: DeclarationClosure;
  referenceInputs?: ProjectDependency[];
  dependencies: ProjectDependency[];
  failures: ProjectDependencyFailure[];
  observations: ProjectDependencyObservation[];
}

export interface ProjectDependencyPreparation {
  declarationClosure?: DeclarationClosure;
  directSourceRecords: ImportRecord[];
  facts: PreparedDependencyFact[];
  failures: ProjectDependencyFailure[];
  observations: ProjectDependencyObservation[];
  ready: boolean;
}

export interface SourceEvidence {
  diagnostics: string[];
  filePath: string;
  records: ImportRecord[];
}

export interface ProjectDependencyRequest {
  // The enclosing locked collection owns any detached dependency rows.
  readonly residentOwner?: 'locked-project';
  vueGraphFacts?: VueGraphFactReader;
  purpose?: 'runtime-source';
  runtimeWork?: {
    fileSlots: number;
    preparationHits: number;
    preparationMisses: number;
    directEvidence: number;
  };
  runtimeFileNames?: readonly string[];
  runtimeSourceResolver?: RuntimeSourceResolver;
  compilationObligationScope?: 'generated-declaration-project-v1';
  caches?: ProjectDependencyCaches;
  context: ProjectSemanticContext;
  importAnalysis: ImportAnalysisContext;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  projectSemanticCacheIdentity?: string;
  typeScriptSemanticContext?: TypeScriptSemanticDependencyContext;
}

export interface NativeContextArchiveBinding
  extends NativeContextArchiveLocator {
  readonly compilationObligationScope: ProjectDependencyRequest['compilationObligationScope'];
}

type NativeConfigContext =
  | {
      readonly kind: 'private';
      readonly reader: PrivateNativeContext;
      readonly runtimeReceipts?: NativeRuntimeReceiptMemo;
    }
  | {
      readonly kind: 'live';
      readonly context: TypeScriptSemanticDependencyContext;
      readonly binding?: NativeContextArchiveBinding;
      readonly compilationObligationScope?: ProjectDependencyRequest['compilationObligationScope'];
    }
  | {
      readonly kind: 'archived';
      readonly binding: NativeContextArchiveBinding;
      readonly runtimeReceipts?: NativeRuntimeReceiptMemo;
    };

export interface ProjectDependencyCaches {
  referenceFacts?: Map<
    string,
    {
      context?: TypeScriptSemanticDependencyContext;
      facts: ReferenceGraphFacts;
      vueIdentity?: VueProjectSemanticIdentity;
    }
  >;
  supplementalAssessments?: SupplementalAssessment[];
  coreCollectionRun?: CoreCollectionRun;
  readonly metrics?: AnalysisMetricsRecorder;
  nativeObservations?: NativeObservations;
  lockedWorkspaceSourceBoundary?: WorkspaceSourceBoundary;
  sourceConfigCoverage?: SourceConfigCoverageIndex;
  declarationContextPolicy?: DeclarationContextPolicy;
  readonly analysisCache?: NativeAnalysisCache;
  readonly subscriptionPlan?: SubscriptionPlan;
  physicalSourceSyntax: Map<
    string,
    { generation: number; sourceText: string; records: ImportRecord[] }
  >;
  projectDependencyCache: Map<string, ProjectDependencyCollection>;
  projectDependencyPreparationCache: Map<string, ProjectDependencyPreparation>;
  sourceEvidenceCache: Map<string, SourceEvidence>;
  typeScriptSemanticFactsCache: Map<
    string,
    TypeScriptSemanticDependencyContext
  >;
  coverageBoundedContexts?: Map<string, TypeScriptSemanticDependencyContext>;
  nativeContextsByConfig?: Map<string, NativeConfigContext>;
  runtimeSourceResolvers?: Map<string, RuntimeSourceResolver>;
  factCounters?: {
    nativeResolutionReuses: number;
    runtimeOnlyResolutions: number;
  };
}

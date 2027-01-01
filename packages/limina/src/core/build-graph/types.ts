import type {
  AstroConfigClosureEntry,
  AstroSemanticProject,
  CheckerProjectConfigCache,
  CheckerProjectParseContext,
} from '#checkers';
import type { ResolvedCheckerConfig } from '#config/runner';
import type { ImportAnalysisContext } from '#core/import-analysis/runner';
import type ts from 'typescript';
import type {
  DeclarationContextDecision,
  DeclarationContextReceipt,
} from '../../domain/analysis/declaration-context';
import type { DeclarationCompilationEvidence } from '../../domain/analysis/declaration-governance';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import type { LiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import type { ArtifactChange, ArtifactPlan } from '../../domain/artifacts/plan';
import type { EpochInputs } from '../analysis-cache/epoch-inputs';
import type { CheckerEntrySelection } from '../checkers/entry-selection';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import type { SvelteSemanticProject } from '../svelte-semantic/types';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../workspace/validated-context';
import type { CandidateBuildPlan } from './analysis-admission';
import type { AnalysisOutcome } from './analysis-outcome';
import type { SourceConfigCandidate } from './auto-checker-types';
import type {
  CheckerOwnershipPlan,
  LockedSemanticAuthority,
  TypeConfigOwnershipState,
} from './checker-ownership-types';
import type {
  GeneratedKnipPackageConfig,
  GeneratedKnipPackageDiagnostic,
} from './generated-knip';
import type { OutputOptions } from './generated/config-readers';
import type { LibraryProjectionReceipt } from './library-projection';
import type { FrozenSemanticProject } from './locked-semantic-project';
import type { GeneratedTsconfigGraphManifest } from './manifest-types';
import type { NativeAnalysisEvidence } from './native-analysis-evidence';
import type { OutputProjectionReceipt } from './output-projection';
import type { SupplementalAssessment } from './pending-supplemental-assessment';
import type { OutputBuildRequest } from './prepare-state';
import type {
  ProducerBuildReceipt,
  ProducerOutputMapping,
} from './producer-receipt';
import type { ReferenceValidation } from './reference-validation';
import type { AutoFrameworkEvidence } from './source-capabilities';
import type { TypeInputProjectionReceipt } from './type-input-projection';

export type { AutoScopeProject } from './auto-checker-types';
export type { GeneratedTsconfigGraphManifest } from './manifest-types';

interface GeneratedDependencyEdgeBase {
  file: string;
  fromChecker: string;
  fromConfigPath: string;
  importedSpecifier: string;
  resolvedFilePath: string;
  toChecker: string;
  toConfigPath: string;
}

export interface DeclarationProviderEdge extends GeneratedDependencyEdgeBase {
  cacheReuse: 'non-reusable' | 'reusable';
  kind: 'declaration-provider';
}

export interface FrameworkScheduleEdge extends GeneratedDependencyEdgeBase {
  kind: 'framework-schedule';
}
export interface FrameworkDeclarationEdge extends GeneratedDependencyEdgeBase {
  kind: 'framework-declaration';
}

export type GeneratedDependencyEdge =
  | DeclarationProviderEdge
  | FrameworkScheduleEdge
  | FrameworkDeclarationEdge;

export type GeneratedBuildModuleKind = 'project' | 'solution';

export interface GeneratedBuildModuleManifest {
  kind: GeneratedBuildModuleKind;
  path: string;
}

export interface GeneratedBuildModule {
  kind: GeneratedBuildModuleKind;
  path: string;
}

export interface GeneratedOutputDeclarationCopyContext {
  fileNames: string[];
  outDir: string;
  rootDir: string;
  sourceConfigPath: string;
}
/**
Shared artifact data does not establish complete workspace admission.
*/
interface TsconfigGraphArtifacts {
  producerBuildReceipt?: ProducerBuildReceipt;
  auxiliaryArtifacts?: {
    namespace: LiminaArtifactNamespace;
    plan: ArtifactPlan;
    retiring: boolean;
    replan: () => Promise<{
      namespace: LiminaArtifactNamespace;
      plan: ArtifactPlan;
    }>;
  }[];
  dependencyAnalysis?: DependencyAnalysisResult;
  sourceConfigCoverage?: SourceConfigCoverageIndex;
  outputProjections?: OutputProjectionReceipt[];
  typeInputProjections?: TypeInputProjectionReceipt[];
  libraryProjections?: LibraryProjectionReceipt[];
  artifactPlan: ArtifactPlan;
  changed: boolean;
  checkers: ResolvedCheckerConfig[];
  manifestPath: string;
  checkerEntries: Map<string, string>;
  configToOutputBuild: Map<string, Map<string, GeneratedBuildModule>>;
  outputDeclarationCopies: Map<
    string,
    Map<string, GeneratedOutputDeclarationCopyContext[]>
  >;
  sourceToBuild: Map<string, Map<string, GeneratedBuildModule>>;
  sourceToDts: Map<string, Map<string, string>>;
  dtsToSource: Map<string, Map<string, string>>;
  generatedKnipConfigs: GeneratedKnipPackageConfig[];
  generatedKnipDiagnostics: GeneratedKnipPackageDiagnostic[];
  governedSources: Map<string, Map<string, GovernedSourceUnit>>;
  dependencyEdges: GeneratedDependencyEdge[];
  manifest: GeneratedTsconfigGraphManifest;
  ownershipPlan: CheckerOwnershipPlan;
  generatedFiles: ReadonlyMap<string, string>;
}

export interface GeneratedTsconfigGraphResult extends TsconfigGraphArtifacts {
  purpose: 'complete';
}

export interface ProducerBuildPlan extends TsconfigGraphArtifacts {
  declarationOutputs?: readonly ProducerOutputMapping[];
  purpose: 'producer-build';
}

// A Source check reads routing and compiler inputs. Only the other purposes
// can earn a candidate seal and be applied as a build.
export interface SourceGovernanceGraph extends TsconfigGraphArtifacts {
  purpose: 'source';
}
export type SourceCheckGraph =
  | GeneratedTsconfigGraphResult
  | SourceGovernanceGraph;

export type PreparedTsconfigGraph =
  | GeneratedTsconfigGraphResult
  | ProducerBuildPlan;
export type AnalyzedTsconfigGraph =
  | PreparedTsconfigGraph
  | SourceGovernanceGraph;

export interface PrepareGeneratedTsconfigGraphOptions {
  coreAnalysisWork?: string;
  outputBuild?: OutputBuildRequest;
  retainCoreRelations?: boolean;
  precomputedCheckerSelection?: ObservedCheckerSelection;
  producerBuildReceipt?: ProducerBuildReceipt;
  artifactNamespace: LiminaArtifactNamespace;
  importAnalysisContext?: ImportAnalysisContext;
  projectDependencyCaches?: ProjectDependencyCaches;
  projectConfigCache?: CheckerProjectConfigCache;
  workspaceContext?: ValidatedWorkspaceContext;
  workspacePathIndex?: WorkspaceRegionPathIndex;
}

export interface SourceProjectExecutionConfig {
  readonly configPath: string;
  readonly options: ts.CompilerOptions;
  readonly references: readonly ts.ProjectReference[];
  readonly virtualFiles: ReadonlyMap<string, string>;
}

export interface SourceProject {
  analysisGeneration?: number;
  executionConfig?: SourceProjectExecutionConfig;
  outputProjections?: OutputProjectionReceipt[];
  typeInputProjections?: TypeInputProjectionReceipt[];
  libraryProjections?: LibraryProjectionReceipt[];
  virtualFiles?: ReadonlyMap<string, string>;
  checkerName: ResolvedCheckerConfig['name'];
  configPath: string;
  configClosure: AstroConfigClosureEntry[];
  context: CheckerProjectParseContext;
  dtsConfigPath: string;
  fileNames: string[];
  frameworkPromotion?: TypeConfigOwnershipState['frameworkPromotion'];
  ownedFileNames: string[];
  outputConfigPath: string;
  outputOptions: OutputOptions | null;
  outputReferences: Set<string>;
  packageRootDir: string;
  options: ts.CompilerOptions;
  references: Set<string>;
  selectedDeclarationReferences?: Set<string>;
  sourceConfigReferences: readonly ts.ProjectReference[];
  readSvelteSourceConfig?: SvelteSemanticProject['readSourceConfig'];
  semanticAuthority: LockedSemanticAuthority;
}

export interface FrameworkCapabilityDescriptor {
  executionConfigPath?: string;
  family: 'astro' | 'svelte';
  packageRootDir: string;
  sourceConfigPath: string;
}

export type SourceBuildProjection =
  | {
      dtsConfigPath: string;
      kind: 'declaration-project';
    }
  | {
      buildConfigPath: string;
      kind: 'transparent-solution';
    }
  | {
      buildConfigPath: string;
      dtsConfigPath: string;
      kind: 'wrapped-project';
    }
  | {
      kind: 'framework-checker';
    };

export interface GovernedSourceUnit {
  executionConfig?: SourceProjectExecutionConfig;
  checkConfigPath?: string;
  checkReferences?: Set<string>;
  astroSemanticProject?: AstroSemanticProject;
  buildProjection: SourceBuildProjection;
  configPath: string;
  context: CheckerProjectParseContext;
  declarationFileNames: string[];
  declarationReferences: Set<string>;
  frameworkCapabilities: FrameworkCapabilityDescriptor[];
  frameworkPromotion?: TypeConfigOwnershipState['frameworkPromotion'];
  ownedFileNames: string[];
  packageRootDir: string;
  primaryCheckerName: ResolvedCheckerConfig['name'];
  semanticAuthority: LockedSemanticAuthority;
  svelteSemanticProject?: SvelteSemanticProject;
}

export interface SolutionProject {
  buildConfigPath: string;
  checkerName: string;
  configPath: string;
  packageRootDir: string;
  references: Set<string>;
}

export interface OutputSolutionProject {
  buildConfigPath: string;
  checkerName: string;
  configPath: string;
  packageRootDir: string;
  references: Set<string>;
}

export interface CheckerSourceConfigCollection {
  buildModulesBySourcePath: Map<string, GeneratedBuildModule>;
  entryConfigPaths: Set<string>;
  incompleteTopology: boolean;
  projectConfigPaths: Set<string>;
  packageRootBySourcePath: Map<string, string>;
  rootConfigPaths: string[];
  solutionConfigPaths: Set<string>;
  crossCheckerReferences: CrossCheckerSourceReference[];
  solutionReferencesBySourcePath: Map<string, string[]>;
}

export interface CrossCheckerSourceReference {
  fromConfigPath: string;
  toChecker: ResolvedCheckerConfig['name'];
  toConfigPath: string;
}

export interface GeneratedGraphWriteContext {
  outputRoot?: string;
  changes: ArtifactChange[];
  changed: boolean;
  expectedFiles: Set<string>;
  files: Map<string, string>;
  rootDir: string;
}

export interface PreparedCheckerGraph {
  checker: ResolvedCheckerConfig;
  collection: CheckerSourceConfigCollection;
  entryPath: string;
  governedSources: GovernedSourceUnit[];
  dependencyEdges: GeneratedDependencyEdge[];
  primaryProjects: SourceProject[];
  projects: SourceProject[];
  rootBuildPaths: string[];
  solutions: SolutionProject[];
}

export interface ResolvedCheckerEntrySelection {
  sourceConfigPaths?: string[];
  checker: ResolvedCheckerConfig;
  selection: CheckerEntrySelection;
}

export type CoreAnalysisPhase =
  | 'dependency-analysis'
  | 'ownership-discovery'
  | 'ownership-finalization';

export interface CoreAnalysisPhaseHandle {
  fail(): void;
  pass(): void;
}

export type CoreAnalysisPhaseObserver = (
  phase: CoreAnalysisPhase,
) => CoreAnalysisPhaseHandle | undefined;

export interface CheckerSelectionResolution {
  frozenProjectsByConfigPath: ReadonlyMap<string, FrozenSemanticProject>;
  ownershipPlan: CheckerOwnershipPlan;
  selections: ResolvedCheckerEntrySelection[];
}

export interface ObservedCheckerSelection extends CheckerSelectionResolution {
  readonly inputs: EpochInputs;
}

export interface CheckerOutputGraph {
  configToOutputBuild: Map<string, GeneratedBuildModule>;
  outputDeclarationCopies: Map<string, GeneratedOutputDeclarationCopyContext[]>;
  outputProjects: SourceProject[];
  outputSolutions: OutputSolutionProject[];
}

export interface SemanticSourceRelation {
  fromConfigPath: string;
  toConfigPath: string;
  file: string;
  specifier: string;
}

export interface ReferencePackageRequest {
  consumerProject: string;
  providerProject: string;
  file: string;
  specifier: string;
}

export interface DependencyAnalysisResult {
  packageRequests?: ReferencePackageRequest[];
  /** Current compiler relations can be determined while migration comparison
   * must preserve explicit references for unresolved source requests. */
  unresolvedDependencies?: {
    sourceConfig: string;
    file: string;
    line: number;
    specifier: string;
  }[];
  declarationEvidence?: DeclarationCompilationEvidence[];
  supplementalAssessments?: readonly SupplementalAssessment[];
  referenceValidation?: ReferenceValidation;
  declarationContexts?: DeclarationContextDecision[];
  // Raw observations outside the selected declaration responsibility for this graph.
  inactiveDeclarationRequests?: string[];
  declarationValidation?: {
    state: 'admitted' | 'denied' | 'unavailable';
    diagnostics: string[];
    receipts: DeclarationContextReceipt[];
  };
  candidate?: CandidateBuildPlan;
  outcome?: AnalysisOutcome;
  nativeEvidence?: NativeAnalysisEvidence[];
  complete: boolean;
  facts: SemanticSourceRelation[];
  diagnostics: string[];
}

export interface InferredProjectReferenceCollection {
  analysis: DependencyAnalysisResult;
  problems: string[];
  dependencyEdges: GeneratedDependencyEdge[];
}

export type ProviderSelectionResult =
  | {
      kind: 'selected';
      project: SourceProject;
      reason: string;
    }
  | {
      candidates: SourceProject[];
      kind: 'missing';
      reason: string;
    }
  | {
      candidates: SourceProject[];
      kind: 'ambiguous';
      reason: string;
    }
  | {
      candidates: SourceProject[];
      kind: 'unsafe-cross-engine';
      reason: string;
    };

export interface AutoScope {
  authoritativeChecker?: ResolvedCheckerConfig['name'];
  collection: CheckerSourceConfigCollection;
  entryConfigPath: string;
  frameworkEvidence: AutoFrameworkEvidence[];
  candidates: SourceConfigCandidate[];
}

export function hasGovernedSources(
  generatedGraph: SourceCheckGraph | undefined,
): generatedGraph is SourceCheckGraph {
  return (
    generatedGraph !== undefined &&
    generatedGraph.governedSources instanceof Map &&
    generatedGraph.governedSources
      .values()
      .some((governedSources) => governedSources.size > 0)
  );
}

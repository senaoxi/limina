import type {
  AstroSemanticProject,
  CheckerProjectParseContext,
  ResolvedCheckerModuleName,
  VueProjectSemanticIdentity,
  VueSourceProfile,
} from '#checkers';
import type { ResolverFactory } from 'oxc-resolver';
import type ts from 'typescript';
import type { CheckerRequestInventory } from '../../domain/analysis/declaration-governance';
import type { VueGraphFactReader } from '../analysis-cache/vue-graph-facts';
import type { AstroSemanticContextManager } from '../astro-semantic/context';
import type { FrameworkCompilerRequest } from '../framework-semantic/compiler-requests';
import type {
  FrameworkSemanticDependencyPreparation,
  FrameworkSemanticEvidence,
  FrameworkSemanticFailure,
} from '../framework-semantic/contracts';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { ComponentScope } from '../svelte-semantic/component-history';
import type { SvelteSemanticContextManager } from '../svelte-semantic/context';
import type { SvelteSemanticProject } from '../svelte-semantic/types';
import type {
  TypeScriptSemanticResolutionContext,
  WorkspaceSourceBoundary,
} from '../typescript-semantic';
import type { DeclarationEntry } from '../typescript-semantic/declaration-closure';
import type { VueSemanticContextManager } from '../vue-semantic/context';
import type { VueDependencyObservation } from '../vue-semantic/dependency-observation';
import type { ImportRuntimeResolutionEvidence } from './evidence';
import type { ImportRecord } from './records';
import type { SemanticEligibility } from './semantic-eligibility';
import type {
  SupplementalResolution,
  SupplementalResolutionRequest,
} from './supplemental-resolution';

export interface ModuleResolutionPair {
  oxc: string | null;
  semanticEvidence?: FrameworkSemanticEvidence;
  semanticFailure?: FrameworkSemanticFailure;
  typescript: ResolvedCheckerModuleName | null;
}

export interface CanonicalImportResolutionEvidence {
  eligibility: SemanticEligibility;
  oxcResolvedFilePath: string | null;
  runtimeEvidence: ImportRuntimeResolutionEvidence;
  semanticEvidence?: FrameworkSemanticEvidence;
  semanticFailure?: FrameworkSemanticFailure;
  typeScriptResolution: ResolvedCheckerModuleName | null;
}

export interface ImportResolveContextFields
  extends Pick<
    CheckerProjectParseContext,
    'checkerPresets' | 'extensions' | 'vueSemanticIdentity'
  > {
  astroSemanticProject?: AstroSemanticProject;
  configPath?: string;
  resolverConfigPath?: string;
  semanticFamily?: 'astro' | 'svelte' | 'typescript' | 'vue';
  svelteSemanticProject?: SvelteSemanticProject;
  typeScriptSemanticContext?: TypeScriptSemanticResolutionContext;
}

export type ImportResolveContextInput = ImportResolveContextFields | string[];

export type ImportResolutionArguments = [
  specifier: string,
  containingFile: string,
  options: ts.CompilerOptions,
  contextOrExtensions?: ImportResolveContextInput,
];

export type ImportRecordResolutionArguments = [
  importRecord: ImportRecord,
  containingFile: string,
  options: ts.CompilerOptions,
  contextOrExtensions?: ImportResolveContextInput,
];

export type StandaloneInternalImportArguments = [
  specifier: string,
  containingFile: string,
  options: ts.CompilerOptions,
  contextOrExtensions?: ImportResolveContextInput,
  analysisContext?: ImportAnalysisContext,
];

export interface ImportAnalysisContext {
  restoreVueGraphFacts?: (
    identity: VueProjectSemanticIdentity,
  ) => VueGraphFactReader | undefined;
  observeSvelteNativeComponentRequests?: (
    project: SvelteSemanticProject,
  ) => FrameworkCompilerRequest[];
  prewarmSvelteComponents?: (options: {
    scope?: ComponentScope;
    fileNames: readonly string[];
    project: SvelteSemanticProject;
  }) => void;
  collectCheckerRequestInventory?: (
    context: ImportResolveContextFields,
  ) => CheckerRequestInventory | undefined;
  resolveSupplementalImport?: (
    request: SupplementalResolutionRequest,
  ) => SupplementalResolution;
  collectCheckerSourceRecords?: (options: {
    context: ImportResolveContextFields;
    filePath: string;
  }) => readonly ImportRecord[] | undefined;
  collectCheckerRuntimeSourceRecords?: (options: {
    context: ImportResolveContextFields;
    filePath: string;
  }) => readonly ImportRecord[] | undefined;
  prewarmAstroRuntimeQueries?: (options: {
    dependencyTargets?: readonly string[];
    fileNames?: readonly string[];
    managedOutputLookup?: ManagedOutputDeclarationLookup;
    project: AstroSemanticProject;
    supportInputBoundary?: WorkspaceSourceBoundary;
    supportRecords?: readonly ImportRecord[];
  }) => void;
  replayAstroProgramReads?: (
    project: AstroSemanticProject,
    rootFiles: readonly string[],
    callerDefaultLibraryDirectory?: string,
  ) => boolean;
  prewarmVueRuntimeQueries?: (options: {
    identity: VueProjectSemanticIdentity;
    fileNames: readonly string[];
  }) => void;
  collectCheckerTypeEnvironmentEntries?: (
    context: ImportResolveContextFields,
  ) => readonly DeclarationEntry[];
  collectCheckerSupportInputs?: (
    context: ImportResolveContextFields,
  ) => readonly { filePath: string; records: readonly ImportRecord[] }[];
  observeCheckerDependency?: (options: {
    context: ImportResolveContextFields;
    importRecord: ImportRecord;
    resolution: CanonicalImportResolutionEvidence;
  }) => VueDependencyObservation;
  clearOxcResolverCaches?: () => void;
  collectImportsFromFile: (
    filePath: string,
    packageRootDirectory: string,
    sourceProfile?: VueSourceProfile,
  ) => ImportRecord[];
  dispose?: () => void;
  prepareCheckerSemanticDependencies: (options: {
    supportInputBoundary?: WorkspaceSourceBoundary;
    context: ImportResolveContextFields;
    filePath: string;
    includeRuntimeOnly?: boolean;
    managedOutputLookup?: ManagedOutputDeclarationLookup;
  }) => FrameworkSemanticDependencyPreparation;
  resolveCheckerRuntimeImportEvidence?: (options: {
    compilerOptions: ts.CompilerOptions;
    context: ImportResolveContextFields;
    importRecord: ImportRecord;
  }) => CanonicalImportResolutionEvidence | undefined;
  resolveCheckerImportEvidence: (
    ...arguments_: ImportRecordResolutionArguments
  ) => CanonicalImportResolutionEvidence;
  resolveInternalImport: (
    ...arguments_: ImportResolutionArguments
  ) => string | null;
  resolveImportEvidence: (
    ...arguments_: ImportRecordResolutionArguments
  ) => CanonicalImportResolutionEvidence;
  resolveOxcImport: (...arguments_: ImportResolutionArguments) => string | null;
  resolveModulePair: (
    ...arguments_: ImportResolutionArguments
  ) => ModuleResolutionPair;
  resolveTypeScriptImport: (
    ...arguments_: ImportResolutionArguments
  ) => ResolvedCheckerModuleName | null;
}

export interface CreateImportAnalysisContextOptions {
  astroSemanticContexts?: AstroSemanticContextManager;
  metrics?: ImportAnalysisMetricsRecorder;
  projectRootDir?: string;
  svelteSemanticContexts?: SvelteSemanticContextManager;
  vueSemanticContexts?: VueSemanticContextManager;
}

export interface ImportAnalysisMetricsRecorder {
  record(measurement: {
    readonly count?: number;
    readonly kind?: string;
    readonly name:
      | 'astro-candidate-count'
      | 'astro-context-dispose'
      | 'astro-context-materialize'
      | 'astro-context-reuse'
      | 'astro-semantic-cache-hit'
      | 'astro-semantic-cache-miss'
      | 'astro-semantic-failure'
      | 'astro-semantic-host-resolution'
      | 'import-resolution-cache-hit'
      | 'import-resolution-cache-miss'
      | 'internal-import-resolution'
      | 'module-resolution-index-hit'
      | 'module-resolution-index-miss'
      | 'module-resolution-request'
      | 'oxc-resolution'
      | 'oxc-resolver-factory-create'
      | 'oxc-resolver-factory-hit'
      | 'provider-cache-hit'
      | 'provider-cache-miss'
      | 'source-parse'
      | 'source-read'
      | 'typescript-module-resolution-cache-hit'
      | 'typescript-module-resolution-cache-miss'
      | 'typescript-resolution';
    readonly provider?: string;
  }): void;
}

export interface OxcResolverProfileIdentity {
  readonly conditionNames: readonly string[];
  readonly configPath: string;
  readonly extensions: readonly string[];
  readonly id: string;
  readonly packageJsonExportsAndImports: boolean;
  readonly preserveSymlinks: boolean;
}

export type ResolvedImportContext = CheckerProjectParseContext & {
  astroSemanticProject?: AstroSemanticProject;
  configPath?: string;
  resolverConfigPath?: string;
  semanticFamily?: 'astro' | 'svelte' | 'typescript' | 'vue';
  svelteSemanticProject?: SvelteSemanticProject;
  typeScriptSemanticContext?: TypeScriptSemanticResolutionContext;
};

export interface LazyModuleResolutionRecord {
  hasInternalImportResult: boolean;
  hasOxcResult: boolean;
  hasTypeScriptResult: boolean;
  internalImportResult: string | null;
  oxcResult: string | null;
  typeScriptResult: ResolvedCheckerModuleName | null;
}

export interface NormalizedModuleResolutionRequest {
  compilerOptions: ts.CompilerOptions;
  containingFile: string;
  context: ResolvedImportContext;
  record: LazyModuleResolutionRecord;
  resolverIdentity: number;
  specifier: string;
}

export interface ImportAnalysisCaches {
  importsCache: Map<string, ImportRecord[]>;
  importsPromiseCache: Map<string, Promise<ImportRecord[]>>;
  canonicalResolutionIndex: Map<string, CanonicalImportResolutionEvidence>;
  checkerResolutionIndex: Map<number, Record<string, ModuleResolutionPair>>;
  moduleResolutionIndex: Map<string, LazyModuleResolutionRecord>;
  moduleResolverIdentityCache: Map<string, number>;
  nextModuleResolverIdentity: number;
  resolverCache: Map<string, ResolverFactory>;
  sourceTextCache: Map<string, string>;
  typeScriptModuleResolutionCache: Map<string, ts.ModuleResolutionCache>;
}

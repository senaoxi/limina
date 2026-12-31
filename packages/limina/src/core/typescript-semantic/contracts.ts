import type { ResolvedCheckerModuleName } from '#checkers';
import type ts from 'typescript';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { ImportRecord } from '../import-analysis/records';
import type { DeclarationEntry } from './declaration-closure';
import type { NativeDependencyFact } from './dependency-fact';
import type { FileDependencyFacts } from './file-dependency-facts';
import type { NativeContextInventory } from './native-context-inventory';
import type { NativeFileRequest } from './native-file-requests';
import type { WorkspaceSourceBoundary } from './workspace-source-boundary';

export type TypeScriptSemanticChannel =
  | 'environment-pragma'
  | 'jsx-runtime'
  | 'lib-environment'
  | 'module'
  | 'triple-slash-path'
  | 'triple-slash-types';

export type TypeScriptSemanticAdmissionMode =
  | 'full-program'
  | 'root-facts'
  | 'coverage-bounded';

export interface TypeScriptSemanticProject {
  loadingCeiling?: (file: string, localImporter?: string) => boolean;
  coverageConfigPath?: string;
  sourceConfigPath?: string;
  /**
  Candidate-only observation; never restored as source-analysis authority.
  */
  declarationContextValidation?: {
    sourceConfig: string;
    allowedDeclarations: readonly string[];
  };
  compilationObligationScope?: 'generated-declaration-project-v1';
  analysisBinding?: {
    phase: 'pending' | 'locked';
    checker: string;
    workspaceSourceBoundaryIdentity?: string;
  };
  virtualFiles?: ReadonlyMap<string, string>;
  /**
   * Identity of a generated output candidate's complete staged input view.
   */
  stagedOutputIdentity?: string;
  admissionMode?: TypeScriptSemanticAdmissionMode;
  configPath: string;
  fileNames: readonly string[];
  options: ts.CompilerOptions;
  projectReferences?: readonly ts.ProjectReference[];
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}

export interface TypeScriptSemanticResolution {
  channel: TypeScriptSemanticChannel;
  identity: string;
  redirectedReferenceIdentity: string | null;
  resolutionMode: ts.ResolutionMode | undefined;
  target: ResolvedCheckerModuleName | null;
}

export interface TypeScriptSemanticResolutionContext {
  readonly identity: string;
  resolveImportRecord(importRecord: ImportRecord): TypeScriptSemanticResolution;
  readImportResolution?(
    importRecord: ImportRecord,
  ): TypeScriptSemanticResolution;
}

export interface TypeScriptSemanticDependencyContext
  extends TypeScriptSemanticResolutionContext {
  readonly nativeEvidence?: NativeEvidenceSnapshot;
  readonly nativeInventory?: NativeContextInventory;
  getNativeFileRequests?(
    file: string,
    access?: 'borrow-owned',
  ): readonly NativeFileRequest[];
  getFileDependencyFacts?(fileName: string): FileDependencyFacts | undefined;
  getTypeEnvironmentEntries?(): readonly DeclarationEntry[];
  readTypeEnvironmentEntries?(): readonly DeclarationEntry[];
  getContributionFileNames?(): readonly string[];
  getDependencyFact(importRecord: ImportRecord): NativeDependencyFact;
  readDependencyFact?(importRecord: ImportRecord): NativeDependencyFact;
  findDependencyFact?(
    importRecord: ImportRecord,
  ): NativeDependencyFact | undefined;
  findReadonlyDependencyFact?(
    importRecord: ImportRecord,
  ): NativeDependencyFact | undefined;
  getImportRecords(fileName: string): readonly ImportRecord[];
  readImportRecords?(fileName: string): readonly ImportRecord[];
  hasSourceFile(fileName: string): boolean;
  getCollectedDependencyFacts?(): ReadonlyMap<string, NativeDependencyFact>;
}

export interface TypeScriptSemanticContext
  extends TypeScriptSemanticDependencyContext {
  readonly program: ts.Program;
  getCollectedDependencyFacts?(): ReadonlyMap<string, NativeDependencyFact>;
  dispose(): void;
  getSourceFile(fileName: string): ts.SourceFile | undefined;
  getSymbolAtImportRecord(importRecord: ImportRecord): ts.Symbol | undefined;
}

import type { ResolvedLiminaConfig } from '#config/runner';
import type { ProjectInfo } from '#core/import-graph/context';
import type { WorkspacePackage } from '#core/workspace/actions';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import type { CheckCounter } from '../execution/stats';
import type { SourceImportInput } from '../governance/source-imports';
import type { SourceFinding } from './findings';
import { addImportRecordProblems } from './import-record-validation';
import { addResourceModuleProblems } from './resource-module-findings';
import { addDeniedDependencyImportProblems } from './rule-findings';
import type { NormalizedSourceRules } from './rule-types';
import type {
  CompiledImportAuthorityAllowRule,
  CompiledRuntimeModuleRules,
} from './source-types';

export interface SourceImportOptions {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  importAuthorityAllowRules: CompiledImportAuthorityAllowRule[];
  packages: WorkspacePackage[];
  pathIndex: WorkspaceRegionPathIndex;
  findings: SourceFinding[];
  rootPackage: WorkspacePackage | null;
  runtimeModuleRules: CompiledRuntimeModuleRules;
  sourceRules: NormalizedSourceRules;
  workspaceLookup: WorkspaceLookupIndex;
}

export function addSourceImportProblem(options: {
  base: SourceImportOptions;
  checkerName?: string;
  collected: SourceImportInput;
  project: Pick<ProjectInfo, 'configPath' | 'resolverConfigPath'>;
}): void {
  const { base, collected, project } = options;
  const { importRecord } = collected;
  const { filePath } = importRecord;
  const owner = base.workspaceLookup.findOwnerForFile(filePath);
  if (owner === null) return;

  base.checks.add();
  addDeniedDependencyImportProblems({
    checkerName: options.checkerName,
    config: base.config,
    findings: base.findings,
    importRecord,
    owner,
    project,
    resolvedFilePath: collected.resolvedFilePath,
    sourceRules: base.sourceRules,
    workspaceLookup: base.workspaceLookup,
  });
  const resources = collected.resources ?? [];
  for (const resource of resources) {
    addResourceModuleProblems({
      config: base.config,
      configPath: project.configPath,
      findings: base.findings,
      importRecord,
      owner,
      resource,
    });
  }
  addImportRecordProblems({
    config: base.config,
    importAuthorityAllowRules: base.importAuthorityAllowRules,
    importRecord,
    owner,
    packages: base.packages,
    pathIndex: base.pathIndex,
    findings: base.findings,
    resolvedFilePath: collected.resolvedFilePath,
    rootPackage: base.rootPackage,
    runtimeModuleRules: base.runtimeModuleRules,
    workspaceLookup: base.workspaceLookup,
  });
}

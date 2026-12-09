import type { ResolvedLiminaConfig } from '#config/runner';
import type { ProjectInfo } from '#core/import-graph/context';
import type { WorkspacePackage } from '#core/workspace/actions';
import type {
  ResourceProjectFacts,
  ResourceProjectImport,
} from '../core/facts/resource';
import type { SourceProjectFacts } from '../core/facts/source-projects';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import type { CheckCounter } from '../execution/stats';
import type { SourceFinding } from './findings';
import { addImportRecordProblems } from './import-record-validation';
import { addResourceModuleProblems } from './resource-module-findings';
import type {
  CompiledImportAuthorityAllowRule,
  CompiledRuntimeModuleRules,
  SourceProjectEntry,
} from './source-types';

interface SourceImportOptions {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  importAuthorityAllowRules: CompiledImportAuthorityAllowRule[];
  packages: WorkspacePackage[];
  pathIndex: WorkspaceRegionPathIndex;
  findings: SourceFinding[];
  rootPackage: WorkspacePackage | null;
  runtimeModuleRules: CompiledRuntimeModuleRules;
  workspaceLookup: WorkspaceLookupIndex;
}

function processCollectedImport(options: {
  base: SourceImportOptions;
  collected: ResourceProjectImport;
  project: ProjectInfo;
  resourceFacts: ResourceProjectFacts;
}): void {
  const { base, collected, project, resourceFacts } = options;
  const { importRecord } = collected;
  const { filePath } = importRecord;
  const owner = base.workspaceLookup.findOwnerForFile(filePath);
  if (owner === null) return;

  base.checks.add();
  const resources = resourceFacts.get(collected) ?? [];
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
    filePath,
    importAuthorityAllowRules: base.importAuthorityAllowRules,
    importRecord,
    owner,
    packages: base.packages,
    pathIndex: base.pathIndex,
    findings: base.findings,
    project,
    resolvedFilePath:
      'resolvedFilePath' in collected ? collected.resolvedFilePath : null,
    rootPackage: base.rootPackage,
    runtimeModuleRules: base.runtimeModuleRules,
    workspaceLookup: base.workspaceLookup,
  });
}

export function addSourceImportProblems(
  options: SourceImportOptions & {
    facts: SourceProjectFacts;
    entry: SourceProjectEntry;
  },
): void {
  const {
    entry: { project },
    facts,
  } = options;
  for (const imports of [
    facts.runtime.dependencies,
    facts.runtime.observations,
  ]) {
    for (const collected of imports) {
      if (!('importRecord' in collected)) continue;
      processCollectedImport({
        base: options,
        collected,
        project,
        resourceFacts: facts.resources,
      });
    }
  }
}

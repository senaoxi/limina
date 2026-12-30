import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import type { ProjectInfo } from '#core/import-graph/context';
import type { WorkspacePackage } from '#core/workspace/actions';
import {
  isBarePackageSpecifier,
  isPackageImportSpecifier,
  isRelativeSpecifier,
} from '#utils/module-specifier';
import { currentProfile } from '../application/analysis/observability';
import { findWorkspaceExportMatch } from '../core/packages/authority';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import type { CheckCounter } from '../execution/stats';
import { hashGovernanceInput } from '../governance/digests';
import { getResolvedPackageName } from '../governance/import-resolution';
import type { SourceImportInput } from '../governance/source-imports';
import { addBarePackageImportProblems } from './bare-package-imports';
import type { SourceFinding } from './findings';
import { authorityInputs, projectDenySelection } from './import-evidence';
import { checkRegion, checkRelativeImport } from './import-record-validation';
import { addPackageImportProblem } from './package-import-validator';
import { addResourceModuleProblems } from './resource-module-findings';
import { addDeniedDependencyImportProblems } from './rule-findings';
import type { NormalizedSourceRules } from './rule-types';
import type {
  CompiledImportAuthorityAllowRule,
  CompiledRuntimeModuleRules,
} from './source-types';
import { addWorkspaceExportProblem } from './workspace-exports';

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

const denySelectionCache = new WeakMap<
  NormalizedSourceRules,
  Map<string, [string, string[]] | null>
>();

function getCachedProjectDenySelection(
  sourceRules: NormalizedSourceRules,
  configPath: string,
): [string, string[]] | null {
  let byConfig = denySelectionCache.get(sourceRules);
  if (byConfig === undefined) {
    byConfig = new Map();
    denySelectionCache.set(sourceRules, byConfig);
  }
  let selection = byConfig.get(configPath);
  if (selection === undefined) {
    selection = projectDenySelection(sourceRules, configPath);
    byConfig.set(configPath, selection);
  }
  return selection;
}

export function hasEvaluatedImport(options: {
  base: SourceImportOptions;
  checkerName?: string;
  collected: SourceImportInput;
  project: Pick<ProjectInfo, 'configPath' | 'resolverConfigPath'>;
  previous?: Record<string, string>;
  next?: Record<string, string>;
}): boolean {
  const { base, collected, project, previous, next } = options;
  const { importRecord, resolvedFilePath } = collected;
  const { filePath, specifier } = importRecord;
  const { config, workspaceLookup, pathIndex, findings } = base;
  const owner = workspaceLookup.findOwnerForFile(filePath);
  if (owner === null) return false;
  const input = { ...base, importRecord, owner, resolvedFilePath };
  base.checks.add();
  let isChecked = false;
  function check(
    rule: string,
    evidence: () => unknown,
    evaluate: () => void,
  ): void {
    const digest = next && hashGovernanceInput(evidence());
    if (next && digest && previous?.[rule] === digest) {
      next[rule] = digest;
      return;
    }
    currentProfile()?.metric(
      `governance.source.${rule}.checked`,
      ['invocation'],
      'calls',
      1,
    );
    isChecked = true;
    const before = findings.length;
    evaluate();
    if (next && digest && findings.length === before) next[rule] = digest;
  }
  const denySelection =
    base.sourceRules.rules.length > 0
      ? getCachedProjectDenySelection(
          base.sourceRules,
          project.resolverConfigPath,
        )
      : null;
  if (denySelection !== null)
    check(
      'rules',
      () => [
        denySelection,
        resolvedFilePath &&
          getResolvedPackageName(resolvedFilePath, base.workspaceLookup),
      ],
      () =>
        addDeniedDependencyImportProblems({
          ...input,
          checkerName: options.checkerName,
          project,
        }),
    );
  const resources = collected.resources;
  if (resources?.length) {
    check(
      'resources',
      () => resources,
      () => {
        for (const resource of resources)
          addResourceModuleProblems({
            ...input,
            configPath: project.configPath,
            resource,
          });
      },
    );
  }
  if (resolvedFilePath) {
    const initial = findings.length;
    check(
      'region',
      () => [
        resolvedFilePath,
        pathIndex.findBoundaryForPath(resolvedFilePath),
        workspaceLookup.isLocalPathOutsideActivatedRegion(resolvedFilePath),
      ],
      () => checkRegion(input),
    );
    if (initial !== findings.length) return isChecked;
  }
  if (
    importRecord.kind === 'triple-slash-path' ||
    isRelativeSpecifier(specifier)
  ) {
    if (
      resolvedFilePath &&
      (config.source?.forbidCrossPackageRelativeImports ??
        isSourceKnipEnabled(config))
    )
      check(
        'relative',
        () => [
          resolvedFilePath,
          workspaceLookup.findNearestPackageScopeInfo(filePath)
            ?.packageJsonPath,
          workspaceLookup.findNearestPackageScopeInfo(resolvedFilePath)
            ?.packageJsonPath,
        ],
        () => checkRelativeImport(input),
      );
  } else if (isPackageImportSpecifier(specifier)) {
    check(
      'imports',
      () => authorityInputs(input),
      () => addPackageImportProblem(input),
    );
  } else if (isBarePackageSpecifier(specifier)) {
    const target = workspaceLookup.findPackageForSpecifier(specifier);
    if (
      target &&
      target.directory !== owner.directory &&
      specifier.startsWith(`${target.name}/`)
    )
      check(
        'exports',
        () => [
          target.directory,
          target.name,
          findWorkspaceExportMatch(
            target.manifest.exports,
            `.${specifier.slice(target.name.length)}`,
          ),
        ],
        () => addWorkspaceExportProblem(input),
      );
    check(
      'authority',
      () => authorityInputs(input),
      () => addBarePackageImportProblems(input),
    );
  }
  return isChecked;
}

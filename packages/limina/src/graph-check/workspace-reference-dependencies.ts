import type { ResolvedLiminaConfig } from '#config/runner';
import {
  isDtsProjectConfig,
  type ProjectInfo,
} from '#core/import-graph/context';
import {
  type ImporterInfo,
  isNamedWorkspacePackage,
  type WorkspacePackage,
} from '#core/workspace/actions';
import {
  isBarePackageSpecifier,
  isPackageImportSpecifier,
} from '#utils/module-specifier';
import path from 'pathe';
import { readImplicitReferences } from '../core/build-graph/generated/config-readers';
import type { ReferencePackageRequest } from '../core/build-graph/types';
import { findPackageImportMatch } from '../core/packages/authority';
import { expandPackageImportTargets } from '../core/packages/import-targets';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import { getProjectCheckerName } from './finding-utilities';
import type { GraphFinding } from './findings';
import type { ReferenceExpectation } from './reference-types';
import {
  addNamelessPackageFinding,
  addUndeclaredWorkspaceDependencyFinding,
} from './workspace-reference-findings';

interface WorkspaceReferenceContext {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  importer: ImporterInfo | null;
  project: ProjectInfo;
  projectCheckerNamesByPath: ReadonlyMap<string, string>;
  projectsByPath: Map<string, ProjectInfo>;
  sourcePackage: WorkspacePackage;
  workspaceLookup: WorkspaceLookupIndex;
}

function getTargetPackage(
  context: WorkspaceReferenceContext,
  referencePath: string,
): WorkspacePackage | null {
  const referencedProject = context.projectsByPath.get(referencePath);
  return referencedProject === undefined
    ? null
    : context.workspaceLookup.findGovernedPackageScopeInfo(
        referencedProject.resolverConfigPath,
      );
}

function isCrossPackageTarget(
  sourcePackage: WorkspacePackage,
  targetPackage: WorkspacePackage | null,
): targetPackage is WorkspacePackage {
  return Boolean(
    targetPackage && targetPackage.directory !== sourcePackage.directory,
  );
}

function checkWorkspaceReference(
  context: WorkspaceReferenceContext,
  referencePath: string,
): void {
  context.checks.add();
  const {
    sourcePackage,
    importer,
    project,
    config,
    findings,
    projectCheckerNamesByPath,
  } = context;
  const targetPackage = getTargetPackage(context, referencePath);
  if (!isCrossPackageTarget(sourcePackage, targetPackage)) return;
  const hasSourceName = isNamedWorkspacePackage(sourcePackage);
  const hasTargetName = isNamedWorkspacePackage(targetPackage);
  if (
    hasSourceName &&
    hasTargetName &&
    importer?.declaredWorkspaceDependencies.has(targetPackage.name)
  )
    return;
  const from = project.configPath;
  const finding = {
    checkerName: getProjectCheckerName(projectCheckerNamesByPath, from),
    config,
    findings,
    from,
    to: referencePath,
  };
  if (!hasSourceName || !hasTargetName) {
    const missing = hasSourceName ? targetPackage : sourcePackage;
    addNamelessPackageFinding({
      ...finding,
      packageManifestPath: path.join(missing.directory, 'package.json'),
      packageRole: hasSourceName ? 'referenced' : 'referencing',
    });
    return;
  }
  addUndeclaredWorkspaceDependencyFinding({
    ...finding,
    packageManifestPath: path.join(sourcePackage.directory, 'package.json'),
    isPrivateTarget: targetPackage.manifest.private === true,
    referencedPackageName: targetPackage.name,
    referencingPackageName: sourcePackage.name,
  });
}

function createWorkspaceReferenceContext(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  project: ProjectInfo;
  projectCheckerNamesByPath: ReadonlyMap<string, string>;
  projectsByPath: Map<string, ProjectInfo>;
  workspaceLookup: WorkspaceLookupIndex;
}): WorkspaceReferenceContext | null {
  if (!isDtsProjectConfig(options.project.configPath, options.config.rootDir)) {
    return null;
  }

  const sourcePackage = options.workspaceLookup.findGovernedPackageScopeInfo(
    options.project.resolverConfigPath,
  );
  if (!sourcePackage) {
    return null;
  }

  return {
    ...options,
    importer: options.workspaceLookup.findImporterForFile(
      options.project.resolverConfigPath,
    ),
    sourcePackage,
  };
}

function requiresPackageName(
  workspace: WorkspaceLookupIndex,
  file: string,
  specifier: string,
): boolean {
  if (isBarePackageSpecifier(specifier)) return true;
  if (!isPackageImportSpecifier(specifier)) return false;
  const manifest = workspace.findGovernedPackageScopeInfo(file)?.manifest;
  const match = findPackageImportMatch(manifest?.imports, specifier);
  return match
    ? expandPackageImportTargets(match.value, match.key, specifier).some(
        (target) =>
          typeof target === 'string' && isBarePackageSpecifier(target),
      )
    : false;
}

export function referencePackageTargets(
  requests: readonly ReferencePackageRequest[],
  workspace: WorkspaceLookupIndex,
): Map<string, Set<string>> {
  const targets = new Map<string, Set<string>>();
  for (const request of requests) {
    if (!requiresPackageName(workspace, request.file, request.specifier))
      continue;
    const providers = targets.get(request.consumerProject) ?? new Set<string>();
    providers.add(request.providerProject);
    targets.set(request.consumerProject, providers);
  }
  return targets;
}

export function addWorkspaceReferenceDependencyProblems(options: {
  expected?: ReadonlyMap<string, ReferenceExpectation>;
  packageTargets?: ReadonlySet<string>;
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  project: ProjectInfo;
  projectCheckerNamesByPath: ReadonlyMap<string, string>;
  projectsByPath: Map<string, ProjectInfo>;
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  const context = createWorkspaceReferenceContext(options);
  if (!context) {
    return;
  }
  const explicit = new Set(
    readImplicitReferences(
      options.config,
      options.project.resolverConfigPath,
    ).implicitRefs.map((reference) => reference.targetConfigPath),
  );
  for (const referencePath of options.project.references) {
    const source =
      options.projectsByPath.get(referencePath)?.resolverConfigPath;
    const imports = options.expected?.get(referencePath)?.importRecords ?? [];
    if (
      (source !== undefined && explicit.has(source)) ||
      options.packageTargets?.has(referencePath) ||
      imports.some(
        (request) =>
          request.kind !== 'triple-slash-path' &&
          requiresPackageName(
            options.workspaceLookup,
            request.filePath,
            request.specifier,
          ),
      )
    )
      checkWorkspaceReference(context, referencePath);
  }
}

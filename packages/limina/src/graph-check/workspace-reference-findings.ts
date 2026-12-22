import type { ResolvedLiminaConfig } from '#config/runner';
import { formatArtifactDependencyPolicy } from '#core/import-graph/context';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type {
  GraphFinding,
  GraphWorkspaceDependencyUndeclaredFinding,
  GraphWorkspacePackageNameMissingFinding,
} from './findings';

export function addNamelessPackageFinding(options: {
  checkerName: string | undefined;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  from: string;
  packageManifestPath: string;
  packageRole: 'referencing' | 'referenced';
  to: string;
}): void {
  const { config, from, packageManifestPath, packageRole, to } = options;
  const detailLines = [
    'Project reference crosses workspace package without package identity:',
    `  ${packageRole} package.json: ${toRelativePath(config.rootDir, packageManifestPath)}`,
    `  referencing project: ${toRelativePath(config.rootDir, from)}`,
    `  referenced project: ${toRelativePath(config.rootDir, to)}`,
    '  reason: cross-package graph references need non-empty package.json names so Limina can validate dependency identity.',
    '  fix: add a non-empty package.json name when this workspace package should participate in package dependency graph checks.',
  ];
  options.findings.push({
    checkerName: options.checkerName,
    code: LIMINA_CHECK_ISSUE_CODES.graphWorkspacePackageNameMissing,
    evidence: [
      {
        label: `${packageRole} package manifest`,
        value: packageManifestPath,
      },
    ],
    facts: {
      packageManifestPath,
      packageRole,
      referencedProjectPath: to,
      referencingProjectPath: from,
    },
    filePath: from,
    locations: [
      { filePath: from, label: 'referencing project' },
      { filePath: to, label: 'referenced project' },
      { label: `${packageRole} package`, packageManifestPath },
    ],
    packageManifestPath,
    presentation: {
      detailLines,
      fix: 'Add a non-empty package.json name when this workspace package should participate in package dependency graph checks.',
      reason:
        'Cross-package graph references need non-empty package.json names so Limina can validate dependency identity.',
      title:
        'Project reference crosses workspace package without package identity',
    },
    task: 'graph:check',
  } satisfies GraphWorkspacePackageNameMissingFinding);
}

export function addUndeclaredWorkspaceDependencyFinding(options: {
  checkerName: string | undefined;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  from: string;
  packageManifestPath: string;
  isPrivateTarget: boolean;
  referencedPackageName: string;
  referencingPackageName: string;
  to: string;
}): void {
  const {
    config,
    from,
    packageManifestPath,
    referencedPackageName,
    referencingPackageName,
    to,
  } = options;
  const detailLines = [
    'Project reference crosses workspace packages without a declared dependency:',
    `  referencing project: ${toRelativePath(config.rootDir, from)}`,
    `  referenced project: ${toRelativePath(config.rootDir, to)}`,
    `  referencing package: ${referencingPackageName}`,
    `  referenced package: ${referencedPackageName}`,
    `  package manifest: ${toRelativePath(config.rootDir, packageManifestPath)}`,
    `  reason: this reference has a package-name request or an explicit implicitRefs entry, so ${referencingPackageName} must declare ${referencedPackageName} in dependencies, devDependencies, peerDependencies, or optionalDependencies.`,
    `  fix: declare "${referencedPackageName}" in the referencing package manifest. If this package intentionally consumes built artifacts, remove the project reference; ${formatArtifactDependencyPolicy(options.isPrivateTarget)}`,
  ];
  options.findings.push({
    checkerName: options.checkerName,
    code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceDependencyUndeclared,
    evidence: [
      { label: 'referenced package', value: referencedPackageName },
      { label: 'package manifest', value: packageManifestPath },
    ],
    facts: {
      packageManifestPath,
      referencedPackageName,
      referencedProjectPath: to,
      referencingPackageName,
      referencingProjectPath: from,
    },
    filePath: from,
    locations: [
      { filePath: from, label: 'referencing project' },
      { filePath: to, label: 'referenced project' },
      { label: 'referencing package', packageManifestPath },
    ],
    packageManifestPath,
    packageName: referencingPackageName,
    presentation: {
      detailLines,
      fix: `Declare "${referencedPackageName}" in the referencing package manifest. If this package intentionally consumes built artifacts, remove the project reference.`,
      reason: `This reference has a package-name request or an explicit implicitRefs entry, so ${referencingPackageName} must declare ${referencedPackageName}.`,
      title:
        'Project reference crosses workspace packages without a declared dependency',
    },
    task: 'graph:check',
  } satisfies GraphWorkspaceDependencyUndeclaredFinding);
}

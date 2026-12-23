import type { ResolvedLiminaConfig } from '#config/runner';
import {
  isNamedWorkspacePackage,
  type WorkspacePackage,
} from '#core/workspace/actions';
import { toRelativePath } from '#utils/path';
import path from 'pathe';
import {
  createWorkspaceDependencyKey,
  type WorkspaceDependencyDeclaration,
} from '../../core/packages/authority';
import type { PackageOwnerIdentity } from '../../core/workspace/owner-identity';
import type { SourceFinding } from '../findings';
import { compileImportAuthorityAllowRules } from '../import-authority-grants';
import type { SourceKnipWorkspaceConfigRecord } from './routing';
import {
  addKnipConfigFinding,
  type ConfigField,
  invalidValue,
  parseIgnore,
} from './unused/finding';

export { createWorkspaceDependencyKey as createPackageDependencyIssueKey } from '../../core/packages/dependency-authority';

export function collectUnusedDependencyIgnore(options: {
  declarations: WorkspaceDependencyDeclaration[];
  findings: SourceFinding[];
  knipWorkspaceConfigs: Map<
    PackageOwnerIdentity,
    SourceKnipWorkspaceConfigRecord
  >;
  workspacePackages: WorkspacePackage[];
}): Set<string> {
  const { declarations, findings, knipWorkspaceConfigs, workspacePackages } =
    options;
  const declarationKeys = new Set(
    declarations.map(({ importerIdentity, dependencyName }) =>
      createWorkspaceDependencyKey(importerIdentity, dependencyName),
    ),
  );
  const workspaceNames = new Set(
    workspacePackages
      .filter(isNamedWorkspacePackage)
      .map((entry) => entry.name),
  );
  const ignoredKeys = new Set<string>();
  for (const [identity, workspace] of knipWorkspaceConfigs) {
    const { ignoreDependencies, owner } = workspace;
    if (ignoreDependencies === undefined) continue;
    const field = `${workspace.field}.ignoreDependencies`;
    const site: ConfigField = {
      findings,
      field,
      kind: 'dependency-ignore',
      packageJsonPath: path.join(owner.directory, 'package.json'),
      packageName: owner.name,
    };
    if (!Array.isArray(ignoreDependencies)) {
      invalidValue(
        site,
        ignoreDependencies,
        'ignoreDependencies must be an array.',
      );
      continue;
    }
    for (const [index, entry] of ignoreDependencies.entries()) {
      if (!Reflect.has(ignoreDependencies, index)) continue;
      const item = { ...site, field: `${field}[${index}]` };
      const dependencyName = parseIgnore(item, entry, 'dep');
      if (dependencyName === null) continue;
      if (!workspaceNames.has(dependencyName)) {
        addKnipConfigFinding({
          ...item,
          dependencyName,
          details: [`  dep: ${dependencyName}`],
          field: `${item.field}.dep`,
          reason: 'dep must name a package from the workspace.',
        });
        continue;
      }
      const key = createWorkspaceDependencyKey(identity, dependencyName);
      if (!declarationKeys.has(key)) {
        addKnipConfigFinding({
          ...item,
          dependencyName,
          details: [
            `  importer: ${owner.name ?? site.packageJsonPath}`,
            `  dep: ${dependencyName}`,
          ],
          importerName: owner.name,
          reason:
            'ignoreDependencies entries must match a workspace dependency declared by the keyed importer package manifest.',
        });
        continue;
      }
      ignoredKeys.add(key);
    }
  }
  return ignoredKeys;
}

// An active grant exempts only the declaration on the workspace root.
// Removing the final call site does not revoke the grant.
export function rootDependencyExemptions(
  config: ResolvedLiminaConfig,
  packages: readonly WorkspacePackage[],
  declarations: readonly WorkspaceDependencyDeclaration[],
): Set<string> {
  const result = new Set<string>();
  if (!config.source?.importAuthority?.allow) return result;
  const root = config.governanceRoot.rootDir;
  const owners = new Set(
    packages
      .filter((package_) => package_.directory !== root)
      .map(
        (package_) =>
          package_.name ?? toRelativePath(config.rootDir, package_.directory),
      ),
  );
  const grants = compileImportAuthorityAllowRules(config).rules.filter((rule) =>
    owners.has(rule.ownerIdentity),
  );
  for (const { importer, importerIdentity, dependencyName } of declarations) {
    if (importer.directory !== root) continue;
    if (
      grants.some((rule) =>
        rule.packageMatchers.some((match) => match(dependencyName)),
      )
    )
      result.add(
        createWorkspaceDependencyKey(importerIdentity, dependencyName),
      );
  }
  return result;
}

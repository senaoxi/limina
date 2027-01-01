import {
  getPackageRootSpecifier,
  type PackageOwner,
  type WorkspacePackage,
} from '#core/workspace/actions';
import {
  isBarePackageSpecifier,
  isPackageImportSpecifier,
} from '#utils/module-specifier';
import { isTypeOnlyImportRecord } from '../core/import-analysis/records';
import {
  findPackageImportMatch,
  findWorkspaceExportMatch,
  getDefinitelyTypedPackageName,
  isDependencyAuthorized,
  workspacePackageAncestors,
} from '../core/packages/authority';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { hashGovernanceInput } from './digests';
import type { SourceImportInput } from './source-imports';

// The import snapshot is also used by the graph collector. Keep its raw
// digest independent of governance and qualify the decision with the specific
// package.json fields read by the project on both execution paths.
export function sourceFactsVersion(imports: string, packages: string): string {
  return hashGovernanceInput([imports, packages]);
}

// The daemon knows neither grants nor deny rules. Index every declaration key
// which could supply a request, including absence at the root and intermediate
// owners. The caller still decides whether a declaration is usable.
export function createSourcePackageReads(options: {
  root: string;
  packages: readonly WorkspacePackage[];
  lookup: WorkspaceLookupIndex;
}): (imports: readonly SourceImportInput[]) => string {
  const { root, packages, lookup } = options;
  const rootPackage = packages.find((item) => item.directory === root);
  const declarations = (owner: PackageOwner, name: string) => {
    const isLocal = isDependencyAuthorized(owner.manifest, name);
    if (isLocal || owner.directory === root) return [name, isLocal];
    const parents = workspacePackageAncestors(packages, owner.directory);
    return [
      name,
      isLocal,
      rootPackage && isDependencyAuthorized(rootPackage.manifest, name),
      parents
        .filter((item) => item !== rootPackage)
        .map(({ directory, manifest }) => [
          directory,
          isDependencyAuthorized(manifest, name),
        ]),
    ];
  };
  return (imports: readonly SourceImportInput[]) => {
    const records: unknown[] = [];
    const seen = new Set<string>();
    for (const { importRecord, resolvedFilePath } of imports) {
      const { specifier, filePath } = importRecord;
      const isInternal = isPackageImportSpecifier(specifier);
      if (!isInternal && !isBarePackageSpecifier(specifier)) continue;
      const owner = lookup.findOwnerForFile(filePath);
      if (!owner) continue;
      const scope = isInternal
        ? lookup.findNearestPackageScopeInfo(filePath)
        : undefined;
      const key = JSON.stringify([
        owner.directory,
        scope?.packageJsonPath,
        specifier,
        isTypeOnlyImportRecord(importRecord),
        resolvedFilePath,
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      const target = resolvedFilePath
        ? lookup.classifyResolvedPackageTarget({ owner, resolvedFilePath })
        : undefined;
      const info =
        target && target.kind !== 'unowned' ? target.packageInfo : undefined;
      const name = isInternal ? info?.name : getPackageRootSpecifier(specifier);
      const types =
        name && !isInternal && isTypeOnlyImportRecord(importRecord)
          ? getDefinitelyTypedPackageName(name)
          : undefined;
      const provider = isInternal
        ? undefined
        : lookup.findPackageForSpecifier(specifier);
      const match = isInternal
        ? findPackageImportMatch(scope?.manifest.imports, specifier)
        : provider &&
            provider.directory !== owner.directory &&
            specifier.startsWith(`${provider.name}/`)
          ? findWorkspaceExportMatch(
              provider.manifest.exports,
              `.${specifier.slice(provider.name.length)}`,
            )
          : undefined;
      records.push([
        key,
        target?.kind,
        info?.packageJsonPath,
        info?.name,
        match,
        name && declarations(owner, name),
        types && declarations(owner, types),
      ]);
    }
    return hashGovernanceInput(records);
  };
}

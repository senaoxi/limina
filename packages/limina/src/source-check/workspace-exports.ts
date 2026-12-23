import { isBarePackageSpecifier } from '#utils/module-specifier';
import { isPlainRecord } from '#utils/values';
import path from 'pathe';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { findWorkspaceExportMatch } from '../core/packages/authority';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { PackageImportValidationOptions } from './source-types';

function hasPublicTarget(
  value: unknown,
  substitution: string | undefined,
): boolean {
  if (Array.isArray(value))
    return value.some((item) => hasPublicTarget(item, substitution));
  if (isPlainRecord(value))
    return Object.entries(value).some(
      ([condition, target]) =>
        !condition.startsWith('.') && hasPublicTarget(target, substitution),
    );
  if (typeof value !== 'string' || !value.startsWith('./') || value.length <= 2)
    return false;
  const target =
    substitution === undefined
      ? value
      : value.replaceAll('*', () => substitution);
  return (
    !target.includes('\\') &&
    !/(?:^|\/)(?:\.{1,2}|node_modules)(?:$|\/)/iu.test(target.slice(2))
  );
}

// Publicity is existential across conditions. Select one key first so an
// explicit null target cannot fall back to a less specific wildcard.
export function isWorkspaceSubpathExported(
  exports: unknown,
  subpath: string,
): boolean {
  const match = findWorkspaceExportMatch(exports, subpath);
  if (!match) return false;
  const star = match.key.indexOf('*');
  return star === -1
    ? hasPublicTarget(match.value, undefined)
    : match.key.lastIndexOf('*') === star &&
        subpath.length >= match.key.length &&
        hasPublicTarget(
          match.value,
          subpath.slice(star, subpath.length - match.key.length + star + 1),
        );
}

export function addWorkspaceExportProblem(
  options: PackageImportValidationOptions,
): void {
  const { importRecord, owner, workspaceLookup } = options;
  const { specifier, filePath, line } = importRecord;
  if (
    !isBarePackageSpecifier(specifier) ||
    importRecord.kind === 'triple-slash-path'
  )
    return;
  const target = workspaceLookup.findPackageForSpecifier(specifier);
  if (
    !target ||
    target.directory === owner.directory ||
    !specifier.startsWith(`${target.name}/`)
  )
    return;
  const subpath = `.${specifier.slice(target.name.length)}`;
  if (isWorkspaceSubpathExported(target.manifest.exports, subpath)) return;
  const targetManifestPath = path.join(target.directory, 'package.json');
  const reason = `Workspace package "${target.name}" does not export "${subpath}".`;
  options.findings.push(
    createSourceDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.sourcePackageSubpathNotExported,
      facts: {
        kind: 'private-workspace-subpath',
        specifier,
        subpath,
        targetManifestPath,
        line,
      },
      filePath,
      packageJsonPath: owner.packageJsonPath,
      ownerName: owner.name,
      title: 'Workspace package subpath is not exported',
      reason,
      lines: [reason],
      locations: [
        { filePath, line, label: 'import' },
        { filePath: targetManifestPath, label: 'exports' },
      ],
      evidence: [
        { label: 'specifier', value: specifier },
        { label: 'target manifest', value: targetManifestPath },
      ],
      fix: `Import a public entry or expose "${subpath}" in ${target.name}'s package.json exports.`,
    }),
  );
}

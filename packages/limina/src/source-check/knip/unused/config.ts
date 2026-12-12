import type { ResolvedLiminaConfig } from '#config/runner';
import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { normalizeAbsolutePath, normalizeSlashes } from '#utils/path';
import { isPlainRecord } from '#utils/values';
import path from 'pathe';
import type { PackageOwnerIdentity } from '../../../core/workspace/owner-identity';
import type { SourceFinding } from '../../findings';
import {
  isInvalidConfigRootPattern,
  normalizeWorkspacePattern,
  toOwnerRelativeEntryPattern,
} from '../../workspace-patterns';
import type { SourceKnipWorkspaceConfigRecord } from '../routing';
import {
  addKnipConfigFinding,
  type ConfigField,
  hasReason,
  invalidValue,
  parseIgnore,
} from './finding';
import { createOwnerSourceFileKey } from './keys';
import type { OwnerSourceModuleSet, UnusedModuleConfig } from './types';

function collectEntry(
  site: ConfigField,
  entry: unknown,
  config: ResolvedLiminaConfig,
  owner: OwnerSourceModuleSet['owner'],
  patterns: string[],
): void {
  if (!isPlainRecord(entry)) {
    invalidValue(
      site,
      entry,
      'entry configs must be objects with non-empty files and reason fields.',
    );
    return;
  }
  const files =
    Array.isArray(entry.files) && entry.files.length > 0 ? entry.files : null;
  if (!files) {
    invalidValue(
      { ...site, field: `${site.field}.files` },
      entry.files,
      'files must be a non-empty array of config-root-relative glob patterns.',
    );
  }
  const isReasonValid = hasReason(site, entry.reason);
  if (!files || !isReasonValid) return;
  for (const [index, value] of files.entries()) {
    if (!Reflect.has(files, index)) continue;
    const field = `${site.field}.files[${index}]`;
    if (typeof value !== 'string' || !value.trim()) {
      invalidValue(
        { ...site, field },
        value,
        'file patterns must be non-empty strings.',
      );
      continue;
    }
    const pattern = normalizeWorkspacePattern(value);
    if (isInvalidConfigRootPattern(pattern)) {
      addKnipConfigFinding({
        ...site,
        field,
        details: [`  file: ${pattern}`],
        reason: 'file patterns must be positive config-root-relative globs.',
      });
      continue;
    }
    const relative = toOwnerRelativeEntryPattern({ config, owner, pattern });
    if (relative === null) {
      addKnipConfigFinding({
        ...site,
        field,
        details: [`  package: ${owner.packageJsonPath}`, `  file: ${pattern}`],
        reason: 'file patterns must stay inside the keyed package directory.',
      });
    } else {
      patterns.push(relative);
    }
  }
}

function collectFileIgnore(
  site: ConfigField,
  entry: unknown,
  rootDirectory: string,
  ownerFiles: ReadonlySet<string>,
  ignoredKeys: Set<string>,
  ownerIdentity: PackageOwnerIdentity,
): void {
  const value = parseIgnore(site, entry, 'file');
  if (value === null) return;
  const file = normalizeSlashes(value);
  const field = `${site.field}.file`;
  if (path.isAbsolute(file) || /^[A-Za-z]:[\\/]/u.test(file)) {
    addKnipConfigFinding({
      ...site,
      field,
      file,
      details: [`  file: ${file}`],
      reason: 'file must be relative to config.rootDir.',
    });
    return;
  }
  const filePath = normalizeAbsolutePath(path.resolve(rootDirectory, file));
  if (!ownerFiles.has(filePath)) {
    addKnipConfigFinding({
      ...site,
      field,
      file,
      details: [
        `  package: ${site.packageJsonPath ?? 'source.knip.root'}`,
        `  file: ${file}`,
      ],
      reason:
        'file must belong to the keyed package source module set known to Limina.',
    });
    return;
  }
  ignoredKeys.add(createOwnerSourceFileKey(ownerIdentity, filePath));
}

export function collectUnusedModuleConfig(options: {
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  knipWorkspaceConfigs: Map<
    PackageOwnerIdentity,
    SourceKnipWorkspaceConfigRecord
  >;
  ownerModuleSets: OwnerSourceModuleSet[];
}): UnusedModuleConfig {
  const { config, findings, knipWorkspaceConfigs, ownerModuleSets } = options;
  const byOwner = new Map(
    ownerModuleSets.map((set) => [set.ownerIdentity, set]),
  );
  const entryPatternsByOwnerIdentity = new Map<
    PackageOwnerIdentity,
    string[]
  >();
  const ignoredKeys = new Set<string>();
  for (const [ownerIdentity, workspace] of knipWorkspaceConfigs) {
    const modules = byOwner.get(ownerIdentity);
    for (const key of ['entry', 'ignoreFiles'] as const) {
      const records = workspace[key];
      if (records === undefined) continue;
      const field = `${workspace.field}.${key}`;
      const site: ConfigField = {
        field,
        findings,
        kind: key === 'entry' ? 'entry' : 'file-ignore',
        packageJsonPath: modules?.owner.packageJsonPath,
        packageName: modules?.owner.name,
      };
      if (!Array.isArray(records)) {
        invalidValue(site, records, `${key} must be an array.`);
      } else if (!modules) {
        addKnipConfigFinding({
          ...site,
          details: [
            `  package: ${key === 'entry' ? workspace.owner.directory : workspace.field}`,
          ],
          reason: 'package must own Limina-governed source modules.',
        });
      } else if (key === 'entry') {
        const patterns: string[] = [];
        for (const [index, entry] of records.entries()) {
          if (!Reflect.has(records, index)) continue;
          collectEntry(
            { ...site, field: `${field}[${index}]` },
            entry,
            config,
            modules.owner,
            patterns,
          );
        }
        if (patterns.length > 0)
          entryPatternsByOwnerIdentity.set(
            ownerIdentity,
            uniqueCodeUnitSortedStrings(patterns),
          );
      } else if (records.length > 0) {
        const files = new Set(modules.files);
        for (const [index, entry] of records.entries()) {
          if (!Reflect.has(records, index)) continue;
          collectFileIgnore(
            { ...site, field: `${field}[${index}]` },
            entry,
            config.rootDir,
            files,
            ignoredKeys,
            ownerIdentity,
          );
        }
      }
    }
  }
  return { entryPatternsByOwnerIdentity, ignoredKeys };
}

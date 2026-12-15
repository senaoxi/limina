import type { ResolvedLiminaConfig } from '#config/runner';
import type { PackageOwner } from '#core/workspace/actions';
import { normalizeSlashes, toRelativePath } from '#utils/path';
import { type CheckCounter, createCheckCounter } from '../execution/stats';
import type { SourceFinding } from './findings';
import { addImportAuthorityConfigFinding } from './import-authority-config-findings';
import {
  compileOwnerGrants,
  isPlainConfigRecord,
} from './import-authority-grant-parser';
import type {
  CompiledImportAuthorityAllowRule,
  PackageImportValidationOptions,
} from './source-types';

function parseAllowRecord(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
}): Record<string, unknown> | null {
  const rawAllow = options.config.source?.importAuthority?.allow;
  if (rawAllow === undefined) {
    return {};
  }

  if (isPlainConfigRecord(rawAllow)) {
    return rawAllow;
  }

  options.checks.add();
  addImportAuthorityConfigFinding({
    field: 'source.importAuthority.allow',
    findings: options.findings,
    fix: 'use allow: { "@scope/package": [{ include: ["test/**/*.ts"], workspaceRootDependencies: ["@example/fixture"], reason: "..." }] }.',
    kind: 'allow-field',
    reason: 'allow must be an object keyed by source owner identity.',
    value: rawAllow,
  });
  return null;
}

export function compileImportAuthorityAllowRules(
  config: ResolvedLiminaConfig,
): {
  checks: number;
  findings: SourceFinding[];
  rules: CompiledImportAuthorityAllowRule[];
} {
  const checks = createCheckCounter();
  const findings: SourceFinding[] = [];
  const rawAllow = parseAllowRecord({ checks, config, findings });
  const rules = Object.entries(rawAllow ?? {}).flatMap(
    ([ownerIdentity, grants]) => {
      checks.add();
      return compileOwnerGrants({ checks, findings, grants, ownerIdentity });
    },
  );
  return { checks: checks.value, findings, rules };
}

export function getSourceOwnerIdentity(options: {
  config: ResolvedLiminaConfig;
  owner: PackageOwner;
}): string {
  const relativeDirectory = normalizeSlashes(
    toRelativePath(options.config.rootDir, options.owner.directory),
  );

  return options.owner.name ?? relativeDirectory;
}

export function findMatchingWorkspaceRootDependencyGrant(
  options: PackageImportValidationOptions,
  packageName: string,
): CompiledImportAuthorityAllowRule | undefined {
  const { config, importAuthorityAllowRules, importRecord } = options;
  if (importAuthorityAllowRules.length === 0) return undefined;

  const file = normalizeSlashes(
    toRelativePath(config.rootDir, importRecord.filePath),
  );
  const owner = getSourceOwnerIdentity(options);
  return importAuthorityAllowRules.find(
    (rule) =>
      rule.ownerIdentity === owner &&
      (rule.appliesToAllGovernedOwnerSources ||
        rule.includeMatchers.some((matches) => matches(file))) &&
      rule.packageMatchers.some((matches) => matches(packageName)),
  );
}

export function formatImportAuthorityGrantPath(
  rule: CompiledImportAuthorityAllowRule,
): string {
  return `source.importAuthority.allow[${JSON.stringify(rule.ownerIdentity)}][${rule.grantIndex}]`;
}

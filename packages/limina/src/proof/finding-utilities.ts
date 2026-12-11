import type { ResolvedLiminaConfig } from '#config/runner';
import { resolveReferencePath } from '#core/tsconfig/actions';
import { shouldUseColor } from '#utils/reporting';
import { isPlainRecord } from '#utils/values';
import type { CheckIssueReportOptions } from '../check-reporting/human';
import { formatCheckIssueHumanReport } from '../check-reporting/human';
import type {
  LiminaCheckIssue,
  LiminaCheckIssueEvidence,
  LiminaCheckIssueLocation,
  LiminaCheckIssueSeverity,
} from '../check-reporting/snapshot';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import {
  createProofCheckIssuesFromFindings,
  createProofFinding,
  type ProofFinding,
  type ProofFindingFactsByCode,
  type ProofFindingForCode,
  type ProofSemanticIssueCode,
} from './findings';
import type { ProofPackageIdentity } from './runner-types';

export interface ConfigReferenceEntry {
  configuredPath: string;
  index: number;
  resolvedPath: string;
}

export function collectReferenceEntries(
  configPath: string,
  references: unknown,
): ConfigReferenceEntry[] {
  if (!Array.isArray(references)) {
    return [];
  }

  return references.flatMap((reference, index) => {
    if (!isPlainRecord(reference) || typeof reference.path !== 'string') {
      return [];
    }

    return [
      {
        configuredPath: reference.path,
        index,
        resolvedPath: resolveReferencePath(configPath, reference.path),
      },
    ];
  });
}

export function collectProofReportIssues(options: {
  config: ResolvedLiminaConfig;
  findings: readonly ProofFinding[];
}): LiminaCheckIssue[] {
  return createProofCheckIssuesFromFindings({
    findings: options.findings,
    rootDir: options.config.rootDir,
  });
}

function resolveReportIssues(options: {
  config: ResolvedLiminaConfig;
  findings: readonly ProofFinding[];
  issues?: readonly LiminaCheckIssue[];
}): readonly LiminaCheckIssue[] {
  return options.issues ?? collectProofReportIssues(options);
}

function resolveReportCommand(report?: CheckIssueReportOptions): string {
  return report?.command ?? 'limina proof check';
}

export function formatProofFindingReport(options: {
  config: ResolvedLiminaConfig;
  findings: readonly ProofFinding[];
  issues?: readonly LiminaCheckIssue[];
  report?: CheckIssueReportOptions;
}): string {
  return formatCheckIssueHumanReport({
    color: shouldUseColor(),
    command: resolveReportCommand(options.report),
    issues: resolveReportIssues(options),
    title: 'Proof check summary',
    verbose: options.report?.verbose,
  });
}

export function getProofPackageIdentity(
  workspaceLookup: WorkspaceLookupIndex,
  filePath: string | undefined,
): ProofPackageIdentity {
  if (!filePath) {
    return {};
  }

  const owner = workspaceLookup.findOwnerForFile(filePath);

  if (!owner) {
    return {};
  }

  return {
    packageManifestPath: owner.packageJsonPath,
    packageName: owner.name,
  };
}

function resolveDiagnosticEvidence(
  evidence: readonly LiminaCheckIssueEvidence[] | undefined,
  detailLines: readonly string[],
): readonly LiminaCheckIssueEvidence[] {
  return evidence ?? [{ label: 'diagnostic', lines: [...detailLines] }];
}

export function createProofDiagnosticFinding<
  Code extends ProofSemanticIssueCode,
>(options: {
  checkerName?: string;
  code: Code;
  detailLines: readonly string[];
  evidence?: readonly LiminaCheckIssueEvidence[];
  facts: ProofFindingFactsByCode[Code];
  filePath?: string;
  hint?: string;
  locations?: readonly LiminaCheckIssueLocation[];
  packageIdentity?: ProofPackageIdentity;
  reason: string;
  scope?: string;
  severity?: LiminaCheckIssueSeverity;
  title: string;
}): ProofFindingForCode<Code> {
  const packageIdentity = options.packageIdentity ?? {};

  return createProofFinding({
    checkerName: options.checkerName,
    code: options.code,
    evidence: resolveDiagnosticEvidence(options.evidence, options.detailLines),
    facts: options.facts,
    filePath: options.filePath,
    hint: options.hint,
    locations: options.locations,
    packageManifestPath: packageIdentity.packageManifestPath,
    packageName: packageIdentity.packageName,
    presentation: {
      detailLines: options.detailLines,
      title: options.title,
    },
    reason: options.reason,
    scope: options.scope,
    severity: options.severity,
  } as Omit<ProofFindingForCode<Code>, 'task'>);
}

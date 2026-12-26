import {
  LIMINA_CHECK_ISSUE_CODES,
  type LiminaWritableCheckIssueCode,
} from '../check-reporting/codes';
import {
  type CanonicalLiminaCheckIssue,
  createTaskFailureIssue,
  type LiminaCheckIssueEvidence,
  type LiminaCheckIssueLocation,
  type LiminaCheckIssueSeverity,
} from '../check-reporting/snapshot';
import type { AncestorInput } from '../governance/proof-inputs';

export type ProofSemanticIssueCode =
  | typeof LIMINA_CHECK_ISSUE_CODES.proofAncestorEntryMissing
  | typeof LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile;

export const PROOF_SEMANTIC_ISSUE_CODES: readonly ProofSemanticIssueCode[] = [
  LIMINA_CHECK_ISSUE_CODES.proofAncestorEntryMissing,
  LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile,
] as const satisfies readonly LiminaWritableCheckIssueCode[];

export interface ProofFindingFactsByCode {
  readonly [LIMINA_CHECK_ISSUE_CODES.proofAncestorEntryMissing]: AncestorInput;
  readonly [LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile]: {
    readonly kind: 'no-checker-or-allowlist-coverage';
    readonly sourcePath: string;
  };
}

export interface ProofFindingPresentation {
  readonly detailLines: readonly string[];
  readonly title: string;
}

interface ProofFindingBase<Code extends ProofSemanticIssueCode> {
  readonly checkerName?: string;
  readonly code: Code;
  readonly evidence: readonly LiminaCheckIssueEvidence[];
  readonly facts: ProofFindingFactsByCode[Code];
  readonly filePath?: string;
  readonly hint?: string;
  readonly locations?: readonly LiminaCheckIssueLocation[];
  readonly packageManifestPath?: string;
  readonly packageName?: string;
  readonly presentation: ProofFindingPresentation;
  readonly reason: string;
  readonly scope?: string;
  readonly severity?: LiminaCheckIssueSeverity;
  readonly task: 'proof:check';
}

export type ProofFindingForCode<Code extends ProofSemanticIssueCode> =
  ProofFindingBase<Code>;

export type ProofFinding = {
  readonly [Code in ProofSemanticIssueCode]: ProofFindingForCode<Code>;
}[ProofSemanticIssueCode];

export function isBlockingProofFinding(finding: ProofFinding): boolean {
  return finding.severity !== 'warning' && finding.severity !== 'info';
}

export function createProofFinding<Code extends ProofSemanticIssueCode>(
  finding: Omit<ProofFindingForCode<Code>, 'task'>,
): ProofFindingForCode<Code> {
  return {
    ...finding,
    task: 'proof:check',
  } as ProofFindingForCode<Code>;
}

export function createProofCheckIssueFromFinding(options: {
  finding: ProofFinding;
  rootDir: string;
}): CanonicalLiminaCheckIssue {
  return createTaskFailureIssue({
    checkerName: options.finding.checkerName,
    code: options.finding.code,
    detailLines: options.finding.presentation.detailLines,
    evidence: options.finding.evidence,
    filePath: options.finding.filePath,
    fix: options.finding.hint,
    locations: options.finding.locations,
    packageManifestPath: options.finding.packageManifestPath,
    packageName: options.finding.packageName,
    reason: options.finding.reason,
    rootDir: options.rootDir,
    scope: options.finding.scope,
    severity: options.finding.severity,
    task: options.finding.task,
    title: options.finding.presentation.title,
  });
}

export function createProofCheckIssuesFromFindings(options: {
  findings: readonly ProofFinding[];
  rootDir: string;
}): CanonicalLiminaCheckIssue[] {
  return options.findings.map((finding) =>
    createProofCheckIssueFromFinding({
      finding,
      rootDir: options.rootDir,
    }),
  );
}

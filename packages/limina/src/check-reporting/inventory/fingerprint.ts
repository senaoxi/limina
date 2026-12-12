import type {
  LiminaCheckIssue,
  LiminaCheckIssueEvidence,
  LiminaCheckIssueLocation,
} from '../snapshot';

function createLocationFingerprint(
  location: LiminaCheckIssueLocation,
): readonly unknown[] {
  return [
    location.label ?? '',
    location.filePath ?? '',
    location.packageManifestPath ?? '',
    location.scope ?? '',
    location.line ?? null,
    location.column ?? null,
  ];
}

function createEvidenceFingerprint(
  evidence: LiminaCheckIssueEvidence,
): readonly unknown[] {
  return [evidence.label ?? '', evidence.value ?? '', evidence.lines ?? []];
}

function createExternalFingerprint(
  issue: LiminaCheckIssue,
): readonly unknown[] {
  const external = issue.external;
  if (external === undefined) return [];
  return [
    external.code ?? '',
    external.message ?? '',
    external.tool ?? '',
    external.url ?? '',
  ];
}

export function createCanonicalIssueFingerprint(
  issue: LiminaCheckIssue,
): string {
  return JSON.stringify([
    issue.id ?? '',
    issue.task,
    issue.code,
    issue.title,
    issue.reason,
    issue.severity ?? '',
    issue.summary ?? '',
    issue.domain ?? '',
    issue.detector ?? '',
    issue.checkerName ?? '',
    issue.tool ?? '',
    issue.packageName ?? '',
    issue.filePath ?? '',
    issue.packageManifestPath ?? '',
    issue.scope ?? '',
    issue.fix ?? '',
    issue.detailLines ?? [],
    issue.fixSteps ?? [],
    issue.verifyCommands ?? [],
    (issue.locations ?? []).map(createLocationFingerprint),
    (issue.evidence ?? []).map(createEvidenceFingerprint),
    createExternalFingerprint(issue),
  ]);
}

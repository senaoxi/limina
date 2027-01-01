import type { ResolvedLiminaConfig } from '#config/runner';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  toPosixPath,
  toRelativePath,
} from '#utils/path';
import path from 'pathe';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { currentProfile } from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES as C } from '../check-reporting/codes';
import { compileProofGlob } from '../config/proof-glob';
import { hashGovernanceInput } from '../governance/digests';
import type {
  AncestorInput,
  CoverageGap,
  ProofCoverage,
} from '../governance/proof-inputs';
import type { ProofVerdictCacheData } from '../governance/verdict-cache';
import { createProofDiagnosticFinding } from './finding-utilities';
import type { ProofRunState } from './run-state';

export function proofPolicy(config: ResolvedLiminaConfig): string {
  return hashGovernanceInput(
    (config.proof?.allowlist ?? []).map(({ file, glob }) => [file, glob]),
  );
}

function compileAllowlist(config: ResolvedLiminaConfig) {
  const exact = new Set<string>();
  const patterns: ((file: string) => boolean)[] = [];
  const rules = config.proof?.allowlist ?? [];
  for (const rule of rules) {
    if (rule.file === undefined) {
      patterns.push(compileProofGlob(rule.glob));
    } else {
      const pathName = rule.file.replaceAll('\\', '/');
      exact.add(normalizeAbsolutePath(path.resolve(config.rootDir, pathName)));
    }
  }
  return (file: string) => {
    if (exact.has(file)) return true;
    const relative = toPosixPath(toRelativePath(config.rootDir, file));
    return patterns.some((matches) => matches(relative));
  };
}

function missingCoverage({
  file,
  packageName,
  packageManifestPath,
}: CoverageGap) {
  return createProofDiagnosticFinding({
    code: C.proofUncoveredSourceFile,
    detailLines: [],
    evidence: [{ label: 'source', value: file }],
    facts: { kind: 'no-checker-or-allowlist-coverage', sourcePath: file },
    filePath: file,
    packageIdentity: { packageName, packageManifestPath },
    locations: [{ filePath: file, label: 'uncovered source' }],
    reason: 'No active Checker directly includes this file.',
    title: 'Source file is not covered by typecheck proof',
    hint: 'Include this file in a selected project or add a justified file or glob to proof.allowlist.',
  });
}

export function evaluateCoverage(
  state: ProofRunState,
  input: ProofCoverage,
  policy: string,
  cached?: ProofVerdictCacheData['coverage'],
  request?: string,
): NonNullable<ProofVerdictCacheData['coverage']> {
  const previous = new Set(cached?.policy === policy ? cached.allowed : []);
  const allowed: string[] = [];
  let matches: ReturnType<typeof compileAllowlist> | undefined;
  let evaluated = 0;
  for (const gap of input.gaps) {
    if (!previous.has(gap.file)) {
      evaluated++;
      matches ??= compileAllowlist(state.config);
      if (!matches(gap.file)) {
        state.findings.push(missingCoverage(gap));
        continue;
      }
    }
    allowed.push(gap.file);
  }
  currentIncrementalTrace()?.emit({
    kind: 'client-proof-coverage',
    request,
    files: input.files,
    gaps: input.gaps.length,
    checked: evaluated,
  });
  currentProfile()?.metric(
    'governance.proof.allowlist.checked',
    ['invocation'],
    'calls',
    evaluated,
  );
  const digest =
    allowed.length === input.gaps.length
      ? hashGovernanceInput([input.files, allowed])
      : undefined;
  if (
    cached !== undefined &&
    cached.policy === policy &&
    cached.digest === digest &&
    cached.allowed.length === allowed.length &&
    cached.allowed.every((item, index) => item === allowed[index])
  ) {
    return cached;
  }
  return {
    policy,
    allowed,
    digest,
  };
}

function missingAncestor(facts: AncestorInput) {
  return createProofDiagnosticFinding({
    code: C.proofAncestorEntryMissing,
    facts,
    detailLines: [],
    filePath: facts.configPath,
    title: 'Source Config has no common ancestor entry',
    reason:
      'One associated tsconfig.json must contain every direct member under its directory.',
    evidence: [
      { label: 'common directory', value: facts.commonDirectory },
      ...facts.entries.map((value) => ({ label: 'associated entry', value })),
      ...facts.witnesses.map((value) => ({ label: 'direct member', value })),
    ],
    locations: facts.witnesses.map((filePath) => ({
      filePath,
      label: 'direct member',
    })),
    hint: 'Reference the project from one active tsconfig.json at or above its common directory, or narrow the project inputs.',
  });
}

export function evaluateAncestors(
  state: ProofRunState,
  inputs: readonly AncestorInput[],
  cached: ProofVerdictCacheData['ancestors'] = {},
  request?: string,
): { entries: Record<string, string>; isCacheHit: boolean } {
  const trace = currentIncrementalTrace();
  const next: Record<string, string> = {};
  let checked = 0;
  for (const input of inputs) {
    const digest = hashGovernanceInput([input.commonDirectory, input.entries]);
    const isCached = cached[input.configPath] === digest;
    trace?.emit({
      kind: 'client-proof-ancestor',
      request,
      config: trace.path(input.configPath),
      outcome: isCached ? 'local-reuse' : 'evaluated',
    });
    if (!isCached) {
      checked++;
      if (
        input.entries.every(
          (entry) =>
            !isPathInsideDirectory(input.commonDirectory, path.dirname(entry)),
        )
      ) {
        state.findings.push(missingAncestor(input));
        continue;
      }
    }
    next[input.configPath] = digest;
  }
  currentProfile()?.metric(
    'governance.proof.ancestor-entry.checked',
    ['invocation'],
    'calls',
    checked,
  );
  const isCacheHit = inputs.length > 0 && checked === 0;
  return isCacheHit && Object.keys(cached).length === inputs.length
    ? { entries: cached, isCacheHit: true }
    : { entries: next, isCacheHit };
}

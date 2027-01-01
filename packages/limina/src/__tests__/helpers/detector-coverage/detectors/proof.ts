import { LIMINA_CHECK_ISSUE_CODES } from '../../../../check-reporting/codes';
import { FALLBACK_CONTRACT_TEST, FAULT_FIXTURE_TEST } from './shared';
import type { PartialDetectorCoverageRegistry } from './types';

export const PROOF_DETECTOR_COVERAGE: PartialDetectorCoverageRegistry = {
  [LIMINA_CHECK_ISSUE_CODES.proofAncestorEntryMissing]: {
    kind: 'fixture',
    producers: ['packages/limina/src/proof/plan.ts#missingAncestor'],
    task: 'proof:check',
    tests: [
      'packages/limina/fixtures/detectors/proof/ancestor-entry-missing/case.mts',
      'packages/limina/integration/tests/detector-fixtures.spec.ts',
    ],
  },
  [LIMINA_CHECK_ISSUE_CODES.proofCheckFailed]: {
    kind: 'fault-injection',
    producers: [
      'packages/limina/src/check-reporting/codes.ts#DEFAULT_ISSUE_CODE_BY_TASK',
      'packages/limina/src/commands/proof.ts#isRunProofCheck',
      'packages/limina/src/execution/task-execution.ts#createInfrastructureIssue',
    ],
    task: 'proof:check',
    tests: [
      FALLBACK_CONTRACT_TEST,
      'packages/limina/fixtures/detectors/fault-injection/proof-check-throw/case.mts',
      FAULT_FIXTURE_TEST,
    ],
  },
  [LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile]: {
    kind: 'fixture',
    producers: ['packages/limina/src/proof/plan.ts#missingCoverage'],
    task: 'proof:check',
    tests: [
      'packages/limina/fixtures/detectors/proof/coverage-missing/case.mts',
      'packages/limina/integration/tests/detector-fixtures.spec.ts',
      'packages/limina/src/__tests__/proof-findings.spec.ts',
      'packages/limina/src/__tests__/proof.spec.ts',
    ],
  },
} satisfies PartialDetectorCoverageRegistry;

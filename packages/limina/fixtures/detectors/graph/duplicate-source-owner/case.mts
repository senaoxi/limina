import { defineDetectorFixture } from '../../../../integration/helpers/detector-fixture-types';
import { LIMINA_CHECK_ISSUE_CODES } from '../../../../src/check-reporting/codes';

export default defineDetectorFixture({
  command: ['check', 'detector'],
  copyPolicy: {
    excludedNames: [],
    includeBuildInfoFiles: false,
    includeOutputDirectories: false,
  },
  expected: {
    additionalCodes: [],
    exitCode: 1,
    issues: [
      {
        code: LIMINA_CHECK_ISSUE_CODES.graphDuplicateSourceOwner,
        filePath: 'packages/pkg/src/shared.ts',
        task: 'graph:prepare',
      },
    ],
    primaryCode: LIMINA_CHECK_ISSUE_CODES.graphDuplicateSourceOwner,
  },
  id: 'graph/duplicate-source-owner',
  kind: 'filesystem',
  setup: [],
  tools: ['typescript'],
});

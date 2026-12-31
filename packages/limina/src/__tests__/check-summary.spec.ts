import { describe, expect, it } from 'vitest';
import {
  LIMINA_CHECK_ISSUE_CODES,
  type LiminaWritableCheckIssueCode,
} from '../check-reporting/codes';
import { createFrameworkInferenceIssue } from '../check-reporting/framework-inference';
import { formatCheckIssueDetails } from '../check-reporting/human/report';
import type {
  CheckerTargetCheckItemSnapshot,
  ExecutionPhaseItemSnapshot,
  LiminaCheckRunSummary,
  LiminaCheckRunTaskSummary,
  LiminaCheckTaskName,
  ValidationCheckItemSnapshot,
} from '../check-reporting/snapshot';
import { createLiminaCheckIssue } from '../check-reporting/structured';
import {
  type CheckRunSummaryHumanOptions,
  type CheckTopBlocker,
  createIssueOverview,
  formatCheckRunSummaryHuman as formatCheckRunSummaryHumanWithColor,
  selectTopBlockers,
} from '../check-reporting/summary';
import { createCheckItemAccumulator } from '../execution/stats';
import { ANSI_ESCAPE, stripAnsi } from './helpers/terminal';

const CODES = LIMINA_CHECK_ISSUE_CODES;

const ansi = (code: number, text: string): string =>
  `${ANSI_ESCAPE}[${code}m${text}${ANSI_ESCAPE}[0m`;

function createIssue(options: {
  code: LiminaWritableCheckIssueCode;
  detailLines?: string[];
  filePath?: string;
  fixSteps?: string[];
  packageName?: string;
  reason?: string;
  task: LiminaCheckTaskName;
  title: string;
}) {
  return createLiminaCheckIssue({
    ...options,
    reason: options.reason ?? `${options.title} failed.`,
    rootDir: '/repo',
  });
}

function createRun(
  overrides: Partial<LiminaCheckRunSummary> &
    Pick<LiminaCheckRunSummary, 'result' | 'tasks'>,
): LiminaCheckRunSummary {
  return {
    command: 'limina check',
    completedAt: '2026-07-17T00:00:01.000Z',
    configPath: '/repo/limina.config.mjs',
    createdAt: '2026-07-17T00:00:00.000Z',
    ...overrides,
  };
}

function createTimedRun(
  overrides: Partial<LiminaCheckRunSummary> &
    Pick<LiminaCheckRunSummary, 'result' | 'tasks'>,
): LiminaCheckRunSummary {
  return createRun({
    completedAt: '2026-06-20T00:00:03.000Z',
    createdAt: '2026-06-20T00:00:00.000Z',
    durationMs: 3000,
    pipeline: 'default',
    startedAt: '2026-06-20T00:00:00.000Z',
    ...overrides,
  });
}

function taskSummary(
  id: string,
  issueTask: LiminaCheckTaskName,
  options: Partial<LiminaCheckRunTaskSummary> = {},
): LiminaCheckRunTaskSummary {
  return {
    ...(options.checksTotal !== undefined && {
      checksPassed: options.checksTotal,
    }),
    generation: 0,
    id,
    issueTask,
    kind: 'task',
    label: options.label ?? issueTask,
    state: 'passed',
    ...options,
  };
}

function checkItem(
  name: string,
  checksTotal?: number,
  options: Omit<
    ValidationCheckItemSnapshot,
    'checksTotal' | 'itemKind' | 'name' | 'status'
  > & {
    status?: ValidationCheckItemSnapshot['status'];
  } = {},
): ValidationCheckItemSnapshot {
  return {
    ...(checksTotal !== undefined && {
      checksPassed: checksTotal,
      checksTotal,
      issues: 0,
    }),
    itemKind: 'check',
    name,
    status: 'passed',
    ...options,
  };
}

const phaseItem = (
  name: string,
  durationMs: number,
): ExecutionPhaseItemSnapshot => ({
  durationMs,
  itemKind: 'phase',
  name,
  status: 'passed',
});

function targetItem(
  hexCharacter: string,
  name: string,
  options: Omit<CheckerTargetCheckItemSnapshot, 'id' | 'itemKind' | 'name'>,
): CheckerTargetCheckItemSnapshot {
  return {
    checksPassed: 0,
    checksTotal: 0,
    id: `checker-target:${hexCharacter.repeat(64)}`,
    issues: 0,
    itemKind: 'checker-target',
    name,
    ...options,
  };
}

function renderSummary(options: {
  daemonBacked?: boolean;
  issues?: CheckRunSummaryHumanOptions['issues'];
  run: LiminaCheckRunSummary;
  verbose?: boolean;
}): { colored: string; plain: string } {
  const colored = formatCheckRunSummaryHumanWithColor({
    color: true,
    issues: options.issues ?? [],
    rootDir: '/repo',
    run: options.run,
    ...(options.daemonBacked !== undefined && {
      daemonBacked: options.daemonBacked,
    }),
    ...(options.verbose !== undefined && { verbose: options.verbose }),
  });

  return { colored, plain: stripAnsi(colored) };
}

function expectText(
  text: string,
  expected: {
    contains?: readonly string[];
    excludes?: readonly string[];
    matches?: readonly RegExp[];
    notMatches?: readonly RegExp[];
  },
): void {
  const {
    contains = [],
    excludes = [],
    matches = [],
    notMatches = [],
  } = expected;

  for (const snippet of contains) expect(text).toContain(snippet);
  for (const snippet of excludes) expect(text).not.toContain(snippet);
  for (const pattern of matches) expect(text).toMatch(pattern);
  for (const pattern of notMatches) expect(text).not.toMatch(pattern);
}

describe('check run summary reporting', () => {
  it('preserves distinct locations for the same diagnostic in standalone Graph output', () => {
    const detailLines = [
      "tsconfig.json(1,39): error TS1005: ',' expected.",
      "tsconfig.json(1,55): error TS1005: ',' expected.",
      '',
    ];
    const issue = createIssue({
      code: CODES.graphCheckFailed,
      task: 'graph:check',
      title: 'Graph check failed',
      reason: `Graph check failed: ${detailLines.join('\n')}.`,
      detailLines,
    });
    const options = {
      color: false,
      issues: [issue],
      run: createRun({ result: 'failed', tasks: [] }),
      verbose: true,
    };
    const details = formatCheckIssueDetails(options);
    const summary = formatCheckRunSummaryHumanWithColor({
      ...options,
      standalone: { domain: 'graph' },
    });
    expect(details.match(/TS1005/gu)).toHaveLength(2);
    expect(details).toContain('tsconfig.json(1,39)');
    expect(details).toContain('tsconfig.json(1,55)');
    expect(summary).not.toContain('TS1005');
    expect(summary).toContain(CODES.graphCheckFailed);
    const combined = formatCheckRunSummaryHumanWithColor(options);
    expect(combined.match(/TS1005/gu)).toHaveLength(2);
    expect(issue.detailLines).toEqual(detailLines);
  });

  it('reports every inferred checker ambiguity separately from real blockers', () => {
    const warnings = Array.from({ length: 7 }, (_, index) =>
      createFrameworkInferenceIssue({
        rootDir: '/repo',
        ambiguity: {
          sourceConfigPath: `/repo/packages/app-${index}/tsconfig.json`,
          checkers: ['astro', 'svelte-check'],
        },
      }),
    );
    const failure = createIssue({
      code: CODES.sourceCheckFailed,
      task: 'source:check',
      title: 'Actual source failure',
    });

    for (const issues of [warnings, [failure, ...warnings]]) {
      const { plain } = renderSummary({
        issues,
        run: createRun({
          result: issues.includes(failure) ? 'failed' : 'passed',
          tasks: [],
        }),
      });
      const [beforeWarnings, warningSection] = plain.split('Warnings:', 2);

      expect(warningSection).toBeDefined();
      expect(beforeWarnings).not.toContain(
        'Ambiguous framework checker inference',
      );
      if (issues.includes(failure)) {
        expect(beforeWarnings).toContain('Actual source failure');
      }
      for (let index = 0; index < 7; index += 1) {
        expect(warningSection).toContain(`packages/app-${index}/tsconfig.json`);
      }
      expect(
        warningSection?.match(
          /Inferred framework checkers: astro, svelte-check/gu,
        ),
      ).toHaveLength(7);
      expectText(warningSection ?? '', {
        contains: [
          'Selected semantic authority: TypeScript',
          'Local owner before Build Checker Coloring: Pending',
          'existing Auto fallback',
        ],
      });
    }
  });

  it('renders advisory proof warnings separately without marking proof:check as failing', () => {
    const warning = createLiminaCheckIssue({
      code: CODES.proofAncestorEntryMissing,
      detailLines: [
        'config: packages/pkg/tsconfig.src.json',
        'default: packages/pkg/tsconfig.json',
      ],
      filePath: '/repo/packages/pkg/tsconfig.src.json',
      fix: 'Optionally merge this single config into tsconfig.json to simplify the directory layout.',
      packageName: '@example/pkg',
      reason:
        'directories with only one type environment can make tsconfig.json the leaf entry instead of wrapping a single named config.',
      rootDir: '/repo',
      severity: 'warning',
      task: 'proof:check',
      title:
        'Single typecheck environment can use default tsconfig.json directly',
    });
    const proofTask = taskSummary('proof:check', 'proof:check', {
      checkItems: [
        checkItem('project routes and configs', 2, {
          durationMs: 20,
          unit: 'configs',
        }),
      ],
      durationMs: 25,
    });
    const { plain } = renderSummary({
      issues: [warning],
      run: createRun({
        result: 'passed',
        tasks: [proofTask],
      }),
    });
    const [beforeWarnings, warningSection] = plain.split('Warnings:', 2);

    expect(beforeWarnings).toContain('✓ proof:check');
    expect(beforeWarnings).toContain('Open issues: 1');
    expect(beforeWarnings).not.toContain('1 issue');
    expect(beforeWarnings).not.toContain(
      'Single typecheck environment can use default tsconfig.json directly',
    );
    expectText(warningSection ?? '', {
      contains: [
        'Single typecheck environment can use default tsconfig.json directly:',
        'packages/pkg/tsconfig.src.json',
        'config: packages/pkg/tsconfig.src.json',
        'default: packages/pkg/tsconfig.json',
        'Optionally merge this single config into tsconfig.json to simplify the directory',
      ],
    });
  });

  it('creates issue overview counts for result and impact fields', () => {
    const overview = createIssueOverview([
      createIssue({
        code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        filePath: '/repo/packages/app/src/index.ts',
        packageName: '@example/app',
        task: 'source:check',
        title: 'Unauthorized bare package import',
      }),
      createIssue({
        code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        filePath: '/repo/packages/app/src/theme.ts',
        packageName: '@example/app',
        task: 'source:check',
        title: 'Unauthorized bare package import',
      }),
      createIssue({
        code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
        filePath: '/repo/packages/shared/src/index.ts',
        packageName: '@example/shared',
        task: 'proof:check',
        title: 'Uncovered source file',
      }),
    ]);

    expect(overview.issueCount).toBe(3);
    expect(overview.affectedPackages).toBe(2);
    expect(overview.affectedScopes).toBe(2);
    expect(overview.affectedFiles).toBe(3);
    expect(overview.tasks[0]).toEqual({ count: 2, name: 'source:check' });
    expect(overview.rules[0]).toEqual({
      count: 2,
      name: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
    });
  });

  it('selects at most five top blockers by severity, count, and impact', () => {
    const issueRow = (
      code: LiminaWritableCheckIssueCode,
      relativePath: string,
      packageName: string,
      task: LiminaCheckTaskName,
      title: string,
    ) =>
      createIssue({
        code,
        filePath: `/repo/packages/${relativePath}`,
        packageName,
        task,
        title,
      });
    const issues = [
      issueRow(
        CODES.sourceCheckFailed,
        'app/src/a.ts',
        '@example/app',
        'source:check',
        'Rule A',
      ),
      issueRow(
        CODES.sourceCheckFailed,
        'app/src/b.ts',
        '@example/app',
        'source:check',
        'Rule A',
      ),
      issueRow(
        CODES.sourceCheckFailed,
        'lib/src/a.ts',
        '@example/lib',
        'source:check',
        'Rule A',
      ),
      issueRow(
        CODES.sourceCheckFailed,
        'lib/src/a-variant.ts',
        '@example/lib',
        'source:check',
        'Rule A variant',
      ),
      issueRow(
        CODES.graphAccessDenied,
        'app/src/c.ts',
        '@example/app',
        'graph:check',
        'Rule B',
      ),
      issueRow(
        CODES.proofAncestorEntryMissing,
        'lib/src/c.ts',
        '@example/lib',
        'proof:check',
        'Rule C',
      ),
      issueRow(
        CODES.proofCheckFailed,
        'lib/src/d.ts',
        '@example/lib',
        'proof:check',
        'Rule D',
      ),
      issueRow(
        CODES.sourceDependencyDenied,
        'lib/src/e.ts',
        '@example/lib',
        'source:check',
        'Rule E',
      ),
      issueRow(
        CODES.proofUncoveredSourceFile,
        'lib/src/f.ts',
        '@example/lib',
        'proof:check',
        'Rule F',
      ),
    ];
    const blockers = selectTopBlockers(issues);

    expect(blockers).toHaveLength(5);
    expect(blockers[0]).toMatchObject({
      affectedPackages: 2,
      code: CODES.sourceCheckFailed,
      count: 4,
      packages: [
        { count: 2, name: '@example/app' },
        { count: 2, name: '@example/lib' },
      ],
      task: 'source:check',
    });
    expect(
      blockers.filter((blocker) => blocker.code === CODES.sourceCheckFailed),
    ).toHaveLength(1);
    expect(
      blockers.map((blocker: CheckTopBlocker) => blocker.code),
    ).not.toContain(CODES.sourceDependencyDenied);
  });

  it('formats a human run summary with task state and next commands', () => {
    const issue = createIssue({
      code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
      filePath: '/repo/packages/app/src/index.ts',
      fixSteps: [
        'Declare "@components/shared" in docs/package.json dependencies.',
      ],
      packageName: '@example/app',
      task: 'source:check',
      title: 'Unauthorized bare package import',
    });
    const run = createTimedRun({
      result: 'failed',
      tasks: [
        taskSummary('graph', 'graph:check', {
          checkItems: [checkItem('project references', 37)],
          checksTotal: 37,
          completedAt: '2026-06-20T00:00:01.000Z',
          durationMs: 1000,
          startedAt: '2026-06-20T00:00:00.000Z',
        }),
        taskSummary('source', 'source:check', {
          checkItems: [
            checkItem('source import authority', 37, {
              checksPassed: 0,
              issues: 1,
              status: 'failed',
            }),
          ],
          checksPassed: 0,
          checksTotal: 37,
          completedAt: '2026-06-20T00:00:02.000Z',
          durationMs: 1000,
          reason: 'source:check failed',
          startedAt: '2026-06-20T00:00:01.000Z',
          state: 'failed',
        }),
        taskSummary('proof', 'proof:check', {
          checksTotal: 37,
          completedAt: '2026-06-20T00:00:03.000Z',
          durationMs: 1000,
          startedAt: '2026-06-20T00:00:02.000Z',
        }),
      ],
    });
    const { colored, plain } = renderSummary({ issues: [issue], run });

    expectText(plain, {
      contains: [
        'Limina check summary',
        'Config: limina.config.mjs',
        'Duration: 3.0s (wall)',
        'Open issues: 1',
        'Snapshot: .limina/check/last-run.json',
        'Checks:',
        '✓ graph:check',
        '✓ project references',
        '✕ source:check',
        '✕ source import authority',
        '37 checks',
        '1 issue',
        'proof:check',
        'Issue overview:',
        'Total: 1 error',
        'Primary blockers:',
        'Packages: @example/app (1)',
        'Next commands:',
        'limina check --issues --task source:check --verbose',
        'limina check --issues --format json',
        'By rule: limina check --issues --rule LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        '--verbose',
      ],
      excludes: [
        'Result: FAILED',
        'Command:',
        'Executed tasks:',
        'Passed tasks:',
        'Adaptation:',
        'Not reached after: source:check',
        'Blocked at: source:check',
        'issues 0',
        'skipped',
        'Fix:',
        'Declare "@components/shared" in docs/package.json dependencies.',
      ],
    });
    expectText(colored, {
      contains: [
        `${ansi(36, 'Config:')} limina.config.mjs`,
        ansi(36, 'Checks:'),
        ansi(32, '✓ graph:check'),
        ansi(32, '✓ project references'),
        ansi(31, '✕ source:check'),
        ansi(31, '✕ source import authority'),
        ansi(35, 'Issue overview:'),
      ],
    });
  });

  it('uses the stable issue task in next commands for custom commands', () => {
    const label = 'node -e "process.exit(7)" --label "two words"';
    const issue = createIssue({
      code: 'LIMINA_COMMAND_FAILED',
      reason: 'custom command failed',
      task: 'command',
      title: 'Pipeline command failed',
    });
    const { plain } = renderSummary({
      issues: [issue],
      run: createRun({
        blockedBy: { id: 'custom-command', label },
        command: 'limina check custom',
        result: 'failed',
        tasks: [
          taskSummary('custom-command', 'command', {
            completedAt: '2026-07-17T00:00:01.000Z',
            kind: 'command',
            label,
            state: 'failed',
          }),
          taskSummary('source', 'source:check', { state: 'planned' }),
          taskSummary('typecheck', 'checker:typecheck', { state: 'disabled' }),
        ],
      }),
    });

    expectText(plain, {
      contains: [
        `Blocked at: ${label}`,
        `Not reached after: ${label} (1 task)`,
        label,
        'limina check --issues --task command --verbose',
      ],
      excludes: [`--task ${label}`],
    });
  });

  it('sums child check counts for task rows and abbreviates large values', () => {
    const issue = createIssue({
      code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
      filePath: '/repo/packages/app/src/index.ts',
      packageName: '@example/app',
      task: 'source:check',
      title: 'Unauthorized bare package import',
    });
    const run = createTimedRun({
      result: 'failed',
      tasks: [
        taskSummary('source', 'source:check', {
          checkItems: [
            checkItem('source graph routes', 1200),
            checkItem('source import authority', 300, {
              checksPassed: 150,
              issues: 1500,
              status: 'failed',
            }),
          ],
          checksPassed: 0,
          checksTotal: 23,
          completedAt: '2026-06-20T00:00:03.000Z',
          durationMs: 3000,
          reason: 'source:check failed',
          startedAt: '2026-06-20T00:00:00.000Z',
          state: 'failed',
        }),
      ],
    });
    const { colored, plain } = renderSummary({ issues: [issue], run });

    expectText(plain, {
      matches: [
        /✕ source:check\s+1\.5K checks\s+1 issue/u,
        /✓ source graph routes\s+1\.2K checks/u,
        /✕ source import authority\s+300 checks\s+1\.5K issues/u,
      ],
    });
    expectText(colored, {
      contains: [
        ansi(32, '✓ source graph routes'),
        ansi(31, '✕ source import authority'),
      ],
    });
  });

  it('aligns unit count, issue count, and duration columns across failed task and child rows', () => {
    const issues = [
      createIssue({
        code: 'LIMINA_GRAPH_REFERENCE_MISSING',
        filePath: '/repo/packages/app/src/index.ts',
        packageName: '@example/app',
        task: 'graph:check',
        title: 'Missing project reference',
      }),
      createIssue({
        code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        filePath: '/repo/packages/app/src/theme.ts',
        packageName: '@example/app',
        task: 'source:check',
        title: 'Unauthorized bare package import',
      }),
    ];
    const run = createTimedRun({
      result: 'failed',
      tasks: [
        taskSummary('graph', 'graph:check', {
          checkItems: [
            checkItem('source graph routes', 10, {
              checksPassed: 2,
              durationMs: 594,
              issues: 8,
              status: 'failed',
            }),
            checkItem('project references', 465, { durationMs: 16 }),
          ],
          checksPassed: 467,
          checksTotal: 512,
          completedAt: '2026-06-20T00:00:01.000Z',
          durationMs: 8100,
          startedAt: '2026-06-20T00:00:00.000Z',
          state: 'failed',
        }),
        taskSummary('source', 'source:check', {
          checkItems: [
            checkItem('source import authority', 4700, {
              checksPassed: 2500,
              durationMs: 2400,
              issues: 32,
              status: 'failed',
            }),
          ],
          checksPassed: 2500,
          checksTotal: 6200,
          completedAt: '2026-06-20T00:00:03.000Z',
          durationMs: 3700,
          startedAt: '2026-06-20T00:00:01.000Z',
          state: 'failed',
        }),
      ],
    });
    const { plain } = renderSummary({ issues, run });
    const checkLines = plain
      .split('\n')
      .filter((line) => /[✓✕] /u.test(line) && /\bchecks\b/u.test(line));
    const endColumnsFor = (pattern: RegExp) =>
      new Set(
        checkLines.map((line) => {
          const match = pattern.exec(line);
          return match === null ? undefined : match.index + match[0].length;
        }),
      ).size;

    expect(checkLines).toHaveLength(5);
    expect(endColumnsFor(/\b\d+(?:\.\d+)?[KMGTPE]? checks\b/u)).toBe(1);
    expect(endColumnsFor(/\b(?:\d+ms|\d+\.\d+s)\b/u)).toBe(1);
  });

  it('formats a passed run summary without issue sections', () => {
    const run = createTimedRun({
      completedAt: '2026-06-20T00:00:12.100Z',
      durationMs: 12_100,
      result: 'passed',
      tasks: [
        taskSummary('graph', 'graph:check', {
          checksTotal: 37,
          completedAt: '2026-06-20T00:00:01.100Z',
          durationMs: 1100,
          startedAt: '2026-06-20T00:00:00.000Z',
        }),
        taskSummary('source', 'source:check', {
          checksTotal: 37,
          completedAt: '2026-06-20T00:00:04.900Z',
          durationMs: 3800,
          startedAt: '2026-06-20T00:00:01.100Z',
        }),
      ],
    });
    const { colored, plain } = renderSummary({ run });

    expectText(plain, {
      contains: [
        'Limina check summary',
        'Duration: 12.1s (wall)',
        'Checks:',
        '37 checks',
        '✓ graph:check',
        '✓ source:check',
      ],
      excludes: [
        'Result: PASSED',
        'Command:',
        'Executed tasks:',
        'Passed tasks:',
        'Open issues:',
        'Adaptation:',
        'issues 0',
        'Snapshot:',
        'Issue overview:',
      ],
    });
    expect(colored).toContain(`${ansi(36, 'Duration:')} 12.1s (wall)`);
  });

  it.each(['passed', 'failed', 'blocked'] as const)(
    'expands %s run metadata without rendering raw issue details',
    (result) => {
      const issue = createIssue({
        code: CODES.sourceCheckFailed,
        detailLines: ['RAW_ISSUE_DETAIL_MUST_STAY_HIDDEN'],
        filePath: '/repo/packages/app/src/index.ts',
        packageName: '@example/app',
        task: 'source:check',
        title: 'Root A',
      });
      const run = createRun({
        ...(result === 'blocked' && {
          blockedBy: { id: 'source', label: 'source:check' },
        }),
        result,
        tasks: [
          taskSummary('source', 'source:check', {
            completedAt: '2026-07-17T00:00:01.000Z',
            durationMs: 1000,
            state: result === 'passed' ? 'passed' : 'failed',
          }),
        ],
      });
      const issues = result === 'passed' ? [] : [issue];
      const { plain: regular } = renderSummary({ issues, run });
      const { plain: verbose } = renderSummary({ issues, run, verbose: true });

      expect(verbose).not.toBe(regular);
      expectText(verbose, {
        contains: ['Snapshot: .limina/check/last-run.json'],
        excludes: ['RAW_ISSUE_DETAIL_MUST_STAY_HIDDEN'],
      });
      if (result === 'passed') {
        expect(regular).not.toContain('Snapshot:');
      } else {
        expect(regular).toContain('Snapshot: .limina/check/last-run.json');
      }
    },
  );

  it('uncaps verbose task, rule, package, and blocker summaries', () => {
    const issueCodes = [
      CODES.sourcePackageImportInvalid,
      CODES.sourceCrossGovernanceBoundary,
      CODES.sourceImportAuthorityInvalid,
      CODES.sourceKnipConfigInvalid,
      CODES.sourceOwnerInvalid,
      CODES.sourceUnusedWorkspaceDependency,
    ] as const;
    const issues = issueCodes.map((code, index) =>
      createIssue({
        code,
        detailLines: [`RAW_DETAIL_${index}`],
        filePath: `/repo/packages/p${index}/src/index.ts`,
        packageName: `@example/p${index}`,
        task: 'source:check',
        title: `Rule ${index}`,
      }),
    );
    const run = createRun({
      configPath: undefined,
      result: 'failed',
      tasks: Array.from({ length: 13 }, (_, index) =>
        taskSummary(`task-${index}`, 'source:check', {
          checkItems: [
            checkItem(`check item ${index}`, undefined, {
              durationMs: index + 1,
            }),
          ],
          durationMs: index + 1,
          label: `task ${String(index).padStart(2, '0')}`,
          startedAt: '2026-07-17T00:00:00.000Z',
          completedAt: new Date(
            Date.UTC(2026, 6, 17, 0, 0, 0, index + 1),
          ).toISOString(),
          state: index === 0 ? 'failed' : 'passed',
        }),
      ),
    });
    const { plain: regular } = renderSummary({ issues, run });
    const { plain: verbose } = renderSummary({ issues, run, verbose: true });

    expectText(regular, {
      contains: ['... 1 more tasks'],
      excludes: [issueCodes[5]],
      matches: [/Checks: +13ms │/u],
    });
    expectText(verbose, {
      matches: [/Checks: +13ms │/u],
      contains: [
        'task 12',
        'check item 12',
        issueCodes[5],
        '@example/p5',
        'Affected files: 1',
        'Representative: packages/p5/src/index.ts',
      ],
      excludes: ['... 1 more tasks', 'RAW_DETAIL_5'],
    });
  });

  it('measures each section across parallel and separated runners before grouping tasks', () => {
    const run = createTimedRun({
      cachePublishDurationMs: 80,
      result: 'failed',
      tasks: [
        taskSummary('prepare', 'core:analyze', {
          kind: 'preparation',
          startedAt: '2026-06-20T00:00:00.000Z',
          completedAt: '2026-06-20T00:00:00.100Z',
          durationMs: 100,
        }),
        taskSummary('build', 'checker:build', {
          startedAt: '2026-06-20T00:00:00.250Z',
          completedAt: '2026-06-20T00:00:00.850Z',
          durationMs: 600,
        }),
        taskSummary('typecheck', 'checker:typecheck', {
          startedAt: '2026-06-20T00:00:00.200Z',
          completedAt: '2026-06-20T00:00:00.700Z',
          durationMs: 500,
        }),
        taskSummary('command', 'command', {
          kind: 'command',
          label: 'lint',
          startedAt: '2026-06-20T00:00:01.000Z',
          completedAt: '2026-06-20T00:00:01.100Z',
          durationMs: 100,
          state: 'failed',
        }),
        taskSummary('disabled', 'checker:typecheck', {
          startedAt: '2026-06-20T00:00:02.000Z',
          completedAt: '2026-06-20T00:00:02.001Z',
          durationMs: 1,
          state: 'disabled',
        }),
      ],
    });
    const { plain } = renderSummary({ run, verbose: true });
    expectText(plain, {
      matches: [
        /Preparation: +100ms │/u,
        /Checks: +900ms │/u,
        /✕ lint +100ms │/u,
        /Finalize: +80ms │/u,
      ],
    });
  });

  it('labels only sub-millisecond cache hits and aligns their terminal columns', () => {
    const items = createCheckItemAccumulator(
      () => 0,
      () => 0,
    );
    items.record('source graph routes', { durationMs: 0 });
    items.record('project references', { isCacheHit: true, durationMs: 0.99 });
    items.record('reference completeness', { isCacheHit: true, durationMs: 1 });
    const run = createTimedRun({
      result: 'passed',
      tasks: [
        taskSummary('graph', 'graph:check', {
          checkItems: items.getItems(),
          startedAt: '2026-06-20T00:00:00.000Z',
          completedAt: '2026-06-20T00:00:00.001Z',
          durationMs: 0.9,
        }),
      ],
    });
    for (const isVerbose of [false, true]) {
      const { plain } = renderSummary({ run, verbose: isVerbose });
      expect(plain).toMatch(/source graph routes\s+0 checks\s+<1ms/u);
      expect(plain).toMatch(/project references\s+0 checks\s+cached/u);
      expect(plain).toMatch(/reference completeness\s+0 checks\s+1ms/u);
      expect(plain).toMatch(/Checks: +<1ms │/u);
      expect(plain).toMatch(/✓ graph:check +<1ms │/u);
      expect(plain.match(/0 checks +(?:cached|<1ms|1ms) │/gu)).toHaveLength(3);
    }
    const snapshot = JSON.stringify(run);
    expect(JSON.parse(snapshot).tasks[0].checkItems[1]).toEqual(
      checkItem('project references', 0, { durationMs: 0.99 }),
    );
  });

  it('preserves long labels without pushing times out of the last column', () => {
    const label = `lint ${'x'.repeat(70)}`;
    const run = createTimedRun({
      result: 'passed',
      tasks: [
        taskSummary('lint', 'command', {
          kind: 'command',
          label,
          checkItems: [checkItem('command execution', 1, { unit: 'commands' })],
          durationMs: 50,
          startedAt: '2026-06-20T00:00:00.000Z',
          completedAt: '2026-06-20T00:00:00.050Z',
        }),
      ],
    });
    const { plain } = renderSummary({ run });
    expect(plain).toContain(label);
    expect(plain).toMatch(/Checks: +50ms │/u);
    expect(plain).toMatch(/1 command +50ms │/u);
  });

  it('reconciles preparation, phases, finalize timing, domain units, and filters redundant items in compact vs verbose views', () => {
    const run = createRun({
      cachePublishDurationMs: 2400,
      completedAt: '2026-07-17T00:00:43.700Z',
      configPath: '/repo/limina.config.mts',
      durationMs: 43_700,
      pipeline: 'default',
      result: 'passed',
      startedAt: '2026-07-17T00:00:00.000Z',
      tasks: [
        taskSummary('prep:core', 'core:analyze', {
          checkItems: [
            phaseItem('discover checker ownership', 600),
            phaseItem('analyze workspace dependencies', 9600),
          ],
          completedAt: '2026-07-17T00:00:10.200Z',
          durationMs: 10_200,
          kind: 'preparation',
          startedAt: '2026-07-17T00:00:00.000Z',
        }),
        taskSummary('task:graph', 'graph:check', {
          checkItems: [
            phaseItem('prepare graph check inputs', 3800),
            checkItem('source graph routes', 17, {
              durationMs: 0.02,
              unit: 'projects',
            }),
            checkItem('project references', 690, {
              durationMs: 123,
              unit: 'checks',
            }),
            checkItem('reference completeness', 8, {
              durationMs: 4,
              unit: 'references',
            }),
          ],
          checksTotal: 715,
          completedAt: '2026-07-17T00:00:14.100Z',
          durationMs: 3900,
          startedAt: '2026-07-17T00:00:10.200Z',
        }),
        taskSummary('task:source', 'source:check', {
          checkItems: [
            phaseItem('prepare source check inputs', 60),
            checkItem('source graph routes', 17, {
              durationMs: 0.01,
              unit: 'projects',
            }),
            checkItem('source import authority', 13_424, {
              durationMs: 711,
              unit: 'imports',
            }),
          ],
          checksTotal: 13_441,
          completedAt: '2026-07-17T00:00:20.800Z',
          durationMs: 6700,
          startedAt: '2026-07-17T00:00:14.100Z',
        }),
        taskSummary('task:proof', 'proof:check', {
          checkItems: [
            phaseItem('prepare proof inputs', 2900),
            checkItem('proof allowlist', 0, {
              durationMs: 0.05,
              unit: 'rules',
            }),
            checkItem('source coverage', 2087, {
              durationMs: 75,
              unit: 'files',
            }),
          ],
          checksTotal: 2087,
          completedAt: '2026-07-17T00:00:24.100Z',
          durationMs: 3300,
          startedAt: '2026-07-17T00:00:20.800Z',
        }),
        taskSummary('task:typecheck', 'checker:typecheck', {
          checkItems: [
            targetItem('a', 'reused tsc checker entry', {
              status: 'reused',
              unit: 'entries',
            }),
            targetItem('b', 'reused tsgo checker entry', {
              status: 'reused',
              unit: 'entries',
            }),
            targetItem('c', 'astro: examples/astro/tsconfig.json', {
              checksPassed: 1,
              checksTotal: 1,
              commandDurationMs: 1400,
              durationMs: 2300,
              status: 'passed',
              unit: 'targets',
            }),
            phaseItem('validate reused Svelte producer receipt', 1200),
            phaseItem('prepare Svelte consumer inputs', 60),
            phaseItem('verify build inputs', 70),
          ],
          checksTotal: 1,
          completedAt: '2026-07-17T00:00:30.300Z',
          durationMs: 6200,
          startedAt: '2026-07-17T00:00:24.100Z',
        }),
      ],
    });
    const { plain: compact } = renderSummary({ run });
    const { plain: verbose } = renderSummary({ run, verbose: true });

    expectText(compact, {
      contains: [
        'Preparation:',
        '✓ core:analyze',
        'Checks:',
        'Finalize:',
        '✓ publish analysis cache',
        '✓ astro: examples/astro/tsconfig.json',
        '<1ms',
        '17 projects',
        '690 checks',
        '8 references',
        '13.4K imports',
        '2.1K files',
      ],
      excludes: [
        'discover checker ownership',
        'prepare graph check inputs',
        'prepare source check inputs',
        'prepare proof inputs',
        'validate reused Svelte producer receipt',
        'prepare Svelte consumer inputs',
        'verify build inputs',
        'setup & overhead',
        '0ms',
        '715 ',
        '13.4K checks',
        'reused tsc checker entry',
        'reused tsgo checker entry',
        '◇',
        'proof allowlist',
      ],
      matches: [/✓ checker:typecheck\s+1 target\s+6\.2s/u],
    });
    expect(compact.match(/source graph routes/gu)).toHaveLength(1);
    expectText(verbose, {
      contains: [
        'discover checker ownership',
        'proof allowlist',
        '· reused 2 producer entries',
        '2.3s (cmd 1.4s)',
      ],
      matches: [
        /· prepare graph check inputs\s+3\.8s/u,
        /· prepare source check inputs\s+60ms/u,
        /· prepare proof inputs\s+2\.9s/u,
        /· validate reused Svelte producer receipt\s+1\.2s/u,
        /· prepare Svelte consumer inputs\s+60ms/u,
        /· verify build inputs\s+70ms/u,
      ],
    });
    expect(verbose.match(/source graph routes/gu)).toHaveLength(2);
  });

  it('groups disabled checker tasks, marks blocked targets with ⊘, and isolates command issues', () => {
    const commandFailure = createIssue({
      code: 'LIMINA_COMMAND_FAILED',
      reason: 'eslint failed',
      task: 'command',
      title: 'Pipeline command failed',
    });
    const run = createRun({
      completedAt: '2026-07-17T00:00:03.000Z',
      configPath: '/repo/limina.config.mts',
      durationMs: 3000,
      result: 'failed',
      startedAt: '2026-07-17T00:00:00.000Z',
      tasks: [
        taskSummary('cmd:prettier', 'command', {
          checkItems: [
            checkItem('command execution', 1, {
              durationMs: 100,
              unit: 'commands',
            }),
          ],
          checksTotal: 1,
          completedAt: '2026-07-17T00:00:01.000Z',
          durationMs: 100,
          kind: 'command',
          label: 'prettier --check .',
          startedAt: '2026-07-17T00:00:00.000Z',
        }),
        taskSummary('cmd:eslint', 'command', {
          checkItems: [
            checkItem('command execution', 1, {
              checksPassed: 0,
              durationMs: 200,
              issues: 1,
              status: 'failed',
              unit: 'commands',
            }),
          ],
          checksPassed: 0,
          checksTotal: 1,
          completedAt: '2026-07-17T00:00:02.000Z',
          durationMs: 200,
          kind: 'command',
          label: 'eslint .',
          reason: 'eslint . failed',
          startedAt: '2026-07-17T00:00:01.000Z',
          state: 'failed',
        }),
        taskSummary('task:build', 'checker:build', {
          checkItems: [
            { ...phaseItem('verify build inputs', 20), status: 'failed' },
            targetItem('d', 'svelte-check: examples/svelte/tsconfig.json', {
              status: 'blocked',
              unit: 'targets',
            }),
          ],
          checksTotal: 0,
          completedAt: '2026-07-17T00:00:02.500Z',
          durationMs: 500,
          reason: 'checker:build failed',
          startedAt: '2026-07-17T00:00:02.000Z',
          state: 'failed',
        }),
        taskSummary('task:typecheck', 'checker:typecheck', {
          completedAt: '2026-07-17T00:00:02.600Z',
          durationMs: 0.4,
          startedAt: '2026-07-17T00:00:02.600Z',
          state: 'disabled',
        }),
      ],
    });
    const { colored, plain } = renderSummary({ issues: [commandFailure], run });

    expectText(plain, {
      contains: [
        'Open issues: 1',
        '⊘ svelte-check: examples/svelte/tsconfig.json',
      ],
      excludes: ['◇ checker:typecheck (no framework targets)'],
      matches: [
        /✕ checker check\s+500ms/u,
        /✕ verify build inputs\s+20ms/u,
        /✓ prettier --check \.\s+1 command\s+100ms/u,
        /✕ eslint \.\s+1 command\s+1 issue\s+200ms/u,
      ],
      notMatches: [/✓ prettier --check \..*issue/u],
    });
    expect(colored).toContain(
      ansi(33, '⊘ svelte-check: examples/svelte/tsconfig.json'),
    );
  });

  it('aggregates paired checker build and typecheck issues while keeping standalone disabled typecheck explicit', () => {
    const buildIssue = createIssue({
      code: CODES.checkerBuildFailed,
      task: 'checker:build',
      title: 'TSC declaration error',
    });
    const typecheckIssue = createIssue({
      code: CODES.checkerTypecheckFailed,
      task: 'checker:typecheck',
      title: 'Vue template error',
    });
    const pairedRun = createTimedRun({
      result: 'failed',
      tasks: [
        taskSummary('task:typecheck', 'checker:typecheck', {
          durationMs: 120,
          state: 'failed',
        }),
        taskSummary('task:build', 'checker:build', {
          durationMs: 280,
          state: 'failed',
        }),
      ],
    });
    const pairedDisabledFirst = createTimedRun({
      result: 'passed',
      tasks: [
        taskSummary('task:typecheck', 'checker:typecheck', {
          durationMs: 5,
          state: 'disabled',
        }),
        taskSummary('task:build', 'checker:build', {
          durationMs: 200,
          state: 'passed',
        }),
      ],
    });
    const standaloneDisabled = createTimedRun({
      result: 'passed',
      tasks: [
        taskSummary('task:typecheck', 'checker:typecheck', {
          durationMs: 0.4,
          state: 'disabled',
        }),
      ],
    });

    expectText(
      renderSummary({ issues: [buildIssue, typecheckIssue], run: pairedRun })
        .plain,
      {
        excludes: ['checker:build', 'checker:typecheck'],
        matches: [/✕ checker check\s+2 issues\s+400ms/u],
      },
    );
    expectText(renderSummary({ run: pairedDisabledFirst }).plain, {
      excludes: ['checker:typecheck (no framework targets)'],
      matches: [/✓ checker check\s+200ms/u],
    });
    expectText(renderSummary({ run: standaloneDisabled }).plain, {
      matches: [
        /◇ checker:typecheck \(no framework targets\)\s+disabled\s+<1ms/u,
      ],
    });
  });

  it('hides healthy daemon preparation and finalize sections unless verbose or failed', () => {
    const healthyRun = createTimedRun({
      cachePublishDurationMs: 15,
      result: 'passed',
      tasks: [
        taskSummary('prep:validate', 'workspace:validate', {
          durationMs: 2,
          kind: 'preparation',
          state: 'passed',
        }),
        taskSummary('prep:analyze', 'core:analyze', {
          durationMs: 40,
          kind: 'preparation',
          state: 'passed',
        }),
        taskSummary('task:graph', 'graph:check', {
          checksTotal: 1,
          durationMs: 10,
          state: 'passed',
        }),
      ],
    });

    expectText(renderSummary({ daemonBacked: true, run: healthyRun }).plain, {
      contains: ['✓ graph:check'],
      excludes: [
        'Preparation:',
        'workspace:validate',
        'Finalize:',
        'publish analysis cache',
      ],
    });
    expectText(
      renderSummary({ daemonBacked: true, run: healthyRun, verbose: true })
        .plain,
      {
        contains: [
          'Preparation:',
          'workspace:validate',
          'Finalize:',
          'publish analysis cache',
        ],
      },
    );

    const failedPrepRun = createTimedRun({
      result: 'failed',
      tasks: [
        taskSummary('prep:analyze', 'core:analyze', {
          durationMs: 40,
          kind: 'preparation',
          reason: 'core analysis failed',
          state: 'failed',
        }),
      ],
    });
    expectText(
      renderSummary({ daemonBacked: true, run: failedPrepRun }).plain,
      {
        contains: ['Preparation:', '✕ core:analyze'],
        matches: [/Checks: +│/u],
      },
    );
  });

  it('renders a single-line daemon overview by default and per-task IPC breakdown in verbose mode', () => {
    const run = createTimedRun({
      daemon: {
        analysisDurationMs: 310,
        analysisMode: 'cold',
        bindDurationMs: 315,
        connectDurationMs: 1.4,
        consumerPrepareDurationMs: 1400,
        ipcBytes: 1_258_291,
        ipcCalls: 18,
        ipcCodecDurationMs: 9,
        ipcDurationMs: 14,
        queueDurationMs: 0.4,
        rebuiltProjects: 18,
        reusedProjects: 0,
        spawnDurationMs: 45,
        spawned: true,
        totalProjects: 18,
        workDurationMs: 335,
      },
      result: 'passed',
      tasks: [
        taskSummary('task:source', 'source:check', {
          checksTotal: 10,
          daemon: {
            bytes: 317_440,
            cachedRules: 16,
            calls: 9,
            codecDurationMs: 7,
            ipcDurationMs: 11,
            totalRules: 18,
            workDurationMs: 19,
          },
          durationMs: 1200,
          state: 'passed',
        }),
        taskSummary('task:build', 'checker:build', {
          checksTotal: 2,
          daemon: {
            bytes: 20_480,
            calls: 4,
            codecDurationMs: 1.2,
            ipcDurationMs: 3,
            workDurationMs: 12,
          },
          durationMs: 400,
          state: 'passed',
        }),
        taskSummary('task:typecheck', 'checker:typecheck', {
          checksTotal: 1,
          daemon: {
            bytes: 10_240,
            calls: 2,
            codecDurationMs: 0.8,
            ipcDurationMs: 2,
            workDurationMs: 6,
          },
          durationMs: 200,
          state: 'passed',
        }),
      ],
    });

    const compact = renderSummary({ daemonBacked: true, run }).plain;
    expectText(compact, {
      contains: [
        'Daemon: started (45ms) · init 310ms (18 projects) · IPC 14ms (18 calls, 1.2 MB)',
      ],
      excludes: ['lifecycle:', 'transport:', '· daemon:'],
    });

    const detailed = renderSummary({
      daemonBacked: true,
      run,
      verbose: true,
    }).plain;
    expectText(detailed, {
      contains: [
        'Daemon: started (45ms) · init 310ms (18 projects) · IPC 14ms (18 calls, 1.2 MB)',
        'lifecycle: spawn 45ms · connect 1ms · queue <1ms · bind 315ms · consumer 1.4s',
        'transport: work 335ms · ipc 14ms (codec 9ms, wire 5ms) · 18 calls · 1.2 MB',
        '· daemon: work 19ms · ipc 11ms (codec 7ms) · 9 calls · 310 KB · 16/18 rules cached',
        '· daemon: work 18ms · ipc 5ms (codec 2ms) · 6 calls · 30 KB',
      ],
    });

    const incremental = renderSummary({
      daemonBacked: true,
      run: createTimedRun({
        daemon: {
          analysisDurationMs: 38,
          analysisMode: 'incremental',
          bindDurationMs: 40,
          changedFiles: 3,
          connectDurationMs: 0.6,
          ipcBytes: 286_720,
          ipcCalls: 11,
          ipcCodecDurationMs: 4,
          ipcDurationMs: 6,
          queueDurationMs: 120,
          rebuiltProjects: 2,
          reusedProjects: 16,
          spawned: false,
          totalProjects: 18,
          workDurationMs: 60,
        },
        result: 'passed',
        tasks: [
          taskSummary('task:graph', 'graph:check', {
            checksTotal: 1,
            durationMs: 10,
            state: 'passed',
          }),
        ],
      }),
    }).plain;
    expectText(incremental.replaceAll(/\s*│\n│\s+/gu, ' '), {
      contains: [
        'Daemon: incremental 38ms (2/18 projects, 3 files) · queue 120ms · IPC 6ms (11 calls, 280 KB)',
      ],
    });

    const prewarmed = renderSummary({
      daemonBacked: true,
      run: createTimedRun({
        daemon: {
          analysisDurationMs: 4400,
          analysisMode: 'prewarm',
          bindDurationMs: 0.4,
          changedFiles: 1,
          connectDurationMs: 0.3,
          ipcBytes: 8_703_181,
          ipcCalls: 90,
          ipcCodecDurationMs: 1,
          ipcDurationMs: 156,
          queueDurationMs: 0.2,
          rebuiltProjects: 1,
          reusedProjects: 14,
          spawned: false,
          totalProjects: 15,
          workDurationMs: 5,
        },
        result: 'passed',
        tasks: [
          taskSummary('task:graph', 'graph:check', {
            checksTotal: 1,
            durationMs: 10,
            state: 'passed',
          }),
        ],
      }),
    }).plain;
    expectText(prewarmed, {
      contains: [
        'Daemon: prewarm hit (bg 4.4s, 1/15 projects, 1 file) · IPC 156ms (90 calls, 8.3 MB)',
      ],
    });
  });
});

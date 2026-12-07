import { describe, expect, it } from 'vitest';
import {
  LIMINA_CHECK_ISSUE_CODES,
  type LiminaWritableCheckIssueCode,
} from '../check-reporting/codes';
import { createFrameworkInferenceIssue } from '../check-reporting/framework-inference';
import type { CheckIssueSnapshot } from '../check-reporting/snapshot';
import { CHECK_ISSUE_SNAPSHOT_VERSION } from '../check-reporting/snapshot';
import { createLiminaCheckIssue } from '../check-reporting/structured';
import {
  type CheckRunSummaryHumanOptions,
  type CheckTopBlocker,
  createIssueOverview,
  formatCheckRunSummaryHuman as formatCheckRunSummaryHumanWithColor,
  selectTopBlockers,
} from '../check-reporting/summary';

const ANSI_ESCAPE = String.fromCodePoint(0x1b);
const ANSI_PATTERN = new RegExp(
  String.raw`${ANSI_ESCAPE}\[[\d:;<=>?]*[\u0020-\u002F]*[\u0040-\u007E]`,
  'gu',
);

function stripAnsi(value: string): string {
  return value.replaceAll(ANSI_PATTERN, '');
}

function formatCheckRunSummaryHuman(
  options: Omit<CheckRunSummaryHumanOptions, 'color'>,
): string {
  return formatCheckRunSummaryHumanWithColor({ color: true, ...options });
}

function createIssue(options: {
  code: LiminaWritableCheckIssueCode;
  filePath?: string;
  fixSteps?: string[];
  packageName?: string;
  task: 'graph:check' | 'proof:check' | 'source:check';
  title: string;
}) {
  return createLiminaCheckIssue({
    code: options.code,
    filePath: options.filePath,
    fixSteps: options.fixSteps,
    packageName: options.packageName,
    reason: `${options.title} failed.`,
    rootDir: '/repo',
    task: options.task,
    title: options.title,
  });
}

describe('check run summary reporting', () => {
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
      code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
      task: 'source:check',
      title: 'Actual source failure',
    });
    for (const issues of [warnings, [failure, ...warnings]]) {
      const output = stripAnsi(
        formatCheckRunSummaryHuman({
          issues,
          rootDir: '/repo',
          run: {
            command: 'limina check',
            configPath: '/repo/limina.config.mjs',
            createdAt: '2026-07-17T00:00:00.000Z',
            completedAt: '2026-07-17T00:00:01.000Z',
            result: issues.includes(failure) ? 'failed' : 'passed',
            tasks: [],
          },
        }),
      );
      const [beforeWarnings, warningSection] = output.split('Warnings:', 2);
      expect(warningSection).toBeDefined();
      expect(beforeWarnings).not.toContain(
        'Ambiguous framework checker inference',
      );
      if (issues.includes(failure))
        expect(beforeWarnings).toContain('Actual source failure');
      for (let index = 0; index < 7; index += 1)
        expect(warningSection).toContain(`packages/app-${index}/tsconfig.json`);
      expect(
        warningSection?.match(
          /Inferred framework checkers: astro, svelte-check/gu,
        ),
      ).toHaveLength(7);
      expect(warningSection).toContain(
        'Selected semantic authority: TypeScript',
      );
      expect(warningSection).toContain(
        'Local owner before Build Checker Coloring: Pending',
      );
      expect(warningSection).toContain('existing Auto fallback');
    }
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
    expect(overview.tasks[0]).toEqual({
      count: 2,
      name: 'source:check',
    });
    expect(overview.rules[0]).toEqual({
      count: 2,
      name: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
    });
  });

  it('selects at most five top blockers by severity, count, and impact', () => {
    const issues = [
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
        filePath: '/repo/packages/app/src/a.ts',
        packageName: '@example/app',
        task: 'source:check',
        title: 'Rule A',
      }),
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
        filePath: '/repo/packages/app/src/b.ts',
        packageName: '@example/app',
        task: 'source:check',
        title: 'Rule A',
      }),
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
        filePath: '/repo/packages/lib/src/a.ts',
        packageName: '@example/lib',
        task: 'source:check',
        title: 'Rule A',
      }),
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
        filePath: '/repo/packages/lib/src/a-variant.ts',
        packageName: '@example/lib',
        task: 'source:check',
        title: 'Rule A variant',
      }),
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
        filePath: '/repo/packages/app/src/c.ts',
        packageName: '@example/app',
        task: 'graph:check',
        title: 'Rule B',
      }),
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.proofAllowlistInvalid,
        filePath: '/repo/packages/lib/src/c.ts',
        packageName: '@example/lib',
        task: 'proof:check',
        title: 'Rule C',
      }),
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.proofCheckerCoverageInvalid,
        filePath: '/repo/packages/lib/src/d.ts',
        packageName: '@example/lib',
        task: 'proof:check',
        title: 'Rule D',
      }),
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
        filePath: '/repo/packages/lib/src/e.ts',
        packageName: '@example/lib',
        task: 'proof:check',
        title: 'Rule E',
      }),
      createIssue({
        code: LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile,
        filePath: '/repo/packages/lib/src/f.ts',
        packageName: '@example/lib',
        task: 'proof:check',
        title: 'Rule F',
      }),
    ];
    const blockers = selectTopBlockers(issues);

    expect(blockers).toHaveLength(5);
    expect(blockers[0]).toMatchObject({
      affectedPackages: 2,
      code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
      count: 4,
      packages: [
        {
          count: 2,
          name: '@example/app',
        },
        {
          count: 2,
          name: '@example/lib',
        },
      ],
      task: 'source:check',
    });
    expect(
      blockers.filter(
        (blocker) =>
          blocker.code === LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
      ),
    ).toHaveLength(1);
    expect(
      blockers.map((blocker: CheckTopBlocker) => blocker.code),
    ).not.toContain(LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile);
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
    const snapshot: CheckIssueSnapshot = {
      command: 'limina check',
      createdAt: '2026-06-20T00:00:00.000Z',
      issues: [issue],
      run: {
        command: 'limina check',
        completedAt: '2026-06-20T00:00:03.000Z',
        configPath: '/repo/limina.config.mjs',
        createdAt: '2026-06-20T00:00:00.000Z',
        durationMs: 3000,
        pipeline: 'default',
        result: 'failed',
        startedAt: '2026-06-20T00:00:00.000Z',
        tasks: [
          {
            checkItems: [
              {
                checksPassed: 37,
                checksTotal: 37,
                issues: 0,
                itemKind: 'check',
                name: 'project references',
                status: 'passed',
              },
            ],
            checksPassed: 37,
            checksTotal: 37,
            completedAt: '2026-06-20T00:00:01.000Z',
            durationMs: 1000,
            generation: 0,
            id: 'graph',
            issueTask: 'graph:check',
            kind: 'task',
            label: 'graph:check',
            startedAt: '2026-06-20T00:00:00.000Z',
            state: 'passed',
          },
          {
            checkItems: [
              {
                checksPassed: 0,
                checksTotal: 37,
                issues: 1,
                itemKind: 'check',
                name: 'source import authority',
                status: 'failed',
              },
            ],
            checksPassed: 0,
            checksTotal: 37,
            completedAt: '2026-06-20T00:00:02.000Z',
            durationMs: 1000,
            generation: 0,
            id: 'source',
            issueTask: 'source:check',
            kind: 'task',
            label: 'source:check',
            reason: 'source:check failed',
            startedAt: '2026-06-20T00:00:01.000Z',
            state: 'failed',
          },
          {
            checksPassed: 37,
            checksTotal: 37,
            completedAt: '2026-06-20T00:00:03.000Z',
            durationMs: 1000,
            generation: 0,
            id: 'proof',
            issueTask: 'proof:check',
            kind: 'task',
            label: 'proof:check',
            startedAt: '2026-06-20T00:00:02.000Z',
            state: 'passed',
          },
        ],
      },
      status: 'completed',
      version: CHECK_ISSUE_SNAPSHOT_VERSION,
    };
    const output = formatCheckRunSummaryHuman({
      issues: snapshot.issues,
      rootDir: '/repo',
      run: snapshot.run!,
    });
    const plainOutput = stripAnsi(output);

    expect(plainOutput).toContain('Limina check summary');
    expect(plainOutput).not.toContain('Result: FAILED');
    expect(plainOutput).toContain('Command: limina check');
    expect(output).toContain('\u{1B}[36mCommand:\u{1B}[0m limina check');
    expect(plainOutput).toContain('Config: limina.config.mjs');
    expect(plainOutput).toContain('Duration: 3.0s (wall)');
    expect(plainOutput).toContain('Executed tasks: 3 / 3');
    expect(plainOutput).toContain('Passed tasks: 2 / 3');
    expect(plainOutput).toContain('Open issues: 1');
    expect(plainOutput).not.toContain('Adaptation:');
    expect(plainOutput).not.toContain('Not reached after: source:check');
    expect(plainOutput).not.toContain('Blocked at: source:check');
    expect(plainOutput).toContain('Snapshot: .limina/check/last-run.json');
    expect(plainOutput).toContain('Checks:');
    expect(output).toContain('\u{1B}[36mChecks:\u{1B}[0m');
    expect(plainOutput).toContain('✓ graph:check');
    expect(output).toContain(
      `${ANSI_ESCAPE}[32m✓ graph:check${ANSI_ESCAPE}[0m`,
    );
    expect(plainOutput).toContain('✓ project references');
    expect(output).toContain(
      `${ANSI_ESCAPE}[32m✓ project references${ANSI_ESCAPE}[0m`,
    );
    expect(plainOutput).toContain('✕ source:check');
    expect(output).toContain(
      `${ANSI_ESCAPE}[31m✕ source:check${ANSI_ESCAPE}[0m`,
    );
    expect(plainOutput).toContain('✕ source import authority');
    expect(output).toContain(
      `${ANSI_ESCAPE}[31m✕ source import authority${ANSI_ESCAPE}[0m`,
    );
    expect(plainOutput).toContain('37 checks');
    expect(plainOutput).toContain('1 issue');
    expect(plainOutput).not.toContain('issues 0');
    expect(plainOutput).not.toContain('skipped');
    expect(plainOutput).toContain('proof:check');
    expect(plainOutput).toContain('Issue overview:');
    expect(output).toContain('\u{1B}[35mIssue overview:\u{1B}[0m');
    expect(plainOutput).toContain('Total: 1 error');
    expect(plainOutput).toContain('Primary blockers:');
    expect(plainOutput).toContain('Packages: @example/app (1)');
    expect(plainOutput).not.toContain('Fix:');
    expect(plainOutput).not.toContain(
      'Declare "@components/shared" in docs/package.json dependencies.',
    );
    expect(plainOutput).toContain('Next commands:');
    expect(plainOutput).toContain(
      'limina check --issues --task source:check --verbose',
    );
    expect(plainOutput).toContain('limina check --issues --format json');
    expect(plainOutput).toContain(
      'By rule: limina check --issues --rule LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
    );
    expect(plainOutput).toContain('--verbose');
  });

  it('uses the stable issue task in next commands for custom commands', () => {
    const label = 'node -e "process.exit(7)" --label "two words"';
    const issue = createLiminaCheckIssue({
      code: 'LIMINA_COMMAND_FAILED',
      reason: 'custom command failed',
      rootDir: '/repo',
      task: 'command',
      title: 'Pipeline command failed',
    });
    const output = stripAnsi(
      formatCheckRunSummaryHuman({
        issues: [issue],
        rootDir: '/repo',
        run: {
          blockedBy: { id: 'custom-command', label },
          command: 'limina check custom',
          completedAt: '2026-07-17T00:00:01.000Z',
          configPath: '/repo/limina.config.mjs',
          createdAt: '2026-07-17T00:00:00.000Z',
          result: 'failed',
          tasks: [
            {
              completedAt: '2026-07-17T00:00:01.000Z',
              generation: 0,
              id: 'custom-command',
              issueTask: 'command',
              kind: 'command',
              label,
              state: 'failed',
            },
          ],
        },
      }),
    );

    expect(output).toContain(`Blocked at: ${label}`);
    expect(output).toContain(label);
    expect(output).toContain('limina check --issues --task command --verbose');
    expect(output).not.toContain(`--task ${label}`);
  });

  it('sums child check counts for task rows and abbreviates large values', () => {
    const issue = createIssue({
      code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
      filePath: '/repo/packages/app/src/index.ts',
      packageName: '@example/app',
      task: 'source:check',
      title: 'Unauthorized bare package import',
    });
    const snapshot: CheckIssueSnapshot = {
      command: 'limina check',
      createdAt: '2026-06-20T00:00:00.000Z',
      issues: [issue],
      run: {
        command: 'limina check',
        completedAt: '2026-06-20T00:00:03.000Z',
        configPath: '/repo/limina.config.mjs',
        createdAt: '2026-06-20T00:00:00.000Z',
        durationMs: 3000,
        pipeline: 'default',
        result: 'failed',
        startedAt: '2026-06-20T00:00:00.000Z',
        tasks: [
          {
            checkItems: [
              {
                checksPassed: 1200,
                checksTotal: 1200,
                issues: 0,
                itemKind: 'check',
                name: 'source graph routes',
                status: 'passed',
              },
              {
                checksPassed: 150,
                checksTotal: 300,
                issues: 1500,
                itemKind: 'check',
                name: 'source import authority',
                status: 'failed',
              },
            ],
            checksPassed: 0,
            checksTotal: 23,
            completedAt: '2026-06-20T00:00:03.000Z',
            durationMs: 3000,
            generation: 0,
            id: 'source',
            issueTask: 'source:check',
            kind: 'task',
            label: 'source:check',
            reason: 'source:check failed',
            startedAt: '2026-06-20T00:00:00.000Z',
            state: 'failed',
          },
        ],
      },
      status: 'completed',
      version: CHECK_ISSUE_SNAPSHOT_VERSION,
    };
    const output = formatCheckRunSummaryHuman({
      issues: snapshot.issues,
      rootDir: '/repo',
      run: snapshot.run!,
    });
    const plainOutput = stripAnsi(output);

    expect(plainOutput).toMatch(/✕ source:check\s+1\.5K checks\s+1 issue/u);
    expect(plainOutput).toMatch(/✓ source graph routes\s+1\.2K checks/u);
    expect(output).toContain(
      `${ANSI_ESCAPE}[32m✓ source graph routes${ANSI_ESCAPE}[0m`,
    );
    expect(plainOutput).toMatch(
      /✕ source import authority\s+300 checks\s+1\.5K issues/u,
    );
    expect(output).toContain(
      `${ANSI_ESCAPE}[31m✕ source import authority${ANSI_ESCAPE}[0m`,
    );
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
    const snapshot: CheckIssueSnapshot = {
      command: 'limina check',
      createdAt: '2026-06-20T00:00:00.000Z',
      issues,
      run: {
        command: 'limina check',
        completedAt: '2026-06-20T00:00:03.000Z',
        configPath: '/repo/limina.config.mjs',
        createdAt: '2026-06-20T00:00:00.000Z',
        durationMs: 3000,
        pipeline: 'default',
        result: 'failed',
        startedAt: '2026-06-20T00:00:00.000Z',
        tasks: [
          {
            checkItems: [
              {
                checksPassed: 2,
                checksTotal: 10,
                durationMs: 594,
                issues: 8,
                itemKind: 'check',
                name: 'source graph routes',
                status: 'failed',
              },
              {
                checksPassed: 465,
                checksTotal: 465,
                durationMs: 16,
                issues: 0,
                itemKind: 'check',
                name: 'project references',
                status: 'passed',
              },
            ],
            checksPassed: 467,
            checksTotal: 512,
            completedAt: '2026-06-20T00:00:01.000Z',
            durationMs: 8100,
            generation: 0,
            id: 'graph',
            issueTask: 'graph:check',
            kind: 'task',
            label: 'graph:check',
            startedAt: '2026-06-20T00:00:00.000Z',
            state: 'failed',
          },
          {
            checkItems: [
              {
                checksPassed: 2500,
                checksTotal: 4700,
                durationMs: 2400,
                issues: 32,
                itemKind: 'check',
                name: 'source import authority',
                status: 'failed',
              },
            ],
            checksPassed: 2500,
            checksTotal: 6200,
            completedAt: '2026-06-20T00:00:03.000Z',
            durationMs: 3700,
            generation: 0,
            id: 'source',
            issueTask: 'source:check',
            kind: 'task',
            label: 'source:check',
            startedAt: '2026-06-20T00:00:01.000Z',
            state: 'failed',
          },
        ],
      },
      status: 'completed',
      version: CHECK_ISSUE_SNAPSHOT_VERSION,
    };
    const output = formatCheckRunSummaryHuman({
      issues,
      rootDir: '/repo',
      run: snapshot.run!,
    });
    const checkLines = stripAnsi(output)
      .split('\n')
      .filter((line) => /[✓✕] /u.test(line) && /\bchecks\b/u.test(line));
    const durationPattern = /\b(?:\d+ms|\d+\.\d+s)\b/u;

    expect(checkLines).toHaveLength(5);
    expect(
      new Set(
        checkLines.map((line) => {
          const match = /\b\d+(?:\.\d+)?[KMGTPE]? checks\b/u.exec(line);
          return match === null ? undefined : match.index + match[0].length;
        }),
      ).size,
    ).toBe(1);
    expect(
      new Set(
        checkLines.map((line) => {
          const match = durationPattern.exec(line);
          return match === null ? undefined : match.index + match[0].length;
        }),
      ).size,
    ).toBe(1);
  });

  it('formats a passed run summary without issue sections', () => {
    const snapshot: CheckIssueSnapshot = {
      command: 'limina check',
      createdAt: '2026-06-20T00:00:00.000Z',
      issues: [],
      run: {
        command: 'limina check',
        completedAt: '2026-06-20T00:00:12.100Z',
        configPath: '/repo/limina.config.mjs',
        createdAt: '2026-06-20T00:00:00.000Z',
        durationMs: 12_100,
        pipeline: 'default',
        result: 'passed',
        startedAt: '2026-06-20T00:00:00.000Z',
        tasks: [
          {
            checksPassed: 37,
            checksTotal: 37,
            completedAt: '2026-06-20T00:00:01.100Z',
            durationMs: 1100,
            generation: 0,
            id: 'graph',
            issueTask: 'graph:check',
            kind: 'task',
            label: 'graph:check',
            startedAt: '2026-06-20T00:00:00.000Z',
            state: 'passed',
          },
          {
            checksPassed: 37,
            checksTotal: 37,
            completedAt: '2026-06-20T00:00:04.900Z',
            durationMs: 3800,
            generation: 0,
            id: 'source',
            issueTask: 'source:check',
            kind: 'task',
            label: 'source:check',
            startedAt: '2026-06-20T00:00:01.100Z',
            state: 'passed',
          },
        ],
      },
      status: 'completed',
      version: CHECK_ISSUE_SNAPSHOT_VERSION,
    };
    const output = formatCheckRunSummaryHuman({
      issues: snapshot.issues,
      rootDir: '/repo',
      run: snapshot.run!,
    });
    const plainOutput = stripAnsi(output);

    expect(plainOutput).toContain('Limina check summary');
    expect(plainOutput).not.toContain('Result: PASSED');
    expect(plainOutput).toContain('Duration: 12.1s (wall)');
    expect(output).toContain('\u{1B}[36mDuration:\u{1B}[0m 12.1s (wall)');
    expect(plainOutput).toContain('Executed tasks: 2 / 2');
    expect(plainOutput).toContain('Passed tasks: 2 / 2');
    expect(plainOutput).toContain('Open issues: 0');
    expect(plainOutput).not.toContain('Adaptation:');
    expect(plainOutput).toContain('Checks:');
    expect(plainOutput).toContain('37 checks');
    expect(plainOutput).not.toContain('issues 0');
    expect(plainOutput).toContain('✓ graph:check');
    expect(plainOutput).toContain('✓ source:check');
    expect(plainOutput).not.toContain('Snapshot:');
    expect(plainOutput).not.toContain('Issue overview:');
  });

  it.each(['passed', 'failed', 'blocked'] as const)(
    'expands %s run metadata without rendering raw issue details',
    (result) => {
      const issue = createLiminaCheckIssue({
        code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
        detailLines: ['RAW_ISSUE_DETAIL_MUST_STAY_HIDDEN'],
        filePath: '/repo/packages/app/src/index.ts',
        packageName: '@example/app',
        reason: 'Root A failed.',
        rootDir: '/repo',
        task: 'source:check',
        title: 'Root A',
      });
      const run: CheckIssueSnapshot['run'] = {
        ...(result === 'blocked' && {
          blockedBy: { id: 'source', label: 'source:check' },
        }),
        command: 'limina check',
        completedAt: '2026-07-17T00:00:01.000Z',
        configPath: '/repo/limina.config.mjs',
        createdAt: '2026-07-17T00:00:00.000Z',
        result,
        tasks: [
          {
            completedAt: '2026-07-17T00:00:01.000Z',
            durationMs: 1000,
            generation: 0,
            id: 'source',
            issueTask: 'source:check',
            kind: 'task',
            label: 'source:check',
            state: result === 'passed' ? 'passed' : 'failed',
          },
        ],
      };
      const issues = result === 'passed' ? [] : [issue];
      const regular = stripAnsi(
        formatCheckRunSummaryHuman({ issues, rootDir: '/repo', run: run! }),
      );
      const verbose = stripAnsi(
        formatCheckRunSummaryHuman({
          issues,
          rootDir: '/repo',
          run: run!,
          verbose: true,
        }),
      );

      expect(verbose).not.toBe(regular);
      expect(verbose).toContain('Snapshot: .limina/check/last-run.json');
      expect(verbose).not.toContain('RAW_ISSUE_DETAIL_MUST_STAY_HIDDEN');
      if (result === 'passed') {
        expect(regular).not.toContain('Snapshot:');
      } else {
        expect(regular).toContain('Snapshot: .limina/check/last-run.json');
      }
    },
  );

  it('uncaps verbose task, rule, package, and blocker summaries', () => {
    const issueCodes = [
      LIMINA_CHECK_ISSUE_CODES.sourcePackageImportInvalid,
      LIMINA_CHECK_ISSUE_CODES.sourceCrossGovernanceBoundary,
      LIMINA_CHECK_ISSUE_CODES.sourceImportAuthorityInvalid,
      LIMINA_CHECK_ISSUE_CODES.sourceKnipConfigInvalid,
      LIMINA_CHECK_ISSUE_CODES.sourceOwnerInvalid,
      LIMINA_CHECK_ISSUE_CODES.sourceUnusedWorkspaceDependency,
    ] as const;
    const issues = issueCodes.map((code, index) =>
      createLiminaCheckIssue({
        code,
        detailLines: [`RAW_DETAIL_${index}`],
        filePath: `/repo/packages/p${index}/src/index.ts`,
        packageName: `@example/p${index}`,
        reason: `Rule ${index} failed.`,
        rootDir: '/repo',
        task: 'source:check',
        title: `Rule ${index}`,
      }),
    );
    const run: NonNullable<CheckIssueSnapshot['run']> = {
      command: 'limina check',
      completedAt: '2026-07-17T00:00:01.000Z',
      createdAt: '2026-07-17T00:00:00.000Z',
      result: 'failed',
      tasks: Array.from({ length: 13 }, (_, index) => ({
        checkItems: [
          {
            durationMs: index + 1,
            itemKind: 'check' as const,
            name: `check item ${index}`,
            status: 'passed' as const,
          },
        ],
        durationMs: index + 1,
        generation: 0,
        id: `task-${index}`,
        issueTask: 'source:check' as const,
        kind: 'task' as const,
        label: `task ${String(index).padStart(2, '0')}`,
        state: index === 0 ? ('failed' as const) : ('passed' as const),
      })),
    };
    const regular = stripAnsi(
      formatCheckRunSummaryHuman({ issues, rootDir: '/repo', run }),
    );
    const verbose = stripAnsi(
      formatCheckRunSummaryHuman({
        issues,
        rootDir: '/repo',
        run,
        verbose: true,
      }),
    );

    expect(regular).toContain('... 1 more tasks');
    expect(regular).not.toContain(issueCodes[5]);
    expect(verbose).not.toContain('... 1 more tasks');
    expect(verbose).toContain('task 12');
    expect(verbose).toContain('check item 12');
    expect(verbose).toContain(issueCodes[5]);
    expect(verbose).toContain('@example/p5');
    expect(verbose).toContain('Affected files: 1');
    expect(verbose).toContain('Representative: packages/p5/src/index.ts');
    expect(verbose).not.toContain('RAW_DETAIL_5');
  });

  it('reconciles preparation, phases, finalize timing, domain units, and filters redundant items in compact vs verbose views', () => {
    const run: NonNullable<CheckIssueSnapshot['run']> = {
      cachePublishDurationMs: 2400,
      command: 'limina check',
      completedAt: '2026-07-17T00:00:43.700Z',
      configPath: '/repo/limina.config.mts',
      createdAt: '2026-07-17T00:00:00.000Z',
      durationMs: 43_700,
      pipeline: 'default',
      result: 'passed',
      startedAt: '2026-07-17T00:00:00.000Z',
      tasks: [
        {
          checkItems: [
            {
              durationMs: 600,
              itemKind: 'phase',
              name: 'discover checker ownership',
              status: 'passed',
            },
            {
              durationMs: 9600,
              itemKind: 'phase',
              name: 'analyze workspace dependencies',
              status: 'passed',
            },
          ],
          completedAt: '2026-07-17T00:00:10.200Z',
          durationMs: 10_200,
          generation: 0,
          id: 'prep:core',
          issueTask: 'core:analyze',
          kind: 'preparation',
          label: 'core:analyze',
          startedAt: '2026-07-17T00:00:00.000Z',
          state: 'passed',
        },
        {
          checkItems: [
            {
              durationMs: 3800,
              itemKind: 'phase',
              name: 'prepare graph check inputs',
              status: 'passed',
            },
            {
              checksPassed: 17,
              checksTotal: 17,
              durationMs: 0.02,
              issues: 0,
              itemKind: 'check',
              name: 'source graph routes',
              status: 'passed',
              unit: 'projects',
            },
            {
              checksPassed: 690,
              checksTotal: 690,
              durationMs: 123,
              issues: 0,
              itemKind: 'check',
              name: 'project references',
              status: 'passed',
              unit: 'checks',
            },
            {
              checksPassed: 8,
              checksTotal: 8,
              durationMs: 4,
              issues: 0,
              itemKind: 'check',
              name: 'reference completeness',
              status: 'passed',
              unit: 'references',
            },
          ],
          checksPassed: 715,
          checksTotal: 715,
          completedAt: '2026-07-17T00:00:14.100Z',
          durationMs: 3900,
          generation: 0,
          id: 'task:graph',
          issueTask: 'graph:check',
          kind: 'task',
          label: 'graph:check',
          startedAt: '2026-07-17T00:00:10.200Z',
          state: 'passed',
        },
        {
          checkItems: [
            {
              durationMs: 60,
              itemKind: 'phase',
              name: 'prepare source check inputs',
              status: 'passed',
            },
            {
              checksPassed: 17,
              checksTotal: 17,
              durationMs: 0.01,
              issues: 0,
              itemKind: 'check',
              name: 'source graph routes',
              status: 'passed',
              unit: 'projects',
            },
            {
              checksPassed: 13_424,
              checksTotal: 13_424,
              durationMs: 711,
              issues: 0,
              itemKind: 'check',
              name: 'source import authority',
              status: 'passed',
              unit: 'imports',
            },
          ],
          checksPassed: 13_441,
          checksTotal: 13_441,
          completedAt: '2026-07-17T00:00:20.800Z',
          durationMs: 6700,
          generation: 0,
          id: 'task:source',
          issueTask: 'source:check',
          kind: 'task',
          label: 'source:check',
          startedAt: '2026-07-17T00:00:14.100Z',
          state: 'passed',
        },
        {
          checkItems: [
            {
              durationMs: 2900,
              itemKind: 'phase',
              name: 'prepare proof inputs',
              status: 'passed',
            },
            {
              checksPassed: 0,
              checksTotal: 0,
              durationMs: 0.05,
              issues: 0,
              itemKind: 'check',
              name: 'proof allowlist',
              status: 'passed',
              unit: 'rules',
            },
            {
              checksPassed: 2087,
              checksTotal: 2087,
              durationMs: 75,
              issues: 0,
              itemKind: 'check',
              name: 'source coverage',
              status: 'passed',
              unit: 'files',
            },
          ],
          checksPassed: 2087,
          checksTotal: 2087,
          completedAt: '2026-07-17T00:00:24.100Z',
          durationMs: 3300,
          generation: 0,
          id: 'task:proof',
          issueTask: 'proof:check',
          kind: 'task',
          label: 'proof:check',
          startedAt: '2026-07-17T00:00:20.800Z',
          state: 'passed',
        },
        {
          checkItems: [
            {
              checksPassed: 0,
              checksTotal: 0,
              id: 'checker-target:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              issues: 0,
              itemKind: 'checker-target',
              name: 'reused tsc checker entry',
              status: 'reused',
              unit: 'entries',
            },
            {
              checksPassed: 0,
              checksTotal: 0,
              id: 'checker-target:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              issues: 0,
              itemKind: 'checker-target',
              name: 'reused tsgo checker entry',
              status: 'reused',
              unit: 'entries',
            },
            {
              checksPassed: 1,
              checksTotal: 1,
              commandDurationMs: 1400,
              durationMs: 2300,
              id: 'checker-target:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
              issues: 0,
              itemKind: 'checker-target',
              name: 'astro: examples/astro/tsconfig.json',
              status: 'passed',
              unit: 'targets',
            },
            {
              durationMs: 1200,
              itemKind: 'phase',
              name: 'validate reused Svelte producer receipt',
              status: 'passed',
            },
          ],
          checksPassed: 1,
          checksTotal: 1,
          completedAt: '2026-07-17T00:00:30.300Z',
          durationMs: 6200,
          generation: 0,
          id: 'task:typecheck',
          issueTask: 'checker:typecheck',
          kind: 'task',
          label: 'checker:typecheck',
          startedAt: '2026-07-17T00:00:24.100Z',
          state: 'passed',
        },
      ],
    };

    const compact = stripAnsi(
      formatCheckRunSummaryHuman({ issues: [], rootDir: '/repo', run }),
    );
    const verbose = stripAnsi(
      formatCheckRunSummaryHuman({
        issues: [],
        rootDir: '/repo',
        run,
        verbose: true,
      }),
    );

    expect(compact).toContain('Preparation:');
    expect(compact).toContain('✓ core:analyze');
    expect(compact).not.toContain('discover checker ownership');
    expect(compact).toContain('Checks:');
    expect(compact).toContain('Finalize:');
    expect(compact).toContain('✓ publish analysis cache');
    expect(compact).toContain('· prepare graph check inputs');
    expect(compact).toContain('<1ms');
    expect(compact).not.toContain('0ms');
    expect(compact).toContain('17 projects');
    expect(compact).toContain('690 checks');
    expect(compact).toContain('8 references');
    expect(compact).toContain('13.4K imports');
    expect(compact).toContain('2.1K files');
    expect(compact).not.toContain('715 ');
    expect(compact).not.toContain('13.4K checks');
    expect(compact).toMatch(/✓ checker:typecheck\s+1 target\s+6\.2s/u);
    expect(compact).not.toContain('reused tsc checker entry');
    expect(compact).not.toContain('reused tsgo checker entry');
    expect(compact).not.toContain('◇');
    expect(compact.match(/source graph routes/gu)).toHaveLength(1);
    expect(compact).not.toContain('proof allowlist');
    expect(verbose).toContain('discover checker ownership');
    expect(verbose).toContain('proof allowlist');
    expect(verbose.match(/source graph routes/gu)).toHaveLength(2);
    expect(verbose).toContain('· reused 2 producer entries');
    expect(verbose).toContain('2.3s (cmd 1.4s)');
  });

  it('reports disabled tasks without inflating executed counts, renders blocked targets with ⊘, and isolates command issues', () => {
    const commandFailure = createLiminaCheckIssue({
      code: 'LIMINA_COMMAND_FAILED',
      reason: 'eslint failed',
      rootDir: '/repo',
      task: 'command',
      title: 'Pipeline command failed',
    });
    const run: NonNullable<CheckIssueSnapshot['run']> = {
      command: 'limina check',
      completedAt: '2026-07-17T00:00:03.000Z',
      configPath: '/repo/limina.config.mts',
      createdAt: '2026-07-17T00:00:00.000Z',
      durationMs: 3000,
      result: 'failed',
      startedAt: '2026-07-17T00:00:00.000Z',
      tasks: [
        {
          checkItems: [
            {
              checksPassed: 1,
              checksTotal: 1,
              durationMs: 100,
              issues: 0,
              itemKind: 'check',
              name: 'command execution',
              status: 'passed',
              unit: 'commands',
            },
          ],
          checksPassed: 1,
          checksTotal: 1,
          completedAt: '2026-07-17T00:00:01.000Z',
          durationMs: 100,
          generation: 0,
          id: 'cmd:prettier',
          issueTask: 'command',
          kind: 'command',
          label: 'prettier --check .',
          startedAt: '2026-07-17T00:00:00.000Z',
          state: 'passed',
        },
        {
          checkItems: [
            {
              checksPassed: 0,
              checksTotal: 1,
              durationMs: 200,
              issues: 1,
              itemKind: 'check',
              name: 'command execution',
              status: 'failed',
              unit: 'commands',
            },
          ],
          checksPassed: 0,
          checksTotal: 1,
          completedAt: '2026-07-17T00:00:02.000Z',
          durationMs: 200,
          generation: 0,
          id: 'cmd:eslint',
          issueTask: 'command',
          kind: 'command',
          label: 'eslint .',
          reason: 'eslint . failed',
          startedAt: '2026-07-17T00:00:01.000Z',
          state: 'failed',
        },
        {
          checkItems: [
            {
              checksPassed: 0,
              checksTotal: 0,
              id: 'checker-target:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
              issues: 0,
              itemKind: 'checker-target',
              name: 'svelte-check: examples/svelte/tsconfig.json',
              status: 'blocked',
              unit: 'targets',
            },
          ],
          checksPassed: 0,
          checksTotal: 0,
          completedAt: '2026-07-17T00:00:02.500Z',
          durationMs: 500,
          generation: 0,
          id: 'task:build',
          issueTask: 'checker:build',
          kind: 'task',
          label: 'checker:build',
          reason: 'checker:build failed',
          startedAt: '2026-07-17T00:00:02.000Z',
          state: 'failed',
        },
        {
          completedAt: '2026-07-17T00:00:02.600Z',
          durationMs: 0.4,
          generation: 0,
          id: 'task:typecheck',
          issueTask: 'checker:typecheck',
          kind: 'task',
          label: 'checker:typecheck',
          startedAt: '2026-07-17T00:00:02.600Z',
          state: 'disabled',
        },
      ],
    };

    const colored = formatCheckRunSummaryHuman({
      issues: [commandFailure],
      rootDir: '/repo',
      run,
    });
    const plain = stripAnsi(colored);

    expect(plain).toContain('Executed tasks: 3 / 4 (1 disabled)');
    expect(plain).toContain('Passed tasks: 1 / 3');
    expect(plain).toMatch(
      /◇ checker:typecheck \(no framework targets\)\s+disabled\s+<1ms/u,
    );
    expect(plain).toMatch(/✓ prettier --check \.\s+1 command\s+100ms/u);
    expect(plain).not.toMatch(/✓ prettier --check \..*issue/u);
    expect(plain).toMatch(/✕ eslint \.\s+1 command\s+1 issue\s+200ms/u);
    expect(plain).toContain('⊘ svelte-check: examples/svelte/tsconfig.json');
    expect(colored).toContain(
      `${ANSI_ESCAPE}[33m⊘ svelte-check: examples/svelte/tsconfig.json${ANSI_ESCAPE}[0m`,
    );
  });
});

import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import {
  type CheckIssueHumanReportOptions,
  formatCheckIssueHumanReport as formatCheckIssueHumanReportWithColor,
} from '../check-reporting/human';
import { formatIssueBlock } from '../check-reporting/human/block';
import {
  formatCheckDetailBlock,
  formatCheckIssueSummaryReport as formatCheckIssueSummaryReportWithColor,
  formatCheckSummaryBlock as formatCheckSummaryBlockWithColor,
} from '../reporting';
import { ANSI_PATTERN, stripAnsi } from './helpers/terminal';

function countOccurrences(value: string, search: string): number {
  return value.split(search).length - 1;
}

function formatCheckIssueHumanReport(
  options: Omit<CheckIssueHumanReportOptions, 'color'>,
): string {
  return formatCheckIssueHumanReportWithColor({ color: false, ...options });
}

function formatCheckIssueSummaryReport(
  options: Omit<
    Parameters<typeof formatCheckIssueSummaryReportWithColor>[0],
    'color'
  >,
): string {
  return formatCheckIssueSummaryReportWithColor({ color: false, ...options });
}

function formatCheckSummaryBlock(
  options: Omit<
    Parameters<typeof formatCheckSummaryBlockWithColor>[0],
    'color'
  >,
): string[] {
  return formatCheckSummaryBlockWithColor({ color: false, ...options });
}

describe('check reporting', () => {
  it('formats left-aligned titled summary boxes for check tasks', () => {
    const lines = formatCheckSummaryBlock({
      lines: [
        'Found 2 graph check issues.',
        'Found 1 failed checker build target.',
        'By rule: limina check --issues --rule LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED --verbose',
      ],
      title: 'Graph check summary',
    });
    const plainLines = lines.map(stripAnsi);

    expect(plainLines.every((line) => line.length === 88)).toBe(true);
    expect(plainLines[0]).toContain('Graph check summary');
    expect(plainLines[1]).toMatch(/^│ Found 2 graph check issues\.\s+│$/u);
    expect(plainLines[2]).toMatch(
      /^│ Found 1 failed checker build target\.\s+│$/u,
    );
    expect(plainLines[3]).toMatch(
      /^│ By rule: limina check --issues --rule LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED\s+│$/u,
    );
    expect(plainLines[4]).toMatch(/^│ {10}--verbose\s+│$/u);
    expect(plainLines.slice(1, 3).map((line) => line.indexOf('Found'))).toEqual(
      [2, 2],
    );
  });

  it('accepts semantic colors for summary box labels', () => {
    const report = formatCheckSummaryBlockWithColor({
      borderColor: 'green',
      color: true,
      lines: [
        'Config: limina.config.mjs',
        'Verbose: limina check --issues --verbose',
        'Fix steps: rebuild the package output',
        'By rule: limina check --issues --rule LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        'Reason: source imports must be authorized.',
      ],
      title: 'Limina check summary',
    }).join('\n');
    const plainReport = stripAnsi(report);

    expect(plainReport).toContain('Limina check summary');
    expect(plainReport).toContain('Config: limina.config.mjs');
    expect(report).toContain('\u{1B}[36mConfig:\u{1B}[0m limina.config.mjs');
    expect(report).toContain(
      '\u{1B}[35mVerbose:\u{1B}[0m limina check --issues --verbose',
    );
    expect(report).toContain(
      '\u{1B}[32mFix steps:\u{1B}[0m rebuild the package output',
    );
    expect(report).toContain('\u{1B}[34mBy rule:\u{1B}[0m limina check');
    expect(report).toContain(
      '\u{1B}[33mReason:\u{1B}[0m source imports must be authorized.',
    );
  });

  it('omits ANSI while preserving summary content when color is disabled', () => {
    const report = formatCheckSummaryBlockWithColor({
      borderColor: 'red',
      color: false,
      lines: ['Reason: source imports must be authorized.'],
      title: 'Limina check summary',
    }).join('\n');

    expect(report).not.toMatch(ANSI_PATTERN);
    expect(report).toContain('Limina check summary');
    expect(report).toContain('Reason: source imports must be authorized.');
  });

  it('formats detail blocks with the same left-aligned box shape', () => {
    const lines = formatCheckDetailBlock([
      'Source files are not covered by typecheck proof:',
      '  - packages/pkg/src/internal.ts',
      '  reason: every file must be covered.',
    ]);

    expect(lines[0]).toMatch(/^┌/u);
    expect(lines[1]).toMatch(
      /^│ Source files are not covered by typecheck proof:\s+│$/u,
    );
    expect(lines[2]).toMatch(/^│ {3}- packages\/pkg\/src\/internal\.ts\s+│$/u);
  });

  it('wraps graph check detail prose inside the standard block width', () => {
    const lines = formatCheckDetailBlock([
      'Unresolved workspace import:',
      '  import: @example/missing',
      '  reason: graph check reports resolver and architecture violations with enough context, but long explanations should wrap instead of widening the terminal report.',
    ]);
    const report = lines.join('\n');

    expect(lines.every((line) => line.length === 88)).toBe(true);
    expect(report).toContain(
      '│   reason: graph check reports resolver and architecture violations with enough',
    );
    expect(report).toContain(
      '│           context, but long explanations should wrap instead of widening the',
    );
  });

  it('prepends a summary box before detailed check reports', () => {
    const report = formatCheckIssueSummaryReport({
      details: 'detail line 1\n\ndetail line 2',
      issueCount: 2,
      pluralIssueLabel: 'proof check issues',
      singularIssueLabel: 'proof check issue',
      title: 'Proof check summary',
    });

    expect(report).toMatch(/^╭ Proof check summary /u);
    expect(report).toContain('│ Found 2 proof check issues.');
    expect(report).toContain('│ detail line 1');
    expect(report).toContain('│ detail line 2');
    expect(report).not.toContain('\n\ndetail line 1\n\n');
  });

  it('groups structured check issues and truncates details by default', () => {
    const report = formatCheckIssueHumanReport({
      command: 'limina graph check',
      issues: Array.from({ length: 46 }, (_, index) => ({
        code: 'LIMINA_GRAPH_REFERENCE_MISSING',
        filePath: `packages/app/src/file-${index.toString().padStart(2, '0')}.ts`,
        fix: 'Run `limina graph prepare`.',
        packageName: '@example/app',
        reason: 'A workspace source import needs a project reference.',
        scope: 'packages/app/src',
        task: 'graph:check',
        title: 'Missing project reference for workspace import',
      })),
      title: 'Graph check summary',
    });
    const plainReport = stripAnsi(report);

    expect(plainReport).toContain('│ Found 46 check issues.');
    expect(plainReport).toContain(
      '│ Top rules: LIMINA_GRAPH_REFERENCE_MISSING (46)',
    );
    expect(plainReport).toContain(
      '│ Show all details: limina graph check --verbose',
    );
    expect(plainReport).toContain(
      '│ Missing project reference for workspace import  46 issues',
    );
    expect(plainReport).toContain('│ files:');
    expect(plainReport).toContain('│   - packages/app/src/file-00.ts');
    expect(plainReport).toContain('│   - packages/app/src/file-04.ts');
    expect(plainReport).not.toContain('│   - packages/app/src/file-05.ts');
    expect(plainReport).toContain('│   ... 41 more');
  });

  it('shows every structured check issue detail in verbose mode', () => {
    const report = formatCheckIssueHumanReport({
      command: 'limina proof check',
      issues: [
        {
          code: 'LIMINA_PROOF_ANCESTOR_ENTRY_MISSING',
          detailLines: [
            'Source Config has no common ancestor entry:',
            '  config: packages/app/tsconfig.lib.json',
            '  reason: an associated entry must contain every direct member.',
          ],
          reason: 'No associated tsconfig.json contains all direct members.',
          task: 'proof:check',
          title: 'Source Config has no common ancestor entry',
        },
      ],
      title: 'Proof check summary',
      verbose: true,
    });
    const plainReport = stripAnsi(report);

    expect(plainReport).toContain('│ Found 1 check issue.');
    expect(plainReport).toContain('│ details:');
    expect(plainReport).toContain(
      'Source Config has no common ancestor entry:',
    );
    expect(plainReport).toContain(
      'reason: an associated entry must contain every direct member.',
    );
    expect(plainReport).not.toContain('Show all details');
  });

  it('keeps graph prepare raw detail lines behind verbose output', () => {
    const issue = {
      code: 'LIMINA_GRAPH_PREPARE_FAILED',
      detector: 'graph-prepare',
      detailLines: [
        'Unsafe cross-engine declaration provider:',
        '  raw verbose-only detail',
      ],
      evidence: [
        { label: 'consumer', value: 'typescript (tsc, engine: tsc)' },
        {
          label: 'example',
          lines: [
            'file: packages/app/src/index.ts:1:1',
            'imported specifier: ../../theme/src/theme',
            'resolved file: packages/theme/src/theme.ts',
          ],
        },
      ],
      filePath: 'packages/app/src/index.ts',
      fix: 'Make the target config owned by the consumer checker.',
      reason:
        'Generated project references must not cross checker build-engine boundaries in V1.',
      summary:
        'typescript cannot use provider candidates from different build engines.',
      task: 'graph:prepare' as const,
      title: 'Unsafe cross-engine declaration provider',
      verifyCommands: ['limina graph prepare'],
    };
    const plainDefaultReport = stripAnsi(
      formatCheckIssueHumanReport({
        command: 'limina check',
        issues: [issue],
        title: 'Check issue details',
      }),
    );
    const plainVerboseReport = stripAnsi(
      formatCheckIssueHumanReport({
        command: 'limina check',
        issues: [issue],
        title: 'Check issue details',
        verbose: true,
      }),
    );

    expect(plainDefaultReport).toContain('evidence:');
    expect(plainDefaultReport).toContain(
      'Show all details: limina check --verbose',
    );
    expect(plainDefaultReport).toContain(
      'typescript cannot use provider candidates',
    );
    expect(plainDefaultReport).not.toContain('raw verbose-only detail');
    expect(plainVerboseReport).toContain('raw verbose-only detail');
    expect(plainVerboseReport).toContain('details:');
  });

  it('caps grouped graph prepare examples by default', () => {
    const report = formatCheckIssueHumanReport({
      command: 'limina check',
      issues: Array.from({ length: 6 }, (_, index) => {
        const file = `packages/app/src/file-${index.toString().padStart(2, '0')}.ts`;

        return {
          code: 'LIMINA_GRAPH_PREPARE_FAILED',
          detector: 'graph-prepare',
          detailLines: [
            'Unsafe cross-engine declaration provider:',
            `  file: ${file}:1:1`,
            '  raw verbose-only detail',
          ],
          evidence: [
            {
              label: 'example',
              lines: [
                `file: ${file}:1:1`,
                `imported specifier: ./dep-${index}`,
              ],
            },
          ],
          filePath: file,
          fix: 'Make the target config owned by the consumer checker.',
          reason:
            'Generated project references must not cross checker build-engine boundaries in V1.',
          summary:
            'typescript cannot use provider candidates from different build engines.',
          task: 'graph:prepare' as const,
          title: 'Unsafe cross-engine declaration provider',
          verifyCommands: ['limina graph prepare'],
        };
      }),
      title: 'Check issue details',
    });
    const plainReport = stripAnsi(report);

    expect(plainReport).toContain(
      'Unsafe cross-engine declaration provider  6 issues',
    );
    expect(plainReport).toContain('examples:');
    expect(plainReport).toContain('file: packages/app/src/file-00.ts:1:1');
    expect(plainReport).toContain('file: packages/app/src/file-04.ts:1:1');
    expect(plainReport).not.toContain('file: packages/app/src/file-05.ts:1:1');
    expect(plainReport).toContain(
      '... 1 more. Run with --verbose to show all details.',
    );
  });

  it('deduplicates detail lines that exactly match evidence lines', () => {
    const diagnosticLines = [
      'Tsconfig search cannot determine module owner:',
      '  file: packages/vite/src/types/alias.d.ts',
      '  reason: no tsconfig includes the module.',
    ];
    const report = formatCheckIssueHumanReport({
      command: 'limina check',
      issues: [
        {
          code: 'LIMINA_SOURCE_TSCONFIG_SEARCH_CANNOT_DETERMINE_MODULE_OWNER',
          detailLines: diagnosticLines,
          evidence: [{ label: 'diagnostic', lines: diagnosticLines }],
          reason: 'no tsconfig includes the module.',
          task: 'source:check',
          title: 'Tsconfig search cannot determine module owner',
        },
      ],
      title: 'Check issue details',
      verbose: true,
    });
    const plainReport = stripAnsi(report);

    expect(plainReport).toContain('evidence:');
    expect(
      countOccurrences(
        plainReport,
        'Tsconfig search cannot determine module owner:',
      ),
    ).toBe(1);
  });

  it('colors structured check issue titles and section headings', () => {
    const report = formatCheckIssueHumanReportWithColor({
      color: true,
      command: 'limina source check',
      issues: [
        {
          code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
          detector: 'source',
          evidence: [
            {
              label: 'diagnostic',
              lines: [
                'source owner: packages/css/package.json',
                'reason: source imports must be authorized.',
                'fix: declare the dependency.',
              ],
            },
          ],
          filePath: 'packages/css/src/preprocessors.ts',
          fixSteps: ['Declare the dependency in packages/css/package.json.'],
          packageManifestPath: 'packages/css/package.json',
          packageName: '@tsdown/css',
          reason: 'source imports must be authorized.',
          severity: 'error',
          summary: 'Unauthorized bare package import',
          task: 'source:check',
          title: 'Unauthorized bare package import',
          tool: 'limina',
          verifyCommands: ['limina source check'],
        },
      ],
      title: 'Check issue details',
      verbose: true,
    });

    expect(report).toContain(
      '\u{1B}[31mUnauthorized bare package import\u{1B}[0m  1 issue',
    );
    expect(report).toContain('\u{1B}[36mpackage:\u{1B}[0m @tsdown/css');
    expect(report).toContain('\u{1B}[34mrule:\u{1B}[0m');
    expect(report).toContain('\u{1B}[36msummary:\u{1B}[0m');
    expect(report).toContain('\u{1B}[33mreason:\u{1B}[0m');
    expect(report).toContain('\u{1B}[32mfix steps:\u{1B}[0m');
    expect(report).toContain('\u{1B}[36mverify:\u{1B}[0m');
    expect(report).toContain('\u{1B}[35mevidence:\u{1B}[0m');
    expect(report).toContain('\u{1B}[36msource owner:\u{1B}[0m');
    expect(report).toContain('\u{1B}[32mfix:\u{1B}[0m');
  });

  it('aligns box borders across ANSI, CJK, ZWJ emoji, and overflowing wide Unicode lines', () => {
    const summaryLines = formatCheckSummaryBlockWithColor({
      borderColor: 'green',
      color: true,
      lines: [
        '文件: packages/中文/src/index.ts',
        '图标: 👩\u{200D}💻 🚀 ⠋ ◆',
        `溢出: ${'中文宽字符'.repeat(20)}`,
      ],
      title: '检查摘要 🚀',
    });
    const plainSummary = summaryLines.map(stripAnsi);

    expect(plainSummary[0]).toMatch(/^╭ 检查摘要 🚀 ─+╮$/u);
    expect(plainSummary.at(-1)).toMatch(/^╰─+╯$/u);
    expect(plainSummary.every((line) => stringWidth(line) === 88)).toBe(true);
    expect(plainSummary.length).toBeGreaterThan(5);

    const issueLines = formatIssueBlock(
      [
        '中文标题 👩\u{200D}💻  2 issues',
        'rule: LIMINA_SOURCE_CHECK_FAILED',
        'files:',
        '  - packages/中文/src/file.ts',
      ],
      { color: true, severity: 'error' },
    );
    const plainIssue = issueLines.map(stripAnsi);

    expect(plainIssue[0]).toMatch(/^┌─+┐$/u);
    expect(plainIssue.at(-1)).toMatch(/^└─+┘$/u);
    expect(plainIssue.every((line) => stringWidth(line) === 88)).toBe(true);
  });
});

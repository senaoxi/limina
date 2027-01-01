import {
  createSourceCheckIssue,
  writeCompletedStandaloneSourceCheckSnapshots,
  writeNotRunSourceIssueSnapshot,
} from '../../check-reporting/snapshot';
import { isRunSourceCheck } from '../../commands/source';
import type { SourceCheckIssue } from '../../source-check/report';
import { formatSourceCheckDetails } from '../../source-check/report/human';
import { createSourceIssueReportOptions } from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { SourceFlags } from '../types';

export async function runSourceAction(
  action: string,
  flags: SourceFlags,
): Promise<void> {
  if (action !== 'check')
    throw new Error(`Unknown source action "${action}". Expected check.`);
  let completedSourceIssues: readonly SourceCheckIssue[] | undefined;
  const report = createSourceIssueReportOptions(flags, 'limina source check');
  await runStandaloneCommand({
    domain: 'source',
    task: 'source:check',
    title: 'Source check',
    flags,
    analysisCache: 'read-only',
    async run(config, options) {
      const {
        preflight,
        report: { command },
      } = options;
      await writeNotRunSourceIssueSnapshot({
        artifactNamespace: preflight.artifactNamespace,
        command,
        rootDir: config.rootDir,
      });
      return isRunSourceCheck(config, {
        ...options,
        onSourceSnapshot: (sourceIssues) => {
          completedSourceIssues = sourceIssues;
        },
        report: { ...report, defer: options.report.defer },
      });
    },
    formatDetails({ config }, hasColor) {
      if (!completedSourceIssues?.length) return null;
      const { details, matchedIssues } = formatSourceCheckDetails({
        color: hasColor,
        config,
        issues: completedSourceIssues,
        report,
      });
      return {
        details,
        matchedIssues: matchedIssues?.map((issue) =>
          createSourceCheckIssue({ issue, rootDir: config.rootDir }),
        ),
      };
    },
    async publish({ config, preflight, command }) {
      if (completedSourceIssues !== undefined) {
        await writeCompletedStandaloneSourceCheckSnapshots({
          artifactNamespace: preflight.artifactNamespace,
          command,
          rootDir: config.rootDir,
          issues: completedSourceIssues,
        });
      }
    },
  });
}

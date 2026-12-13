import {
  writeCompletedStandaloneSourceCheckSnapshots,
  writeNotRunSourceIssueSnapshot,
} from '../../check-reporting/snapshot';
import { isRunSourceCheck } from '../../commands/source';
import type { SourceCheckIssue } from '../../source-check/report';
import { createSourceIssueReportOptions } from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { SourceFlags } from '../types';

export async function runSourceAction(
  action: string,
  flags: SourceFlags,
): Promise<void> {
  if (action !== 'check')
    throw new Error(`Unknown source action "${action}". Expected check.`);
  await runStandaloneCommand({
    domain: 'source',
    task: 'source:check',
    title: 'Source check',
    flags,
    analysisCache: 'read-only',
    async run(config, options) {
      let completedSourceIssues: readonly SourceCheckIssue[] | undefined;
      const {
        preflight,
        report: { command },
      } = options;
      await writeNotRunSourceIssueSnapshot({
        artifactNamespace: preflight.artifactNamespace,
        command,
        rootDir: config.rootDir,
      });
      const isPassed = await isRunSourceCheck(config, {
        ...options,
        onSourceSnapshot: (sourceIssues) => {
          completedSourceIssues = sourceIssues;
        },
        report: createSourceIssueReportOptions(flags, command),
      });
      if (completedSourceIssues !== undefined) {
        await writeCompletedStandaloneSourceCheckSnapshots({
          artifactNamespace: preflight.artifactNamespace,
          command,
          rootDir: config.rootDir,
          issues: completedSourceIssues,
        });
      }
      return isPassed;
    },
  });
}

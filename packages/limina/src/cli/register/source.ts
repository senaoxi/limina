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
  let completedSourceIssues: readonly SourceCheckIssue[] | undefined;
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
        report: createSourceIssueReportOptions(flags, command),
      });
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

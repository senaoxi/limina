import { uniqueTrimmedNonEmptySortedStrings } from '#utils/collections';
import {
  type CheckIssueFilterHelpKind,
  type CheckIssueFilterHelpValue,
  formatCheckIssueRuleHelp,
  formatCheckIssueSnapshotFilterHelp,
} from '../check-reporting/filter-help';
import {
  type CheckIssueSnapshot,
  LIMINA_CHECK_TASK_NAMES,
} from '../check-reporting/snapshot/types';
import {
  parseCheckIssueFilterHelpKind,
  readArgvOptionValue,
  readGlobalFlagsFromArgv,
} from './argv';
import { readInventoryInput } from './issue-query';
import { locateCheckIssueWorkspace } from './workspace-locator';

function getFilterHelpValues(
  helpKind: Exclude<CheckIssueFilterHelpKind, 'rule'>,
  snapshot: CheckIssueSnapshot | null,
): CheckIssueFilterHelpValue[] {
  const values =
    helpKind === 'task'
      ? [
          ...LIMINA_CHECK_TASK_NAMES,
          'checker:check',
          ...(snapshot?.run?.tasks.map((task) => task.issueTask) ?? []),
          ...(snapshot?.issues.map((issue) => issue.task) ?? []),
        ]
      : (snapshot?.issues.map((issue) =>
          helpKind === 'checker' ? issue.checkerName : issue.packageName,
        ) ?? []);
  return uniqueTrimmedNonEmptySortedStrings(values).map((name) => ({ name }));
}

export async function isPrintCheckIssueFilterHelpIfRequested(
  argv: readonly string[],
): Promise<boolean> {
  const helpKind = parseCheckIssueFilterHelpKind(argv);
  if (helpKind === null) return false;
  if (helpKind === 'rule') {
    process.stdout.write(`${formatCheckIssueRuleHelp()}\n`);
    return true;
  }
  const { config } = readGlobalFlagsFromArgv(argv);
  const { rootDir } = locateCheckIssueWorkspace({ configPath: config });
  const input = await readInventoryInput(
    rootDir,
    readArgvOptionValue(argv, '--invocation'),
    'human',
  );
  if (input !== undefined) {
    process.stdout.write(
      `${formatCheckIssueSnapshotFilterHelp({
        availableValues: getFilterHelpValues(helpKind, input.snapshot),
        helpKind,
        snapshot: input.snapshot,
      })}\n`,
    );
  }
  return true;
}

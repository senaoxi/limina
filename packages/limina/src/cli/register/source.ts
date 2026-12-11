import { planCapabilitySubscriptions } from '#core';
import { currentProfile } from '../../application/analysis/observability';
import {
  type LiminaCheckIssue,
  writeCompletedStandaloneSourceCheckSnapshots,
  writeNotRunSourceIssueSnapshot,
} from '../../check-reporting/snapshot';
import { isRunSourceCheck } from '../../commands/source';
import { LiminaPreflightManager } from '../../preflight';
import type { SourceCheckIssue } from '../../source-check/report';
import { loadStandaloneContext } from '../command-runtime';
import { createCliFlow } from '../flow';
import { createSourceIssueReportOptions } from '../parse';
import { isRunStandaloneIssueFlow } from '../standalone';
import type { SourceFlags } from '../types';

function assertSourceAction(action: string): void {
  if (action === 'check') return;
  throw new Error(`Unknown source action "${action}". Expected check.`);
}

async function isExecuteSourceCheck(options: {
  flags: SourceFlags;
  flow: ReturnType<typeof createCliFlow>;
  registerSession: Parameters<
    typeof isRunStandaloneIssueFlow
  >[0]['execute'] extends (register: infer Register) => Promise<boolean>
    ? Register
    : never;
}): Promise<boolean> {
  options.flow.intro('limina source check');
  const { commandContext, config } = await loadStandaloneContext(
    options.flags,
    'source',
  );
  currentProfile()?.setPolicy(
    config.cache === false ? 'disabled' : 'read-only',
  );
  const preflight = new LiminaPreflightManager({
    config,
    analysisCache: 'read-only',
    subscriptionPlan: planCapabilitySubscriptions(['source:check']),
  });
  const issues: LiminaCheckIssue[] = [];
  let completedSourceIssues: readonly SourceCheckIssue[] | undefined;
  options.registerSession({
    command: 'limina source check',
    commandContext,
    config,
    issues,
    preflight,
    task: 'source:check',
    title: 'Source check',
  });
  await writeNotRunSourceIssueSnapshot({
    artifactNamespace: preflight.artifactNamespace,
    command: 'limina source check',
    rootDir: config.rootDir,
  });
  const isPassed = await isRunSourceCheck(config, {
    clearScreen: false,
    deferSnapshot: true,
    flow: options.flow,
    issues,
    onSourceSnapshot: (sourceIssues) => {
      completedSourceIssues = sourceIssues;
    },
    preflight,
    report: createSourceIssueReportOptions(
      options.flags,
      'limina source check',
    ),
  });
  if (completedSourceIssues !== undefined) {
    await writeCompletedStandaloneSourceCheckSnapshots({
      artifactNamespace: preflight.artifactNamespace,
      command: 'limina source check',
      issues: completedSourceIssues,
      rootDir: config.rootDir,
    });
  }
  return isPassed;
}

export async function runSourceAction(
  action: string,
  flags: SourceFlags,
): Promise<void> {
  assertSourceAction(action);
  const flow = createCliFlow();
  const isPassed = await isRunStandaloneIssueFlow({
    execute: (registerSession) =>
      isExecuteSourceCheck({ flags, flow, registerSession }),
    flow,
    messages: {
      failed: 'limina source failed',
      passed: 'limina source passed',
    },
  });
  if (!isPassed) process.exitCode = 1;
}

import { MigrationLogger } from 'limina/internal/logger';
import path from 'pathe';
import type { FrozenMigrationPlan } from './planner';
import type { RunMigrationOptions } from './types';

const blockingKinds = new Set([
  'patch-unavailable',
  'normalization-blocked',
  'ambiguous-input',
  'exclusions-not-persisted',
  'isolation-blocked',
]);

function summarizeWritePlan(plan: FrozenMigrationPlan) {
  const isolationConfigs = new Set<string>();
  const isolated = new Set<string>();
  const blocked = new Set<string>();
  const unavailableSources = new Set<string>();
  for (const record of plan.records) {
    const { configPath, kind } = record;
    if (kind === 'exclusions-planned') {
      isolationConfigs.add(configPath);
    } else if (kind === 'isolated') {
      isolated.add(configPath);
      unavailableSources.add(configPath);
    } else if (blockingKinds.has(kind)) {
      blocked.add(configPath);
      if (kind !== 'exclusions-not-persisted')
        unavailableSources.add(configPath);
    }
  }

  const plannedPaths = new Set<string>();
  let create = 0;
  let update = 0;
  let modifiedSources = 0;
  for (const group of plan.groups) {
    for (const item of group) {
      if (
        item.status !== 'modified' ||
        item.originalContent === item.nextContent
      )
        continue;
      if (plannedPaths.has(item.configPath))
        throw new Error(`Duplicate frozen write target: ${item.configPath}`);
      plannedPaths.add(item.configPath);
      if (item.operation === 'create') create++;
      else update++;
      if (!isolationConfigs.has(item.configPath)) modifiedSources++;
    }
  }
  return {
    create,
    update,
    unchanged: Math.max(
      0,
      plan.targetCount - modifiedSources - unavailableSources.size,
    ),
    blocked: blocked.size,
    isolated: isolated.size,
  };
}

function previewNotice(isDryRun: boolean | undefined): string[] {
  return isDryRun
    ? [
        '  Preview: disk verification and all migration-controlled writes are disabled.',
        '  Executable user configuration and third-party entrypoints are not a JavaScript side-effect sandbox.',
      ]
    : [];
}
export function showWritePlan(
  plan: FrozenMigrationPlan,
  rootDirectory: string,
  options: RunMigrationOptions,
): void {
  const summary = summarizeWritePlan(plan);
  const lines = [
    'Write Plan Summary (planned)',
    `  create: ${summary.create}; update: ${summary.update}; total planned files: ${summary.create + summary.update}`,
    `  unchanged: ${summary.unchanged}; blocked: ${summary.blocked}; isolated unchanged: ${summary.isolated}`,
    `  auxiliary audit (Applied only): ${path.join(rootDirectory, '.limina/migration/latest.json')}`,
    '  Git, physical identity, dirty-worktree and hardlink write checks: pending; decisions may shrink this plan.',
    ...previewNotice(options.dryRun),
  ];
  writePlanOutput(options, `${lines.join('\n')}\n`);
  const decisions = plan.records.flatMap((record) => {
    const file = path.relative(rootDirectory, record.configPath);
    if (record.kind === 'isolated')
      return [
        `regions.checkers.auto.exclude += ${JSON.stringify(record.details)} — ${file}: ${record.message}`,
      ];
    return blockingKinds.has(record.kind)
      ? [`blocked: ${file} — ${record.message}`]
      : [];
  });
  showWriteDecisions(options, decisions);
}
function writePlanOutput(options: RunMigrationOptions, output: string): void {
  if (options.flow) options.flow.writeOutput(output);
  else MigrationLogger.info(output);
}
export function showWriteDecisions(
  options: RunMigrationOptions,
  messages: readonly string[],
): void {
  if (messages.length === 0) return;
  writePlanOutput(
    options,
    `Write decisions\n${messages.map((message) => `  ${message}`).join('\n')}\n`,
  );
}

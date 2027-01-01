import type { ResolvedLiminaConfig } from '#config/runner';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LiminaFlowReporter, LiminaFlowTreeNode } from '../flow';
import type { FlowRenderer } from '../flow/reporter/types';
import type {
  BuildFlags,
  CheckerFlags,
  CheckFlags,
  GraphFlags,
  ProofFlags,
  SourceFlags,
} from './types';

export interface PreinitializedCliFlow {
  adopted: boolean;
  flow: LiminaFlowReporter;
  preplannedNodes?: ReadonlyMap<string, LiminaFlowTreeNode>;
}

export type GovernanceCommand =
  | { name: 'build'; action: 'build'; configPath: string; flags: BuildFlags }
  | { name: 'check'; flags: CheckFlags; pipeline?: string }
  | {
      name: 'checker';
      action: 'build' | 'check';
      configPath?: string;
      flags: CheckerFlags;
    }
  | { name: 'graph'; action: 'prepare' | 'check' | 'export'; flags: GraphFlags }
  | { name: 'source'; action: 'check'; flags: SourceFlags }
  | { name: 'proof'; action: 'check'; flags: ProofFlags };

export interface CommandResult {
  aborted?: {
    reason: 'workspace-changed' | 'configuration-changed';
    files: readonly string[];
  };
  passed: boolean;
  issueCount: number;
  issues: readonly unknown[];
  invocationId?: string;
  graph?: unknown;
  summary?: unknown;
}
interface Invocation {
  config: ResolvedLiminaConfig;
  result: CommandResult;
  structured: boolean;
  flowRenderer?: FlowRenderer;
  preinitializedFlow?: PreinitializedCliFlow;
}
const invocations = new AsyncLocalStorage<Invocation>();
export function currentInvocation(): Invocation | undefined {
  return invocations.getStore();
}

export function finishCommand(
  isPassed: boolean,
  issues: readonly unknown[],
  summary?: unknown,
): void {
  const invocation = currentInvocation();
  if (!invocation) {
    if (!isPassed) process.exitCode = 1;
    return;
  }
  Object.assign(invocation.result, {
    passed: isPassed,
    issueCount: issues.length,
    issues: issues.slice(0, 50),
    summary,
  });
}

export function withInvocation<T>(context: Invocation, run: () => T): T {
  return invocations.run(context, run);
}

type CommandReport = (commandDurationMs?: number) => void;
const commandReports = new AsyncLocalStorage<CommandReport[]>();

export function reportAfterCommand(report: CommandReport): void {
  const reports = commandReports.getStore();
  if (reports) reports.push(report);
  else report();
}

export async function withCommandTiming(run: () => unknown): Promise<void> {
  const reports: CommandReport[] = [];
  let failure: { error: unknown } | undefined;
  const startedAt = performance.now();
  try {
    await commandReports.run(reports, run);
  } catch (error) {
    failure = { error };
  }
  const durationMs = performance.now() - startedAt;
  for (const report of reports.splice(0)) {
    try {
      report(durationMs);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}

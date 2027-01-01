import { requestSignal } from '#utils/request-signal';
import type { StandaloneSummaryDomain } from '../check-reporting/summary';
import {
  createLiminaCheckFlowReporter,
  createLiminaFlowReporter,
  type LiminaFlowReporter,
} from '../flow';
import { CLI_RESERVED_TOP_ROWS } from '../terminal-environment';
import { currentInvocation } from './invocation';

export interface CliFlowBoundary {
  close(): Promise<void>;
  outro(message: string): void;
}

export function standaloneFlow(
  domain: string,
  isCheckAction: boolean,
): { domain: StandaloneSummaryDomain; label: string } | undefined {
  if (domain === 'build') return { domain, label: 'build' };
  if (!isCheckAction) return undefined;
  const check = (['graph', 'source', 'proof'] as const).find(
    (name) => name === domain,
  );
  return check ? { domain: check, label: `${check} check` } : undefined;
}

function throwFlowErrors(primary: unknown, cleanup: unknown): void {
  if (primary !== undefined) {
    if (cleanup !== undefined && primary instanceof Error) {
      Object.defineProperty(primary, 'flowCloseError', {
        configurable: true,
        value: cleanup,
      });
    }
    throw primary;
  }
  if (cleanup !== undefined) throw cleanup;
}

export function createCliFlow(
  options: { check?: boolean } = {},
): LiminaFlowReporter {
  const createReporter =
    options.check === true
      ? createLiminaCheckFlowReporter
      : createLiminaFlowReporter;
  return createReporter({
    reservedTopRows: CLI_RESERVED_TOP_ROWS,
    renderer: currentInvocation()?.flowRenderer,
  });
}

export async function closeCliFlow(
  flow: CliFlowBoundary,
  message: string,
): Promise<void> {
  let outroError: unknown;
  let closeError: unknown;
  try {
    flow.outro(message);
  } catch (error) {
    outroError = error;
  }
  try {
    await flow.close();
  } catch (error) {
    closeError = error;
  }
  throwFlowErrors(outroError, closeError);
}

export async function isRunCliFlowWithCleanup(
  flow: CliFlowBoundary,
  messages: {
    aborted?: string;
    failed: string;
    getOutroMessage?: (isPassed: boolean) => string | null | undefined;
    passed: string;
  },
  isExecute: () => Promise<boolean>,
): Promise<boolean> {
  let isPassed = false;
  let executionError: unknown;
  let cleanupError: unknown;
  try {
    isPassed = await isExecute();
  } catch (error) {
    executionError = error;
  }
  const message = requestSignal()?.aborted
    ? (messages.aborted ?? messages.failed)
    : (messages.getOutroMessage?.(isPassed) ??
      (isPassed ? messages.passed : messages.failed));
  try {
    await closeCliFlow(flow, message);
  } catch (error) {
    cleanupError = error;
  }
  throwFlowErrors(executionError, cleanupError);
  return isPassed;
}

export function runCheckWithCliFlowCleanup(
  flow: CliFlowBoundary,
  command: string,
  isExecute: () => Promise<boolean>,
  getOutroMessage?: (isPassed: boolean) => string | null | undefined,
): Promise<boolean> {
  return isRunCliFlowWithCleanup(
    flow,
    {
      aborted: `${command} aborted`,
      failed: `${command} failed`,
      getOutroMessage,
      passed: `${command} passed`,
    },
    isExecute,
  );
}

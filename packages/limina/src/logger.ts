import { createLogger } from 'logaria';
import type { ScopedLogger } from 'logaria/types';
import { AsyncLocalStorage } from 'node:async_hooks';

// Keep standalone results private until the command can publish them. Progress
// is still live, and an interrupted action drops only its own buffered reports.
const pendingReports = new AsyncLocalStorage<(() => void)[]>();

export function reportCommandResult(report: () => void): void {
  const reports = pendingReports.getStore();
  if (reports) reports.push(report);
  else report();
}

export async function withDeferredCommandReports<T>(
  run: () => Promise<T>,
): Promise<T> {
  const reports: (() => void)[] = [];
  const result = await pendingReports.run(reports, run);
  for (const report of reports) report();
  return result;
}

const logger = createLogger({
  main: 'limina',
});

function commandLogger(group: string): ScopedLogger {
  const scoped = logger.getLoggerByGroup(group);
  return {
    debug: (message) => scoped.debug(message),
    info: (message, options) => scoped.info(message, options),
    warn: (message, options) => scoped.warn(message, options),
    success: (message, options) =>
      reportCommandResult(() => scoped.success(message, options)),
    error: (message, options) =>
      reportCommandResult(() => scoped.error(message, options)),
  };
}

export const CliLogger: ScopedLogger = logger.getLoggerByGroup('task.cli');
export const GraphLogger: ScopedLogger = commandLogger('task.graph');
export const InitLogger: ScopedLogger = logger.getLoggerByGroup('task.init');
export const MigrationLogger: ScopedLogger =
  logger.getLoggerByGroup('task.migration');
export const PackageLogger: ScopedLogger =
  logger.getLoggerByGroup('task.package');
export const ProofLogger: ScopedLogger = commandLogger('task.proof');
export const ReleaseLogger: ScopedLogger =
  logger.getLoggerByGroup('task.release');
export const SourceLogger: ScopedLogger = commandLogger('task.source');
export const TypecheckLogger: ScopedLogger = commandLogger('task.typecheck');

export { formatErrorMessage } from 'logaria/helper';
export { clearCliScreen } from './terminal-screen';

import { createLogger } from 'logaria';
import type { ScopedLogger } from 'logaria/types';

const logger = createLogger({
  main: 'limina',
});

export const CliLogger: ScopedLogger = logger.getLoggerByGroup('task.cli');
export const GraphLogger: ScopedLogger = logger.getLoggerByGroup('task.graph');
export const InitLogger: ScopedLogger = logger.getLoggerByGroup('task.init');
export const MigrationLogger: ScopedLogger =
  logger.getLoggerByGroup('task.migration');
export const PackageLogger: ScopedLogger =
  logger.getLoggerByGroup('task.package');
export const ProofLogger: ScopedLogger = logger.getLoggerByGroup('task.proof');
export const ReleaseLogger: ScopedLogger =
  logger.getLoggerByGroup('task.release');
export const SourceLogger: ScopedLogger =
  logger.getLoggerByGroup('task.source');
export const TypecheckLogger: ScopedLogger =
  logger.getLoggerByGroup('task.typecheck');

export { formatErrorMessage } from 'logaria/helper';
export { clearCliScreen } from './terminal-screen';

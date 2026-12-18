import type { createElapsedTimer } from 'logaria/helper';
import { InitLogger } from '../../logger';
import { formatConfigPath, liminaConfigFileName } from './shared';
import type { RunInitResult } from './types';

type InitElapsedLogOptions = ReturnType<ReturnType<typeof createElapsedTimer>>;

function formatWrittenFilesSummary(result: RunInitResult): string {
  const count = result.writtenFiles.length;
  if (count === 0) {
    return `init completed (no files changed) for ${result.workspacePackageCount} workspace packages.`;
  }

  const relativeFiles = result.writtenFiles
    .map((filePath) => formatConfigPath(result.rootDir, filePath))
    .join(', ');
  const fileLabel = count === 1 ? 'file' : 'files';
  return `init updated ${count} ${fileLabel} (${relativeFiles}) for ${result.workspacePackageCount} workspace packages.`;
}

function getNextCommand(result: RunInitResult): string {
  if (result.installCommand === undefined) {
    const checkHint = `${result.checkCommand} (or the limina:build script for internal declarations)`;
    return result.installRequired
      ? `install dependencies with your package manager, then run ${checkHint}.`
      : `run ${checkHint}.`;
  }

  const command = result.installRequired
    ? `${result.installCommand} && ${result.checkCommand}`
    : result.checkCommand;
  return `${command} (or ${result.buildCommand} for internal declarations)`;
}

function getMigrationGuidance(result: RunInitResult): string {
  const preview = `if existing source tsconfigs declare project references, preview first with ${result.migrationPreviewCommand}.`;
  if (!result.installRequired) {
    return preview;
  }

  const installPrerequisite =
    result.installCommand === undefined
      ? 'after installing dependencies'
      : `after ${result.installCommand}`;
  return `${installPrerequisite}, ${preview}`;
}

export function reportInitSuccess(
  result: RunInitResult,
  elapsed: InitElapsedLogOptions,
): void {
  InitLogger.success(formatWrittenFilesSummary(result), elapsed);
  if (result.installRequired) {
    InitLogger.info('deps: Limina dependencies were added to devDependencies.');
  }
  InitLogger.info(
    `config: ${liminaConfigFileName} enters default regions.source; cover it in an appropriate tsconfig or exclude it via regions.source.exclude (['...', '${liminaConfigFileName}']).`,
  );
  InitLogger.info(`next: ${getNextCommand(result)}`);
  InitLogger.info(`migration: ${getMigrationGuidance(result)}`);
}

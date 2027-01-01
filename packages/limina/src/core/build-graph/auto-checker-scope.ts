import type { CheckerName, ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { readSolutionRoleFileNames } from '../checkers/solution-inputs';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import type { SourceConfigCandidate } from './auto-checker-types';
import type { BuildOutputDiagnostics } from './build-output-diagnostics';
import { inspectFrameworkIntent } from './framework-intent';
import type { AutoFrameworkEvidence } from './source-capabilities';
import { collectCheckerSourceConfigs } from './source-config-collection';
import type { AutoScope } from './types';

export function collectOwnershipScope(options: {
  activatedRegions: WorkspaceRegionPathIndex;
  buildOutputDiagnostics?: BuildOutputDiagnostics;
  checkerName?: CheckerName;
  config: ResolvedLiminaInputs;
  entryConfigPath: string;
  explicitOwnerByConfigPath: ReadonlyMap<string, CheckerName>;
  onInputError?: (configPath: string, error: Error) => void;
  onProblems?: (problems: string[]) => void;
}): AutoScope {
  const candidates = new Map<string, SourceConfigCandidate>();
  const frameworkEvidence: AutoFrameworkEvidence[] = [];
  const collection = collectCheckerSourceConfigs({
    activatedRegions: options.activatedRegions,
    buildOutputDiagnostics: options.buildOutputDiagnostics,
    checkerName: options.checkerName ?? 'tsc',
    config: options.config,
    entryConfigPaths: [options.entryConfigPath],
    explicitOwnerByConfigPath: options.explicitOwnerByConfigPath,
    onInputError: options.onInputError,
    onProblems: options.onProblems,
    sourceConfigParser: (configPath, _referencedFrom, configObject) => {
      candidates.set(configPath, {
        configObject,
        configPath,
        packageRootDir:
          options.activatedRegions.findPackageForPath(configPath)!.directory,
      });
      if (options.checkerName === undefined)
        frameworkEvidence.push({
          configPath,
          intentHints: inspectFrameworkIntent({ configPath, configObject }),
        });
      const checkerName =
        options.checkerName ??
        options.explicitOwnerByConfigPath.get(configPath);
      return {
        fileNames: readSolutionRoleFileNames({
          config: options.config,
          configPath,
          configObject,
          checkerName,
        }),
      };
    },
  });
  return {
    authoritativeChecker: options.checkerName,
    candidates: [...collection.projectConfigPaths]
      .sort(compareCodeUnits)
      .map((configPath) => candidates.get(configPath)!),
    collection,
    entryConfigPath: options.entryConfigPath,
    frameworkEvidence,
  };
}

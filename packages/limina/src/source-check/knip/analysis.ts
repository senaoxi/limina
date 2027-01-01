import { isNamedWorkspacePackage } from '#core/workspace/actions';
import { toRelativePath } from '#utils/path';
import type { JSONReport } from 'knip';
import { currentProfile } from '../../application/analysis/observability';
import { runKnipCli } from './cli';
import { createKnipConfigForSourceAnalysis } from './config';
import {
  collectUnusedSourceFileIssues,
  collectUnusedWorkspaceDependencyIssues,
} from './report-issues';
import { parseKnipJsonReport } from './report-parser';
import { withTemporaryKnipConfig } from './temporary';
import type { CollectKnipSourceIssuesOptions, KnipSourceIssues } from './types';

async function collectKnipReport(
  options: CollectKnipSourceIssuesOptions,
): Promise<JSONReport> {
  const rootDirectory = options.config.governanceRoot.rootDir;
  const packages = options.knipWorkspacePackages ?? options.workspacePackages;
  const groups =
    options.analysisGroups ??
    packages.map((package_) => ({
      workspaceNames: [toRelativePath(rootDirectory, package_.directory)],
    }));
  if (
    groups.length !== 1 ||
    !groups[0]?.workspaceNames?.[0] ||
    groups[0].workspaceNames.length !== 1
  )
    throw new Error(
      'Missing or ambiguous Knip analysis group. Select exactly one workspace.',
    );
  const config =
    options.packageConfig ??
    createKnipConfigForSourceAnalysis({
      configuredFieldsByOwner: options.configuredFieldsByOwner,
      ignoredKeys: options.ignoredKeys,
      ownerProjects: options.ownerProjects,
      rootDir: rootDirectory,
      rootKnipConfig: options.rootKnipConfig,
      workspacePackages: packages,
      workspaceContext: options.workspaceContext,
    });
  const runner = options.knipRunner ?? runKnipCli;
  return withTemporaryKnipConfig(
    {
      ...(options.cacheLocation !== undefined && {
        cacheLocation: options.cacheLocation,
      }),
      config,
      group: groups[0],
      rootDir: rootDirectory,
      modules: options.modules ?? [],
      include: options.includeFiles
        ? ['dependencies', 'files']
        : ['dependencies'],
    },
    async (invocation) => {
      currentProfile()?.metric(
        'governance.source.knip.processes',
        ['invocation'],
        'calls',
        1,
      );
      return parseKnipJsonReport(await runner(invocation));
    },
    options.knipRunner ? undefined : (plugins) => options.onCoverage?.(plugins),
  );
}

function collectWorkspacePackageNames(
  options: CollectKnipSourceIssuesOptions,
): Set<string> {
  return new Set(
    options.workspacePackages
      .filter(isNamedWorkspacePackage)
      .map((workspacePackage) => workspacePackage.name),
  );
}

function collectOptionalSourceFileIssues(options: {
  collectOptions: CollectKnipSourceIssuesOptions;
  report: JSONReport;
}): KnipSourceIssues['unusedSourceFiles'] {
  if (!options.collectOptions.includeFiles) {
    return [];
  }

  return collectUnusedSourceFileIssues({
    report: options.report,
    rootDir: options.collectOptions.config.rootDir,
  });
}

export async function collectKnipSourceIssues(
  options: CollectKnipSourceIssuesOptions,
): Promise<KnipSourceIssues> {
  const report = await collectKnipReport(options);
  return {
    unusedSourceFiles: collectOptionalSourceFileIssues({
      collectOptions: options,
      report,
    }),
    unusedWorkspaceDependencies: collectUnusedWorkspaceDependencyIssues({
      report,
      rootDir: options.config.rootDir,
      workspacePackageNames: collectWorkspacePackageNames(options),
      workspaceContext: options.workspaceContext,
    }),
  };
}

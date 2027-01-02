import { createElapsedTimer } from 'logaria/helper';
import {
  applyPackageVersion,
  createReleasePlanFromVersionSelection,
  writeChangelogForPlan,
} from './changelog.ts';
import { assertNewReleaseTag } from './check-tag.ts';
import { registryIntegrity, validatePublicationTarget } from './publication.ts';
import {
  DEFAULT_REGISTRY_QUERY_TIMEOUT_MS,
  REPO_ROOT,
  ReleaseLogger,
  discoverReleasePackages,
  ensureWorkingTreeIsClean,
  formatReleasePlans,
  getNpmCommand,
  getPnpmCommand,
  promptForChangelogReview,
  promptForExecutionMode,
  promptForPackageSelections,
  promptForVersionSelection,
  readGitTags,
  resolvePackageSelections,
  runCommand,
  type PromptVersionSelection,
  type ReleaseCliOptions,
  type ReleasePlan,
} from './shared.ts';

function runWorkspaceScript(scriptName: string): void {
  runCommand(getPnpmCommand(), ['run', scriptName], { stdio: 'inherit' });
}

function runReleaseGroupChecks(
  plans: ReleasePlan[],
  options: ReleaseCliOptions,
): void {
  if (!options.skipBuild) runWorkspaceScript('build');
  if (!options.skipTests) {
    for (const script of ['test:unit', 'test:tooling', 'test:integration'])
      runWorkspaceScript(script);
    if (plans.some(({ config }) => config.previewChecks.includes('smoke')))
      runWorkspaceScript('test:smoke');
  }
  if (options.skipBuild) return;

  for (const { config, newVersion, gitTag } of plans) {
    validatePublicationTarget(config, newVersion, gitTag);
    for (const pipeline of ['packages', 'release']) {
      runCommand(
        getPnpmCommand(),
        [
          'exec',
          'node',
          'packages/limina/bin/limina.js',
          '--config',
          'limina.config.ts',
          'check',
          pipeline,
          '--package',
          config.packageName,
        ],
        { cwd: REPO_ROOT, stdio: 'inherit' },
      );
    }
    runCommand(getNpmCommand(), ['pack', '--dry-run'], {
      cwd: config.publishDir,
      stdio: 'inherit',
    });
  }
}

async function resolveReleasePlans(
  options: ReleaseCliOptions,
): Promise<ReleasePlan[]> {
  if (options.version && options.type)
    throw new Error('Specify either --type or --version, not both.');
  const available = discoverReleasePackages();
  const canPrompt = process.stdin.isTTY && !options.yes;
  let selectors = options.packageSelectors;
  if (selectors.length === 0) {
    if (!canPrompt)
      throw new Error('Missing package. Specify limina or --package <name>.');
    selectors = (
      await promptForPackageSelections(
        available,
        'Select package(s) to prepare',
      )
    ).packageSelectors;
  }
  const configs = resolvePackageSelections(selectors, available);
  let selection: PromptVersionSelection;
  if (options.version) {
    selection = { mode: 'custom', version: options.version };
  } else if (options.type) {
    selection = { mode: options.type, preId: options.preId };
  } else if (canPrompt) {
    selection = await promptForVersionSelection(configs[0]!);
  } else {
    throw new Error(
      'Missing version information. Specify --type or --version.',
    );
  }

  return configs.map((config) =>
    createReleasePlanFromVersionSelection(config, selection),
  );
}

export async function runReleaseCommand(
  options: ReleaseCliOptions,
): Promise<void> {
  const plans = await resolveReleasePlans(options);
  const shared = plans[0]!;
  assertNewReleaseTag(shared.gitTag);
  let isDryRun = options.dryRun;
  if (
    !isDryRun &&
    !options.yes &&
    (options.packageSelectors.length === 0 ||
      (!options.version && !options.type))
  ) {
    const mode = await promptForExecutionMode();
    if (!mode.confirmed) throw new Error('Release preparation cancelled');
    isDryRun = mode.dryRun;
  }

  ReleaseLogger.info(
    [
      isDryRun ? 'Dry-run release plan:' : 'Preparing files for a release PR:',
      formatReleasePlans(plans),
      'After the release PR merges, the publish workflow requires Release environment approval before publishing to npm and creating the GitHub release.',
      isDryRun
        ? 'No files will be changed.'
        : 'Only the package versions and shared changelog will be updated.',
    ].join('\n'),
  );
  if (isDryRun) return;

  if (!options.yes && !process.stdin.isTTY)
    throw new Error(
      'Use --yes to prepare the release PR without interactive changelog review.',
    );

  const elapsed = createElapsedTimer();
  ensureWorkingTreeIsClean();
  if (readGitTags().includes(shared.gitTag))
    throw new Error(`Git tag already exists: ${shared.gitTag}`);
  for (const plan of plans) {
    if (
      registryIntegrity(plan, {
        timeoutMs: DEFAULT_REGISTRY_QUERY_TIMEOUT_MS,
      }) !== undefined
    )
      throw new Error(
        `Version already exists on npm: ${plan.config.packageName}@${plan.newVersion}`,
      );
  }

  const changelog = writeChangelogForPlan(shared, { fromTag: options.fromTag });
  for (const plan of plans) applyPackageVersion(plan.config, plan.newVersion);
  if (changelog.changed && !options.yes) await promptForChangelogReview(plans);
  runReleaseGroupChecks(plans, options);

  ReleaseLogger.success(
    `Prepared ${shared.gitTag}. Review the changes in a release PR.`,
    elapsed(),
  );
}

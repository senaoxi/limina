import path from 'node:path';
import semver from 'semver';
import { assertNewReleaseTag } from './check-tag.ts';
import { execReleaseCommand } from './command.ts';
import {
  publishReleaseGroup,
  validatePublicationTarget,
} from './publication.ts';
import {
  REPO_ROOT,
  discoverReleasePackages,
  ensureWorkingTreeIsClean,
  getGitCommand,
  isValidVersion,
  resolveDefaultNpmTag,
  resolvePackageSelections,
  runCommand,
  type ReleasePackageManifest,
} from './shared.ts';

if (
  !semver.satisfies(
    execReleaseCommand('npm', ['--version'], { encoding: 'utf8' }).trim(),
    '^11.21.0 || >=12.2.0',
  )
)
  throw new Error(
    'npm ^11.21.0 or >=12.2.0 is required for trusted publication and dist-tag updates',
  );

const gitTag = process.env.RELEASE_TAG ?? '';
const configs = resolvePackageSelections(['limina'], discoverReleasePackages());
for (const config of configs)
  validatePublicationTarget(config, config.manifest.version ?? '', gitTag);

const newVersion = assertNewReleaseTag(gitTag);
const npmTag = resolveDefaultNpmTag(newVersion);
ensureWorkingTreeIsClean();
const plans = configs.map((config) => {
  const previous = JSON.parse(
    runCommand(getGitCommand(), [
      'show',
      `HEAD^:${config.relativeDir}/package.json`,
    ]),
  ) as ReleasePackageManifest;
  const currentVersion = previous.version;
  if (
    !currentVersion ||
    !isValidVersion(currentVersion) ||
    !semver.gt(newVersion, currentVersion)
  )
    throw new Error(
      `Release version ${newVersion} must be greater than the previous ${config.packageName} version (${currentVersion}).`,
    );
  return { config, currentVersion, newVersion, gitTag, npmTag };
});

if (
  process.env.GITHUB_ACTIONS !== 'true' ||
  !process.env.ACTIONS_ID_TOKEN_REQUEST_URL ||
  !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
)
  throw new Error(
    'Trusted publication requires GitHub Actions with permissions.id-token: write.',
  );

publishReleaseGroup(plans, {
  provenance: true,
  evidenceDirectory: path.join(REPO_ROOT, '.reports/release/npm'),
});

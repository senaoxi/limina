import {
  collectWorkspacePackages,
  getManifestPackageName,
  type WorkspacePackage,
} from '#core/workspace/actions';
import {
  classifyGovernanceRoot,
  findNearestPackageManifest,
  readGovernanceManifest,
  type ResolvedGovernanceRoot,
  resolveGovernancePackageManager,
  type SupportedPackageManager,
} from '#utils/workspace-root';
import { isConfirmAction } from './prompts';
import {
  createInitConfig,
  formatCommand,
  liminaSkillInstallArguments,
} from './shared';
import type { InitPromptOptions } from './types';

export interface InitRootLocation {
  rootDir: string;
  governanceRoot: ResolvedGovernanceRoot | null;
  packageManager?: SupportedPackageManager;
}

function optionalInitManager(
  root: ResolvedGovernanceRoot,
): SupportedPackageManager | undefined {
  // Manager metadata only selects a suggestion. Init has no manager capability requirement.
  try {
    return resolveGovernancePackageManager(root);
  } catch {
    return undefined;
  }
}

export async function resolveInitWorkspace(options: {
  cwd: string;
  prompt: InitPromptOptions;
}): Promise<InitRootLocation> {
  const root = resolveInitLocation(options.cwd);
  if (
    !(await isConfirmAction({
      message: initRootMessage(root),
      prompt: options.prompt,
    }))
  ) {
    throw new Error('limina init canceled.');
  }
  return root;
}

function resolveInitLocation(cwd: string): InitRootLocation {
  const manifestPath = findNearestPackageManifest(cwd);
  if (manifestPath === null) return { rootDir: cwd, governanceRoot: null };
  const governanceRoot = classifyGovernanceRoot(
    readGovernanceManifest(manifestPath),
  );
  return {
    rootDir: governanceRoot.rootDir,
    governanceRoot,
    packageManager: optionalInitManager(governanceRoot),
  };
}

function initRootMessage(root: InitRootLocation): string {
  return root.governanceRoot === null
    ? `Create package.json and Limina config at ${root.rootDir}?`
    : `Use ${root.governanceRoot.kind} ${initRootName(root.governanceRoot)}at ${root.rootDir}?`;
}

function initRootName(root: ResolvedGovernanceRoot): string {
  const name = getManifestPackageName(root.manifest);
  return name === null ? '' : `"${name}" `;
}

export async function collectInitWorkspacePackages(
  root: InitRootLocation,
): Promise<WorkspacePackage[]> {
  if (root.governanceRoot === null) return [];
  const packages = await collectWorkspacePackages(
    createInitConfig(root.governanceRoot),
  );
  return packages.filter(
    (workspacePackage) => workspacePackage.directory !== root.rootDir,
  );
}

const defaultDlxRunner = ['npx', '--yes'] as const;

export const initCommands: Record<
  SupportedPackageManager,
  {
    build: string;
    check: string;
    dlx: readonly [string, ...string[]];
  }
> = {
  pnpm: {
    build: 'pnpm limina:build',
    check: 'pnpm exec limina check',
    dlx: ['pnpm', 'dlx'],
  },
  npm: {
    build: 'npm run limina:build',
    check: 'npx limina check',
    dlx: ['npx', '--yes'],
  },
  yarn: {
    build: 'yarn limina:build',
    check: 'yarn limina check',
    dlx: ['npx', '--yes'],
  },
  bun: {
    build: 'bun run limina:build',
    check: 'bunx limina check',
    dlx: ['bunx'],
  },
};

export function getInitDlxRunner(
  packageManager: SupportedPackageManager | undefined,
): readonly [string, ...string[]] {
  return packageManager === undefined
    ? defaultDlxRunner
    : initCommands[packageManager].dlx;
}

export function createSkillInstallCommand(
  packageManager: SupportedPackageManager | undefined,
): readonly [string, ...string[]] {
  return [...getInitDlxRunner(packageManager), ...liminaSkillInstallArguments];
}

export function createMigrationPreviewCommand(
  packageManager: SupportedPackageManager | undefined,
  version: string | undefined,
): string {
  const packageSpecifier =
    version === undefined ? 'limina-migrate' : `limina-migrate@${version}`;
  return formatCommand([
    ...getInitDlxRunner(packageManager),
    packageSpecifier,
    '--dry-run',
    '--yes',
  ]);
}

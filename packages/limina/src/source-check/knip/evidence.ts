import type { ResolvedLiminaConfig } from '#config/runner';
import type {
  PackageManifest,
  WorkspacePackage,
} from '#core/workspace/actions';
import { uniqueCodeUnitSortedStrings as sorted } from '#utils/collections';
import { stampedDigestFile } from '#utils/file-digest';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  normalizedJoinChild,
  toRelativePath,
} from '#utils/path';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'pathe';
import picomatch from 'picomatch';
import { currentProfile } from '../../application/analysis/observability';
import { AnalysisInputDriftError } from '../../core/analysis-cache/contracts';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import { hashGovernanceInput } from '../../governance/digests';
import type { KnipPackagePlan } from './analysis-plan';
import { assertKnipCacheDependencyFile } from './cache-dependencies';
import { resolveKnipCliPath } from './cli';
import {
  collectPackageManifestEntryTargets,
  normalizeManifestTargetPath,
} from './manifest-entries';
import { type KnipMemberEvidence, knipPackageVersion } from './member-evidence';
import { getRootKnipConfigPath, readRootKnipConfigDigest } from './root-config';
import type { OwnerSourceModuleSet } from './unused/types';

interface KnipEvidenceContext {
  cacheDependencies: ReadonlySet<string>;
  config: ResolvedLiminaConfig;
  workspaceContext: ValidatedWorkspaceContext;
  ownerModuleSets: OwnerSourceModuleSet[];
  workspacePackages: WorkspacePackage[];
  evidence: KnipMemberEvidence;
}

export interface KnipPackageEvidence {
  readonly digest: string;
  readonly plan: string;
  readonly version: string;
  readonly reusable: boolean;
}

const SKIPPED_KNIP_SCAN_ENTRIES = new Set([
  '.git',
  '.limina',
  '.tsbuild',
  '.gitignore',
  'node_modules',
]);
const KNIP_EVIDENCE_FILE_PATTERN =
  /^(?:package\.json|tsconfig\.json|tsconfig\..*\.json|.*\.(?:ts|tsx|cts|mts|js|jsx|cjs|mjs|vue|svelte|astro))$/isu;

type ObservedContentRow =
  | readonly [string, null]
  | readonly [string, 'non-file']
  | readonly [string, string, string];

// Stamps only guard a live run. They do not form part of a reusable verdict:
// equal bytes in a later command can still validate a previous result.
class KnipObservation {
  readonly #cacheDependenciesValidated = new Set<string>();
  readonly #contentRows = new Map<string, ObservedContentRow>();
  readonly stamps = new Map<string, string>();

  observe(file: string) {
    const info = statSync(file, { bigint: true, throwIfNoEntry: false });
    const stamp = info
      ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
      : 'missing';
    const before = this.stamps.get(file);
    if (before !== undefined && before !== stamp)
      throw new AnalysisInputDriftError(file);
    this.stamps.set(file, stamp);
    return info;
  }

  content(files: Iterable<string>, kind?: 'cache-dependency') {
    return sorted(files).map((file) => {
      const cached = this.#contentRows.get(file);
      if (
        cached !== undefined &&
        (kind !== 'cache-dependency' ||
          this.#cacheDependenciesValidated.has(file))
      ) {
        return cached;
      }
      const info = this.observe(file);
      if (kind === 'cache-dependency') {
        assertKnipCacheDependencyFile(file, info);
        this.#cacheDependenciesValidated.add(file);
      }
      let row: ObservedContentRow;
      if (info === undefined) {
        row = [file, null];
      } else if (info.isFile()) {
        row = [file, realpathSync.native(file), stampedDigestFile(file).hash];
      } else {
        row = [file, 'non-file'];
      }
      this.#contentRows.set(file, row);
      return row;
    });
  }
}

function sharedInputs(
  context: KnipEvidenceContext,
  observation: KnipObservation,
) {
  const root = context.workspaceContext.workspaceRootDir;
  const knip = resolveKnipCliPath();
  const binDirectory = path.dirname(knip);
  const typescript = createRequire(import.meta.url).resolve('typescript');
  return hashGovernanceInput([
    process.execPath,
    process.versions.node,
    process.platform,
    process.arch,
    process.env.NODE_ENV,
    process.env.NODE_OPTIONS,
    process.env.NODE_PATH,
    process.env.CI,
    observation.content([
      ...[
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        'package-lock.json',
        'yarn.lock',
        'bun.lock',
        'bun.lockb',
        'node_modules/.modules.yaml',
        'node_modules/.package-lock.json',
        '.pnp.cjs',
      ].map((file) => path.join(root, file)),
      typescript,
      knip,
      path.resolve(binDirectory, '../package.json'),
      path.resolve(binDirectory, '../dist/cli.js'),
    ]),
  ]);
}

// Build one index per snapshot. Only the nearest package boundary needs to be
// excluded from each walk, even in a deeply nested workspace.
function packageIndex(context: KnipEvidenceContext) {
  const root = context.config.governanceRoot.rootDir;
  const { rawPackages } = context.workspaceContext;
  const packages = new Map(rawPackages.map((item) => [item.directory, item]));
  const modules = new Map(
    context.ownerModuleSets.map((set) => [set.owner.directory, set]),
  );
  const internal = new Set(rawPackages.map((item) => item.name));
  const children = new Map<string, Set<string>>();
  function recordNestedPackage(directory: string) {
    const normalizedDirectory = normalizeAbsolutePath(directory);
    let current = directory;
    while (path.dirname(current) !== current) {
      current = path.dirname(current);
      if (current !== root && !packages.has(current)) continue;
      let ignored = children.get(current);
      if (ignored === undefined) {
        ignored = new Set<string>();
        children.set(current, ignored);
      }
      ignored.add(normalizedDirectory);
      return;
    }
  }
  for (const directory of packages.keys()) recordNestedPackage(directory);
  return { modules, packages, internal, children };
}

function dependencyInputs(
  package_: WorkspacePackage,
  internal: ReadonlySet<string | undefined>,
  context: KnipEvidenceContext,
  observation: KnipObservation,
) {
  const scopes = new Set([
    context.config.governanceRoot.rootDir,
    package_.directory,
  ]);
  const external = new Set<string>();
  for (const section of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ] as const) {
    const names = Object.keys(package_.manifest[section] ?? {});
    for (const name of names) {
      if (internal.has(name) || !/^(?:@[^/\\]+\/)?[\w.-]+$/u.test(name))
        continue;
      for (const directory of scopes)
        external.add(
          path.join(directory, 'node_modules', name, 'package.json'),
        );
    }
  }
  return observation.content(external);
}

function dynamicInputs(manifest: PackageManifest, files: string[]) {
  // Executable plugin configs can read arbitrary files and environment values.
  const scripts = Object.values(manifest.scripts ?? {});
  return (
    files.some((file) => /\.config\.[cm]?[jt]s$/u.test(file)) ||
    scripts.some((command) => /(?:^|\s)\.\.\//u.test(command))
  );
}

// Do not turn every file found by Proof into an input to Knip. A default
// project is the exact set of governed implementations. When an unowned TS
// file cannot be reached by a script, plugin, entry or source request it is
// irrelevant. Unknown entry mechanisms keep the full source inventory.
function extraFiles(
  directory: string,
  files: string[],
  members: ReadonlySet<string>,
  manifest: PackageManifest,
  plan: KnipPackagePlan | undefined,
) {
  const fields = plan?.config.workspaces?.[plan.workspace];
  if (
    !plan ||
    !fields ||
    members.size === 0 ||
    (manifest.scripts && Object.keys(manifest.scripts).length > 0) ||
    plan.modules.some((set) =>
      set.projects.some((project) => Object.keys(project.paths).length),
    )
  )
    return files;
  const potential = files.filter(
    (file) =>
      /(?<!\.d)\.(?:tsx?|[mc]ts)$/u.test(file) && !/\.config\./u.test(file),
  );
  if (potential.length === 0) return files;
  // Knip also discovers entries from the package manifest, independently
  // of the project and entry globs we send it. Keep the full inventory if
  // an entry can load an unowned file and its transitive dependencies.
  if (
    manifest.imports ||
    collectPackageManifestEntryTargets(manifest).some(
      (entry) =>
        picomatch.scan(entry).isGlob ||
        !members.has(normalizeAbsolutePath(path.resolve(directory, entry))),
    ) ||
    Object.entries(fields).some(
      ([key, value]) =>
        !['project', 'entry', 'ignoreFiles', 'ignoreDependencies'].includes(
          key,
        ) && value !== false,
    )
  )
    return files;
  const patterns = [
    fields.project,
    fields.entry ?? ['{index,cli,main}.*', 'src/{index,cli,main}.*'],
  ].flat();
  const matches = picomatch(
    patterns
      .filter((p): p is string => typeof p === 'string' && !p.startsWith('!'))
      .map((p) => p.replace(/!$/u, '')),
    { dot: true },
  );
  const candidates = new Set(
    potential.filter((file) => !matches(toRelativePath(directory, file))),
  );
  if (candidates.size === 0) return files;
  for (const file of members) {
    if (!/\.[cm]?[jt]sx?$/u.test(file)) return files;
    if (
      /\b(?:import|from|require|reference|URL)\b/u.test(
        readFileSync(file, 'utf8'),
      )
    )
      return files;
  }
  for (const file of files) {
    if (candidates.has(file)) continue;
    if (/\.[cm]?[jt]sx?$|\.vue$|\.svelte$|\.astro$/u.test(file)) return files;
  }
  return files.filter((file) => !candidates.has(file));
}

function packageInputs(
  directory: string,
  context: KnipEvidenceContext,
  observation: KnipObservation,
  index: ReturnType<typeof packageIndex>,
  plan?: KnipPackagePlan,
) {
  const package_ = index.packages.get(directory);
  const modules = index.modules.get(directory);
  const members = new Set(
    modules?.projects.flatMap((project) => project.members),
  );
  for (const member of members) observation.observe(member);
  const projects = modules?.projects ?? [];
  for (const project of projects) {
    observation.observe(project.configPath);
    for (const file of project.configClosure) observation.observe(file);
  }
  const normalizedRoot = normalizeAbsolutePath(directory);
  const childDirectories = index.children.get(directory);
  const configPath = context.config.configPath;
  const rootKnipConfigPath = getRootKnipConfigPath(context.config);
  let isComplete = true;
  let directories = 0;
  const files: string[] = [];

  function scanDirectory(targetDirectory: string): void {
    directories++;
    let items;
    try {
      items = readdirSync(targetDirectory, { withFileTypes: true });
    } catch {
      isComplete = false;
      return;
    }
    for (const item of items) {
      const name = item.name;
      if (item.isSymbolicLink()) {
        if (!SKIPPED_KNIP_SCAN_ENTRIES.has(name)) {
          isComplete = false;
        }
        continue;
      }
      if (SKIPPED_KNIP_SCAN_ENTRIES.has(name)) {
        continue;
      }
      const childPath = normalizedJoinChild(targetDirectory, name);
      if (item.isDirectory()) {
        if (childDirectories?.has(childPath)) {
          continue;
        }
        scanDirectory(childPath);
        continue;
      }
      if (
        childPath !== configPath &&
        childPath !== rootKnipConfigPath &&
        item.isFile() &&
        !members.has(childPath) &&
        KNIP_EVIDENCE_FILE_PATTERN.test(name)
      ) {
        files.push(childPath);
      }
    }
  }

  scanDirectory(normalizedRoot);
  const profile = currentProfile();
  profile?.metric(
    'governance.source.knip.directories',
    ['invocation'],
    'items',
    directories,
  );
  profile?.metric(
    'governance.source.knip.file-candidates',
    ['invocation'],
    'items',
    files.length,
  );
  const manifest = package_?.manifest ?? {};
  const entriesFromManifest = collectPackageManifestEntryTargets(manifest)
    .map(normalizeManifestTargetPath)
    .filter((target) => target !== null)
    .map((target) => normalizeAbsolutePath(path.join(directory, target)))
    .filter((file) => !members.has(file));
  const tracked = [...files, ...members].filter(
    (file) => file !== context.config.configPath,
  );
  const isReusable = isComplete && !dynamicInputs(manifest, tracked);
  const digest = hashGovernanceInput([
    package_?.name,
    manifest,
    observation.content([
      ...extraFiles(directory, files, members, manifest, plan),
      ...entriesFromManifest,
    ]),
    package_ &&
      dependencyInputs(package_, index.internal, context, observation),
  ]);
  return { digest, reusable: isReusable };
}

function hasOutsidePattern(plan: KnipPackagePlan) {
  const fields = plan.config.workspaces?.[plan.workspace];
  const paths = [
    fields?.project,
    fields?.entry,
    plan.config.entry,
    plan.config.project,
    ...Object.values(fields?.paths ?? {}),
    ...Object.values(plan.config.paths ?? {}),
  ].flat();
  return (
    paths.some(
      (file) =>
        typeof file === 'string' &&
        (/(?:^|[/\\])\.\.(?:[/\\]|$)/u.test(file.replace(/^!/u, '')) ||
          path.isAbsolute(file.replace(/^!/u, ''))),
    ) ||
    plan.modules.some((set) =>
      set.projects.some((project) =>
        Object.values(project.paths)
          .flat()
          .some((file) => !isPathInsideDirectory(file, plan.directory)),
      ),
    )
  );
}

export function captureKnipEvidence(
  context: KnipEvidenceContext,
  plans: readonly KnipPackagePlan[],
): { targets: Map<string, KnipPackageEvidence>; stamps: Map<string, string> } {
  const observation = new KnipObservation();
  const result = new Map<string, KnipPackageEvidence>();
  const file = getRootKnipConfigPath(context.config);
  if (readRootKnipConfigDigest(file) !== context.evidence.config)
    throw new AnalysisInputDriftError(file);
  observation.observe(file);
  observation.observe(context.config.configPath);
  const shared = sharedInputs(context, observation);
  const root = context.config.governanceRoot.rootDir;
  const index = packageIndex(context);
  const rootInputs = packageInputs(
    root,
    context,
    observation,
    index,
    plans.find((plan) => plan.directory === root),
  );
  const rootSets = context.ownerModuleSets.filter(
    (set) => set.owner.directory === root,
  );
  const rootMembers = knipPackageVersion(root, rootSets, context.evidence);
  // A file can have several consumers, including the root. Observe it once
  // per snapshot and keep this extra evidence out of the shared root inputs.
  const cacheDependencies = new Map(
    observation
      .content(context.cacheDependencies, 'cache-dependency')
      .map((row) => [row[0], row]),
  );
  const identities = new Map(
    context.workspaceContext.packageIdentities.map((item) => [
      item.package.name,
      item.canonicalDirectory,
    ]),
  );
  for (const item of plans) {
    const {
      target,
      modules,
      group,
      workspace,
      config,
      includeFiles,
      ignoredDependencies,
      ignoredModuleKeys,
    } = item;
    const version = knipPackageVersion(target, modules, context.evidence);
    const local =
      item.directory === root
        ? rootInputs
        : packageInputs(item.directory, context, observation, index, item);
    const dependencies = item.declarations.map((declaration) => [
      declaration.dependencyName,
      identities.get(declaration.dependencyName),
      declaration.sectionName,
      declaration.specifier,
    ]);
    const plan = hashGovernanceInput([
      target,
      group,
      workspace,
      modules.map((set) => set.projects),
      config,
      includeFiles,
      dependencies,
      ignoredDependencies,
      ignoredModuleKeys,
    ]);
    const isReusable =
      item.cacheEnabled &&
      rootInputs.reusable &&
      local.reusable &&
      !hasOutsidePattern(item);
    const digest = hashGovernanceInput([
      plan,
      version,
      shared,
      local.digest,
      rootInputs.digest,
      rootMembers,
      ...(item.cacheDependencies?.map((file) => cacheDependencies.get(file)) ??
        []),
    ]);
    result.set(target, { plan, version, digest, reusable: isReusable });
  }
  return { targets: result, stamps: observation.stamps };
}

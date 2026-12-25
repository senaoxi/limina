import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
import { isPlainRecord } from '#utils/values';
import type { JSONReport } from 'knip';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'pathe';
import { countKnipIssues } from './report-parser';
import { renderKnipConfig } from './scoped-paths';
import type {
  KnipCliInvocation,
  KnipConfig,
  KnipSourceAnalysisGroup,
  KnipSourceIssueType,
} from './types';
import type { OwnerSourceModuleSet } from './unused/types';

// Knip's JSON issue reporter alone does not identify successful workspaces.
// Ask a second reporter for the workspace selection and effective plugins.
const coverageReporter = `import { writeFileSync } from 'node:fs';
export default ({selectedWorkspaces, includedWorkspaceDirs, enabledPlugins, report, hasConfigLoadErrors, configFilePath, issues}) => {
  const issueCount = ['files','dependencies','devDependencies','optionalPeerDependencies']
    .filter(type => report[type])
    .reduce((count, type) => count + Object.values(issues[type]).flatMap(Object.values).length, 0);
  writeFileSync(new URL('./coverage.json',import.meta.url),JSON.stringify({
    selectedWorkspaces, includedWorkspaceDirs, enabledPlugins, report, hasConfigLoadErrors,
    configFilePath, issueCount
  }), { flag: 'wx' });
};
`;

export interface KnipExecution {
  cacheLocation?: string;
  config: KnipConfig;
  group: KnipSourceAnalysisGroup;
  modules: readonly OwnerSourceModuleSet[];
  rootDir: string;
  include: KnipSourceIssueType[];
}

interface ExpectedCoverage {
  configPath: string;
  workspace: string;
  rootDir: string;
  include: readonly KnipSourceIssueType[];
  issueCount: number;
}

function matchesSelection(
  value: Record<string, unknown>,
  { rootDir, workspace }: ExpectedCoverage,
) {
  const { selectedWorkspaces, includedWorkspaceDirs } = value;
  const target = normalizeAbsolutePath(path.resolve(rootDir, workspace));
  return (
    Array.isArray(selectedWorkspaces) &&
    selectedWorkspaces.length === 1 &&
    selectedWorkspaces[0] === workspace &&
    Array.isArray(includedWorkspaceDirs) &&
    includedWorkspaceDirs.includes(target) &&
    includedWorkspaceDirs.every((item) => item === target || item === rootDir)
  );
}

function verifyCoverage(value: unknown, expected: ExpectedCoverage): string[] {
  if (
    !isPlainRecord(value) ||
    !matchesSelection(value, expected) ||
    value.hasConfigLoadErrors !== false ||
    typeof value.configFilePath !== 'string' ||
    normalizeAbsolutePath(value.configFilePath) !==
      normalizeAbsolutePath(expected.configPath) ||
    value.issueCount !== expected.issueCount
  ) {
    throw new Error(
      `Incomplete Knip report for ${expected.workspace}. Check workspace selection, configuration and issue counts.`,
    );
  }
  const { enabledPlugins, report } = value;
  if (
    !isPlainRecord(report) ||
    expected.include.some((key) => report[key] !== true) ||
    !isPlainRecord(enabledPlugins) ||
    !Object.hasOwn(enabledPlugins, expected.workspace)
  ) {
    throw new Error(
      `Incomplete Knip report for ${expected.workspace}. Check plugins and issue types.`,
    );
  }
  const enabled = new Set<string>();
  for (const names of Object.values(enabledPlugins)) {
    if (!Array.isArray(names) || names.some((name) => typeof name !== 'string'))
      throw new TypeError(
        `Invalid Knip plugin report for ${expected.workspace}.`,
      );
    for (const name of names) enabled.add(name);
  }
  return [...enabled];
}

async function prepareSolution(
  directory: string,
  source: string,
  group: KnipSourceAnalysisGroup,
  hasScopedPaths: boolean,
) {
  if (!group.references) return group.tsConfigFile;
  if (group.references.length === 0)
    throw new Error(`Missing Knip references for ${source}.`);
  const files = group.references.map((file) => normalizeAbsolutePath(file));
  for (const file of files) {
    if (!(await stat(file)).isFile())
      throw new Error(`Invalid Knip reference ${file} for ${source}.`);
  }
  // A read-only source check cannot assume graph:write has already run.
  // Mirror the virtual solution in a private directory, pointing at live configs.
  // Knip concatenates paths from all referenced configurations. For a
  // heterogeneous package preserve rootDir/outDir via extends, while the
  // per-file compiler supplies scoped aliases (including absence of a key).
  const references = [];
  for (const [index, file] of files.entries()) {
    const target = hasScopedPaths
      ? path.join(directory, `reference-${index}.json`)
      : file;
    if (hasScopedPaths)
      await writeFile(
        target,
        JSON.stringify({
          extends: file,
          files: [],
          include: [],
          compilerOptions: { paths: {} },
        }),
      );
    references.push({ path: target });
  }
  const solution = path.join(directory, 'tsconfig.knip.json');
  await writeFile(
    solution,
    JSON.stringify({
      files: [],
      references,
    }),
  );
  return toRelativePath(source, solution);
}

export async function withTemporaryKnipConfig(
  options: KnipExecution,
  run: (invocation: KnipCliInvocation) => Promise<JSONReport>,
  onCoverage?: (plugins: readonly string[]) => void,
): Promise<JSONReport> {
  const workspace = options.group.workspaceNames[0];
  if (!workspace || options.group.workspaceNames.length !== 1)
    throw new Error('Knip requires exactly one workspace per analysis group.');
  const directory = await mkdtemp(path.join(tmpdir(), 'limina-knip-'));
  try {
    const source = normalizeAbsolutePath(
      path.resolve(options.rootDir, workspace),
    );
    const rendered = renderKnipConfig(
      options.config,
      workspace,
      source,
      options.modules,
    );
    const tsConfigFile = await prepareSolution(
      directory,
      source,
      options.group,
      rendered.scoped === true,
    );
    const configPath = path.join(directory, rendered.file);
    const reporter = path.join(directory, 'coverage.mjs');
    await writeFile(configPath, rendered.text);
    if (onCoverage) await writeFile(reporter, coverageReporter);
    const result = await run({
      configPath,
      rootDir: options.rootDir,
      include: options.include,
      workspaceNames: [workspace],
      ...(options.cacheLocation !== undefined && {
        cacheLocation: options.cacheLocation,
      }),
      ...(tsConfigFile && { tsConfigFile }),
      ...(onCoverage && { coverageReporter: reporter }),
    });
    if (onCoverage) {
      const bytes = await readFile(
        path.join(directory, 'coverage.json'),
        'utf8',
      );
      onCoverage(
        verifyCoverage(JSON.parse(bytes), {
          rootDir: options.rootDir,
          workspace,
          configPath,
          include: options.include,
          issueCount: countKnipIssues(result),
        }),
      );
    }
    return result;
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

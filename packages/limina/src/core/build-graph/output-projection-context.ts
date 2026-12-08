import { isNativeTypeScriptProjectInput } from '#checkers';
import { analysisHash } from '#utils/analysis-hash';
import { normalizeAbsolutePath } from '#utils/path';
import ts from 'typescript';
import { configInputIdentity } from '../tsconfig/input-identity';
import { createWorkspaceSourceBoundaryFromProjects } from '../typescript-semantic';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import { parseTypeScriptProjectConfig } from '../typescript-semantic/project-references';
import { parseVueOutputConfig } from '../vue-semantic/output-identity';
import type { GeneratedGraphPreparationState } from './prepare-state';
import type { SourceProject } from './types';

export interface StagedOutputView {
  readonly files: ReadonlyMap<string, string>;
  readonly identity: string | undefined;
}

export function createStagedOutputView(
  files: ReadonlyMap<string, string>,
): StagedOutputView {
  const staged = new Map(files);
  return { files: staged, identity: configInputIdentity(staged) };
}

const cachedOutputBoundary = new WeakMap<
  ReadonlyMap<string, SourceProject>,
  ReturnType<typeof createWorkspaceSourceBoundaryFromProjects>
>();

/**
 * Generated configs supply compiler inputs, never new Source Config Coverage.
 * Observe the complete staged config set before the transaction is published.
 */
export function outputSemanticProject(
  project: SourceProject,
  state: GeneratedGraphPreparationState,
  owners: ReadonlyMap<string, SourceProject>,
  staged: StagedOutputView,
): TypeScriptSemanticProject {
  const virtualFiles = project.virtualFiles?.size
    ? new Map([...project.virtualFiles, ...staged.files])
    : staged.files;
  const configPath = project.outputConfigPath;
  if (!staged.files.has(configPath))
    throw new Error(`Output configuration was not staged: ${configPath}`);
  const vue = project.context.vueSemanticIdentity;
  const parsed =
    vue === undefined
      ? parseTypeScriptProjectConfig({ configPath, virtualFiles, tsModule: ts })
      : parseVueOutputConfig(vue, configPath, virtualFiles);
  if (parsed === undefined || parsed.errors.length > 0)
    throw new Error(`Cannot parse staged output configuration: ${configPath}`);
  let workspaceSourceBoundary = cachedOutputBoundary.get(owners);
  if (workspaceSourceBoundary === undefined) {
    workspaceSourceBoundary = createWorkspaceSourceBoundaryFromProjects(
      new Set(owners.values()),
      undefined,
      state.sourceConfigCoverage,
    );
    cachedOutputBoundary.set(owners, workspaceSourceBoundary);
  }
  const stagedOutputIdentity =
    project.semanticAuthority.family === 'typescript'
      ? analysisHash({
          files: stagedOutputConfigIdentity(
            configPath,
            parsed,
            virtualFiles,
            project.virtualFiles,
          ),
          roots: parsed.fileNames.filter(isNativeTypeScriptProjectInput),
        })
      : undefined;
  return {
    configPath,
    sourceConfigPath: project.configPath,
    options: parsed.options,
    fileNames: parsed.fileNames,
    projectReferences: parsed.projectReferences,
    virtualFiles,
    analysisBinding: {
      phase: 'locked',
      checker: `${project.checkerName}:output`,
    },
    admissionMode: 'coverage-bounded',
    workspaceSourceBoundary,
    stagedOutputIdentity,
  };
}

function stagedOutputConfigIdentity(
  configPath: string,
  parsed: ts.ParsedCommandLine,
  virtualFiles: ReadonlyMap<string, string>,
  callerOverlay: ReadonlyMap<string, string> | undefined,
): string | undefined {
  const scoped = new Map<string, string>();
  if (callerOverlay !== undefined)
    for (const [file, content] of callerOverlay) scoped.set(file, content);
  const visited = new Set<string>();
  const queue: { path: string; commandLine?: ts.ParsedCommandLine }[] = [
    { path: configPath, commandLine: parsed },
  ];
  while (queue.length > 0) {
    const next = queue.pop()!;
    const normalized = normalizeAbsolutePath(next.path);
    if (visited.has(normalized)) continue;
    visited.add(normalized);
    const content = virtualFiles.get(normalized);
    if (content !== undefined) scoped.set(normalized, content);
    const commandLine =
      next.commandLine ??
      (content === undefined
        ? undefined
        : parseTypeScriptProjectConfig({
            configPath: normalized,
            virtualFiles,
            tsModule: ts,
          }));
    if (commandLine === undefined) continue;
    const configFile = commandLine.options.configFile as
      | ts.TsConfigSourceFile
      | undefined;
    const extendedSourceFiles = configFile?.extendedSourceFiles ?? [];
    for (const extended of extendedSourceFiles) {
      const normalizedExtended = normalizeAbsolutePath(extended);
      const extendedContent = virtualFiles.get(normalizedExtended);
      if (extendedContent !== undefined)
        scoped.set(normalizedExtended, extendedContent);
    }
    const projectReferences = commandLine.projectReferences ?? [];
    for (const reference of projectReferences) {
      queue.push({ path: ts.resolveProjectReferencePath(reference) });
    }
  }
  return configInputIdentity(scoped);
}

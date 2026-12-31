import { isNativeTypeScriptProjectInput } from '#checkers';
import { analysisHash } from '#utils/analysis-hash';
import { normalizeAbsolutePath } from '#utils/path';
import ts from 'typescript';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { configInputIdentity } from '../tsconfig/input-identity';
import { createWorkspaceSourceBoundaryFromProjects } from '../typescript-semantic';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import { parseTypeScriptProjectConfig } from '../typescript-semantic/project-references';
import { parseVueOutputConfig } from '../vue-semantic/output-identity';
import type { GeneratedGraphPreparationState } from './prepare-state';
import type { SourceProject } from './types';

interface ConfigLinks {
  readonly extended: readonly string[];
  readonly references: readonly string[];
}

function configLinks(parsed: ts.ParsedCommandLine | undefined): ConfigLinks {
  const file = parsed?.options.configFile as ts.TsConfigSourceFile | undefined;
  return {
    extended: file?.extendedSourceFiles ?? [],
    references:
      parsed?.projectReferences?.map(ts.resolveProjectReferencePath) ?? [],
  };
}

export interface StagedOutputView {
  readonly files: ReadonlyMap<string, string>;
  configIdentity(
    configPath: string,
    parsed: ts.ParsedCommandLine,
    virtualFiles: ReadonlyMap<string, string>,
    callerOverlay?: ReadonlyMap<string, string>,
  ): string | undefined;
}

export function createStagedOutputView(
  files: ReadonlyMap<string, string>,
): StagedOutputView {
  const staged = new Map(files);
  const links = new Map<string, { links: ConfigLinks; inputs: EpochInputs }>();
  function readLinks(file: string, virtualFiles: ReadonlyMap<string, string>) {
    const read = () =>
      configLinks(
        parseTypeScriptProjectConfig({
          configPath: file,
          virtualFiles,
          tsModule: ts,
        }),
      );
    // A caller overlay can give the same path a different reference closure.
    if (virtualFiles !== staged) return read();
    const previous = links.get(file);
    if (previous) {
      // Each output still needs the reads that selected its dependencies.
      previous.inputs.publish();
      return previous.links;
    }
    const inputs = new EpochInputs();
    const current = inputs.collect(read);
    links.set(file, { links: current, inputs });
    return current;
  }

  return {
    files: staged,
    configIdentity(configPath, parsed, virtualFiles, callerOverlay) {
      const scoped = new Map(callerOverlay);
      const visited = new Set<string>();
      const root = normalizeAbsolutePath(configPath);
      const queue = [root];
      while (queue.length > 0) {
        const file = queue.pop()!;
        if (visited.has(file)) continue;
        visited.add(file);
        const content = virtualFiles.get(file);
        if (content === undefined) continue;
        scoped.set(file, content);
        const current =
          file === root ? configLinks(parsed) : readLinks(file, virtualFiles);
        for (const extended of current.extended) {
          const path = normalizeAbsolutePath(extended);
          const text = virtualFiles.get(path);
          if (text !== undefined) scoped.set(path, text);
        }
        for (const reference of current.references)
          queue.push(normalizeAbsolutePath(reference));
      }
      return configInputIdentity(scoped);
    },
  };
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
      { sourceConfigCoverage: state.sourceConfigCoverage },
    );
    cachedOutputBoundary.set(owners, workspaceSourceBoundary);
  }
  const stagedOutputIdentity =
    project.semanticAuthority.family === 'typescript'
      ? analysisHash({
          files: staged.configIdentity(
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

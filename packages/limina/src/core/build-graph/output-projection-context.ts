import { isNativeTypeScriptProjectInput } from '#checkers';
import { analysisHash } from '#utils/analysis-hash';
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
  const workspaceSourceBoundary = createWorkspaceSourceBoundaryFromProjects(
    new Set(owners.values()),
    undefined,
    state.sourceConfigCoverage,
  );
  const stagedOutputIdentity =
    project.semanticAuthority.family === 'typescript'
      ? analysisHash({
          files:
            virtualFiles === staged.files
              ? staged.identity
              : configInputIdentity(virtualFiles),
          roots: parsed.fileNames.filter(isNativeTypeScriptProjectInput),
          coverage: workspaceSourceBoundary.identity,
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

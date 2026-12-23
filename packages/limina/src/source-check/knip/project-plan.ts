import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import { hashGovernanceInput } from '../../governance/digests';
import type { SourceKnipPlanEntry } from '../../governance/verdict-cache';
import { collectGeneratedArtifactSourceEntryPatterns } from './generated-entries';
import {
  collectManifestSourceEntryPatterns,
  collectPackageManifestEntryTargets,
} from './manifest-entries';
import {
  collectKnipConfigClosure,
  type KnipGeneratedGraphSlice,
} from './routing';
import type { OwnerSourceModuleSet } from './unused/types';

interface PlanInputs {
  target: string;
  moduleSet: OwnerSourceModuleSet;
  generated:
    | KnipGeneratedGraphSlice['generatedKnipConfigs'][number]
    | undefined;
  generatedGraph: Pick<
    KnipGeneratedGraphSlice,
    'generatedFiles' | 'generatedKnipConfigs'
  >;
  workspaceContext: ValidatedWorkspaceContext;
  configured?: readonly string[];
  previous?: SourceKnipPlanEntry;
}

// A plan contains only declarative paths. Keep generated parents and missing
// leaves in the evidence so additions, removals and retargeted references
// cannot validate a stale closure. Source bytes belong to execution evidence.
function planVersion(options: PlanInputs, closure: readonly string[]) {
  const { target, generated, moduleSet, configured, generatedGraph } = options;
  return hashGovernanceInput([
    target,
    moduleSet.owner.directory,
    moduleSet.files,
    moduleSet.projects,
    configured,
    collectPackageManifestEntryTargets(moduleSet.owner.manifest),
    generated?.configPath,
    generated?.references,
    closure.map((file) => [file, generatedGraph.generatedFiles.get(file)]),
  ]);
}

export function prepareKnipProject(options: PlanInputs): SourceKnipPlanEntry {
  const { target, generated, moduleSet, configured, generatedGraph, previous } =
    options;
  if (
    previous?.target === target &&
    previous.digest === planVersion(options, previous.closure)
  )
    return previous;
  const closure = generated
    ? collectKnipConfigClosure(
        generated.references,
        generatedGraph.generatedFiles,
      )
    : [];
  return {
    target,
    closure,
    digest: planVersion(options, closure),
    projectFiles: moduleSet.files.map((file) =>
      toRelativePath(moduleSet.owner.directory, file),
    ),
    entryFiles:
      configured ??
      uniqueCodeUnitSortedStrings([
        ...collectManifestSourceEntryPatterns(moduleSet),
        ...collectGeneratedArtifactSourceEntryPatterns(options),
      ]),
  };
}

import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import { hashGovernanceInput } from '../../governance/digests';
import type {
  KnipPlans,
  SourceKnipPlanEntry,
} from '../../governance/verdict-cache';
import { collectGeneratedArtifactSourceEntryPatterns } from './generated-entries';
import {
  collectManifestSourceEntryPatterns,
  collectPackageManifestEntryTargets,
} from './manifest-entries';
import {
  collectKnipConfigClosure,
  type KnipConfigReader,
  type KnipGeneratedGraphSlice,
} from './routing';
import type { OwnerSourceModuleSet } from './unused/types';

interface PlanInputs {
  target: string;
  moduleSet: OwnerSourceModuleSet;
  generated:
    | KnipGeneratedGraphSlice['generatedKnipConfigs'][number]
    | undefined;
  generatedFiles: ReadonlyMap<string, string>;
  readConfig: KnipConfigReader;
  configured?: readonly string[];
  previous?: SourceKnipPlanEntry;
}

// A plan contains only declarative paths. Keep generated parents and missing
// leaves in the evidence so additions, removals and retargeted references
// cannot validate a stale closure. Source bytes belong to execution evidence.
function planVersion(options: PlanInputs, closure: readonly string[]) {
  const { target, generated, moduleSet, configured, generatedFiles } = options;
  return hashGovernanceInput([
    target,
    moduleSet.owner.directory,
    moduleSet.files,
    moduleSet.projects,
    configured,
    collectPackageManifestEntryTargets(moduleSet.owner.manifest),
    generated?.configPath,
    generated?.references,
    closure.map((file) => [file, generatedFiles.get(file)]),
  ]);
}

export function prepareKnipProject(
  options: PlanInputs,
  plans?: KnipPlans,
): Pick<SourceKnipPlanEntry, 'closure' | 'projectFiles' | 'entryFiles'> {
  const { target, generated, moduleSet, configured, readConfig, previous } =
    options;
  if (
    plans &&
    previous?.target === target &&
    previous.digest === planVersion(options, previous.closure)
  ) {
    plans[target] = previous;
    return previous;
  }
  const closure = generated
    ? collectKnipConfigClosure(generated.references, readConfig)
    : [];
  const projectFiles = moduleSet.files.map((file) =>
    toRelativePath(moduleSet.owner.directory, file),
  );
  const entryFiles =
    configured ??
    uniqueCodeUnitSortedStrings([
      ...collectManifestSourceEntryPatterns(moduleSet),
      ...(generated
        ? collectGeneratedArtifactSourceEntryPatterns({
            moduleSet,
            references: generated.references,
            readConfig,
          })
        : []),
    ]);
  if (plans) {
    plans[target] = {
      target,
      closure,
      digest: planVersion(options, closure),
      projectFiles,
      entryFiles,
    };
  }
  return { closure, projectFiles, entryFiles };
}

import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import type { SourceCheckGraph } from '#core/build-graph/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import {
  computeWorkspaceDigest,
  hashGovernanceInput,
  packageScopeVersion,
} from '../governance/digests';
import {
  computeSourceImportPolicyDigests,
  createGeneratedGraphPathAliases,
  sourcePolicyVersion,
} from '../governance/source-inputs';
import type { SourceVerdictCacheData } from '../governance/verdict-cache';
import {
  type KnipMemberEvidence,
  observeKnipMembers,
} from './knip/member-evidence';
import { sourceOwnershipInput } from './source-projects';
import type { SourceProjectEntry } from './source-types';

interface SourceProjectEvidence {
  readonly mode: 'projects';
  readonly imports: ReadonlyMap<string, string>;
  readonly workspaceVersion: string;
  readonly ownership: ReadonlyMap<
    string,
    ReturnType<typeof sourceOwnershipInput>
  >;
  readonly knip?: KnipMemberEvidence;
}

interface SourceReuseEvidence {
  readonly mode: 'reuse';
  readonly knip?: KnipMemberEvidence;
  readonly projects: number;
  readonly importChecks: number;
  readonly importFiles: number;
  readonly ownershipChecks: number;
}

export type SourcePlanEvidence = SourceProjectEvidence | SourceReuseEvidence;

interface SourceInputs {
  readonly config: ResolvedLiminaConfig;
  readonly generatedGraph: SourceCheckGraph;
  readonly entries: readonly SourceProjectEntry[];
  readonly workspaceLookup: WorkspaceLookupIndex;
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspacePackages: readonly WorkspacePackage[];
  readonly packageOwners: readonly PackageOwner[];
  readonly workspaceDependencyDeclarations: readonly WorkspaceDependencyDeclaration[];
  readonly verified?: {
    verifiedContentDigest(file: string, stamp: string): string | undefined;
  };
}

function sourcePlanEvidence(inputs: SourceInputs): SourceProjectEvidence {
  const { config, entries, generatedGraph } = inputs;
  const workspaceDigest = computeWorkspaceDigest(inputs);
  const scopeVersion = packageScopeVersion(inputs.workspaceContext);
  const { imports } = computeSourceImportPolicyDigests({
    config,
    entries,
    pathAliases: createGeneratedGraphPathAliases(generatedGraph),
    solutionConfigPaths: generatedGraph.ownershipPlan.solutions.keys(),
    sourceConfigPaths: generatedGraph.ownershipPlan.typeConfigs.keys(),
    scopeVersion,
  });
  const policy = sourcePolicyVersion(config);
  for (const [file, version] of imports)
    imports.set(file, hashGovernanceInput([version, policy]));
  const ownership = new Map(
    entries.map((entry) => [
      entry.project.configPath,
      sourceOwnershipInput(config, entry, inputs.workspaceLookup),
    ]),
  );
  return {
    mode: 'projects',
    imports,
    workspaceVersion: workspaceDigest,
    ownership,
    knip: isSourceKnipEnabled(config)
      ? observeKnipMembers(config, entries, generatedGraph, inputs.verified)
      : undefined,
  };
}

function compactSourceEvidence(
  evidence: SourceProjectEvidence,
  previous: SourceVerdictCacheData | undefined,
): SourceReuseEvidence | undefined {
  if (!previous) return undefined;
  let importChecks = 0;
  let importFiles = 0;
  let ownershipChecks = 0;
  for (const [configPath, { digest }] of evidence.ownership) {
    const ownership = previous.ownership[configPath];
    const imports = previous.importAuthority[configPath];
    if (!imports || imports.partial || ownership?.digest !== digest)
      return undefined;
    ownershipChecks += ownership.checks;
    importChecks += imports.checks;
    importFiles += Object.keys(imports.files).length;
  }
  return {
    mode: 'reuse',
    knip: evidence.knip,
    projects: evidence.ownership.size,
    importChecks,
    importFiles,
    ownershipChecks,
  };
}

export function prepareSourcePlan(
  inputs: SourceInputs,
  previous: SourceVerdictCacheData | undefined,
): {
  evidence: SourceProjectEvidence;
  known: ReadonlyMap<string, string>;
  compactEvidence: SourceReuseEvidence | undefined;
} {
  const evidence = sourcePlanEvidence(inputs);
  const known = new Map<string, string>();
  for (const [configPath, digest] of evidence.imports) {
    const cached = previous?.importAuthority[configPath];
    if (
      !cached?.partial &&
      cached?.digest === digest &&
      cached.observed?.workspace === evidence.workspaceVersion
    )
      known.set(configPath, cached.observed.imports);
  }
  return {
    evidence,
    known,
    compactEvidence:
      known.size === inputs.entries.length
        ? compactSourceEvidence(evidence, previous)
        : undefined,
  };
}

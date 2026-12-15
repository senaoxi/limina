import type { CheckerProjectConfigCache } from '#checkers';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { ProjectInfo } from '#core/import-graph/context';
import type { WorkspacePackage } from '#core/workspace/actions';
import { readImplicitReferences } from '../core/build-graph/generated/config-readers';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { hashGovernanceInput } from '../governance/digests';
import {
  type GraphVerdictCacheData,
  type GraphVerdictEntry,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';
import { readTypecheckCompanion } from './dts-typecheck-parity';
import { getGeneratedSourceConfigPath } from './generated-project-paths';

interface ProjectInputs {
  readonly companion: ProjectInfo | null;
  readonly digest: string;
  factsDigest?: string;
}

// A current rule context and a current dependency signature must both match.
export class GraphVerdicts {
  readonly #scope: VerdictCacheScope;
  readonly #previous: GraphVerdictCacheData | undefined;
  readonly #inputs = new Map<string, ProjectInputs>();
  readonly known: Map<string, string> = new Map();
  readonly hits: Map<string, GraphVerdictEntry> = new Map();
  readonly projects: GraphVerdictCacheData['projects'] = {};
  readonly cycleDigest: string;
  cycles: GraphVerdictCacheData['cycles'];

  constructor(options: {
    scope: VerdictCacheScope;
    previous: GraphVerdictCacheData | undefined;
    projects: ProjectInfo[];
    graph: GeneratedTsconfigGraphResult;
    packages: WorkspacePackage[];
    packageTargets: ReadonlyMap<string, ReadonlySet<string>>;
    projectConfigCache: CheckerProjectConfigCache;
    projectCheckerNamesByPath: ReadonlyMap<string, string>;
    workspaceLookup: WorkspaceLookupIndex;
  }) {
    const { scope, projects, graph } = options;
    this.#scope = scope;
    this.#previous = options.previous;
    this.cycleDigest = hashGovernanceInput(
      projects.map((p) => [p.configPath, p.references]),
    );
    if (this.#previous?.cycles?.digest === this.cycleDigest)
      this.cycles = this.#previous.cycles;

    const shared = hashGovernanceInput({
      packages: options.packages,
      checkers: options.projectCheckerNamesByPath,
      sourceToDts: graph.sourceToDts,
      dtsToSource: graph.dtsToSource,
      owners: [...graph.ownershipPlan.typeConfigs].map(([path, owner]) => [
        path,
        owner.finalOwner,
      ]),
      targets: projects.map((p) => [p.configPath, p.resolverConfigPath]),
    });
    const outgoing = new Map<string, string[][]>();
    for (const edge of graph.dependencyEdges) {
      if (edge.kind !== 'declaration-provider') continue;
      const group = outgoing.get(edge.fromConfigPath) ?? [];
      group.push([edge.fromChecker, edge.toChecker, edge.toConfigPath]);
      outgoing.set(edge.fromConfigPath, group);
    }
    for (const project of projects) {
      const { configPath, resolverConfigPath } = project;
      // Inherited globs can change a companion without touching the leaf.
      const companion = readTypecheckCompanion(
        scope.config,
        project,
        options.projectConfigCache,
      );
      const digest = hashGovernanceInput({
        shared,
        configPath,
        resolverConfigPath,
        companion: companion && [companion.options, companion.fileNames],
        checkerPresets: project.checkerPresets,
        extensions: project.extensions,
        fileNames: project.fileNames,
        ownedFileNames: project.ownedFileNames,
        labels: project.labels,
        labelDiagnostic: project.labelDiagnostic,
        labelProblem: project.labelProblem,
        options: project.options,
        references: project.references,
        resolverProjectReferences: project.resolverProjectReferences,
        targets: options.packageTargets.get(configPath),
        outgoing: outgoing.get(
          getGeneratedSourceConfigPath(graph, configPath) ?? resolverConfigPath,
        ),
        importer:
          options.workspaceLookup.findImporterForFile(resolverConfigPath),
        implicit:
          companion &&
          readImplicitReferences(scope.config, resolverConfigPath).implicitRefs,
      });
      this.#inputs.set(configPath, { companion, digest });
      const cached = this.#previous?.projects[configPath];
      if (cached?.digest === digest)
        this.known.set(configPath, cached.factsDigest);
    }
  }

  inputs(path: string): ProjectInputs {
    const inputs = this.#inputs.get(path);
    if (!inputs) throw new Error('Missing graph project inputs.');
    return inputs;
  }

  reuse(path: string, factsDigest: string): boolean {
    this.inputs(path).factsDigest = factsDigest;
    const cached = this.#previous?.projects[path];
    if (!cached || this.known.get(path) !== factsDigest) return false;
    this.hits.set(path, cached);
    this.projects[path] = cached;
    return true;
  }

  async publish(): Promise<void> {
    if (
      this.#previous &&
      this.cycles === this.#previous.cycles &&
      this.hits.size === this.#inputs.size &&
      this.hits.size === Object.keys(this.#previous.projects).length
    )
      return;
    const projects = Object.fromEntries(
      Object.entries(this.projects).filter(
        ([, row]) => row.findings.length === 0,
      ),
    );
    await writeVerdictCache<GraphVerdictCacheData>(this.#scope, 'graph', {
      projects,
      cycles: this.cycles,
    });
  }
}

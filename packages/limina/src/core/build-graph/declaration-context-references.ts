import { toRelativePath } from '#utils/path';
import type { DeclarationContextDecision } from '../../domain/analysis/declaration-context';
import type { DeclarationCompilationEvidence } from '../../domain/analysis/declaration-governance';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import type { ReferenceImportContext } from './reference-import-types';
import { recordReferencePackageRequest } from './reference-package-request';
import type { GeneratedDependencyEdge, SourceProject } from './types';

type RequestOrigin = DeclarationCompilationEvidence['requestOrigins'][number];

interface IndexedRequestOrigin {
  readonly item: RequestOrigin;
  readonly order: number;
}

function indexRequestOrigins(
  evidence: DeclarationCompilationEvidence | undefined,
): ReadonlyMap<string, readonly IndexedRequestOrigin[]> | undefined {
  const origins = evidence?.requestOrigins;
  if (origins === undefined || origins.length === 0) return undefined;
  const byId = new Map<string, IndexedRequestOrigin[]>();
  for (const [order, item] of origins.entries()) {
    const bucket = byId.get(item.id);
    if (bucket === undefined) {
      byId.set(item.id, [{ item, order }]);
    } else {
      bucket.push({ item, order });
    }
  }
  return byId;
}

function selectRequestOrigins(
  originsById: ReadonlyMap<string, readonly IndexedRequestOrigin[]> | undefined,
  requestIds: readonly string[],
): RequestOrigin[] {
  if (originsById === undefined || requestIds.length === 0) return [];
  if (requestIds.length === 1) {
    const bucket = originsById.get(requestIds[0]!);
    return bucket === undefined ? [] : bucket.map((entry) => entry.item);
  }
  const seen = new Set<string>();
  const matched: IndexedRequestOrigin[] = [];
  for (const id of requestIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const bucket = originsById.get(id);
    if (bucket !== undefined) matched.push(...bucket);
  }
  if (matched.length > 1)
    matched.sort((left, right) => left.order - right.order);
  return matched.map((entry) => entry.item);
}

/**
Policy references use the existing graph, never a fabricated compiler fact.
*/
export function addDeclarationContextReferences(options: {
  context: ReferenceImportContext;
  project: SourceProject;
  evidence: DeclarationCompilationEvidence | undefined;
  decisions: readonly DeclarationContextDecision[];
}): void {
  const originsById = indexRequestOrigins(options.evidence);
  for (const decision of options.decisions) {
    if (decision.selection.state !== 'selected') continue;
    const providers =
      options.context.dtsProjectsBySourcePath.get(decision.selection.config) ??
      [];
    const provider = providers.find(
      (item) => item.checkerName === options.project.checkerName,
    );
    if (provider === undefined) {
      options.context.problems.push(
        `${decision.consumerConfig}: declaration context ${decision.selection.config} has no provider with checker ${options.project.checkerName}.`,
      );
      continue;
    }
    addPolicyReference({ ...options, originsById, provider, decision });
  }
}

function addPolicyReference(
  options: Parameters<typeof addDeclarationContextReferences>[0] & {
    originsById:
      | ReadonlyMap<string, readonly IndexedRequestOrigin[]>
      | undefined;
    provider: SourceProject;
    decision: DeclarationContextDecision;
  },
): void {
  const { context, project, provider, decision, originsById } = options;
  const requests = selectRequestOrigins(originsById, decision.requestIds);
  for (const origin of requests)
    recordReferencePackageRequest(
      context.analysis,
      {
        consumerProject: project.dtsConfigPath,
        providerProject: provider.dtsConfigPath,
        file: origin.file,
        specifier: origin.specifier,
      },
      origin.binding?.channel,
    );
  const request = requests[0];
  const source = request?.file ?? project.configPath;
  const edge: GeneratedDependencyEdge = {
    kind: 'declaration-provider',
    cacheReuse: 'reusable',
    fromChecker: project.checkerName,
    toChecker: provider.checkerName,
    fromConfigPath: project.configPath,
    toConfigPath: provider.configPath,
    file: toRelativePath(context.config.rootDir, source),
    importedSpecifier: request?.specifier ?? decision.file.lexicalPath,
    resolvedFilePath: decision.file.lexicalPath,
  };
  project.references.add(provider.dtsConfigPath);
  (project.selectedDeclarationReferences ??= new Set()).add(
    provider.dtsConfigPath,
  );
  context.dependencyEdgesByKey.set(
    nativeFingerprint(['declaration-context', edge]),
    edge,
  );
}

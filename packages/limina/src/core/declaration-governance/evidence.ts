import {
  hasActivePathBindingReplay,
  PathBindingReplay,
} from '#utils/path-binding';
import { createRequire } from 'node:module';
import type { DeclarationCompilationEvidence } from '../../domain/analysis/declaration-governance';
import type { NativeFileIdentity } from '../../domain/analysis/native-coverage';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { freezeOwnedNativeData } from '../../domain/analysis/native-evidence-freeze';
import { isDecodedRecord } from '../analysis-cache/record-table';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import type {
  ProjectDependencyCollection,
  ProjectDependencyRequest,
} from '../project-dependencies/contracts';
import {
  nativeFingerprint,
  observeNativeFileIdentity,
  withNativeFingerprintRecords,
} from '../typescript-semantic/native-file-identity';

const requireFromLimina = createRequire(import.meta.url);
const noResolveExcludedChannels = new Set([
  'module',
  'implicit',
  'path-directive',
]);

export function nativeDeclarationObservations(
  snapshot: NativeEvidenceSnapshot,
): DeclarationCompilationEvidence['declarations'] {
  const context = snapshot.contexts[0]!;
  return snapshot.relations.flatMap((relation) =>
    relation.kind === 'declaration-consumption' &&
    relation.consumerContextId === context.id
      ? [
          {
            kind: 'consumption' as const,
            contextId: context.id,
            consumerConfig: context.inputs.config,
            file: relation.file,
            requestIds: relation.requestIds,
          },
        ]
      : [],
  );
}

const vueRequestIdCache = new WeakMap<
  object,
  { readonly identityId: string; readonly digest: string }
>();

function vueRequestId(identityId: string, item: object): string {
  if (isDecodedRecord(item)) {
    const cached = vueRequestIdCache.get(item);
    if (cached !== undefined && cached.identityId === identityId) {
      return cached.digest;
    }
    const digest = nativeFingerprint([identityId, item]);
    vueRequestIdCache.set(item, { identityId, digest });
    return digest;
  }
  return nativeFingerprint([identityId, item]);
}

export function nativeDeclarationEvidence(
  snapshot: NativeEvidenceSnapshot,
  checker = 'tsc',
): DeclarationCompilationEvidence | undefined {
  const context = snapshot.contexts[0];
  if (context?.authority.phase !== 'locked' || snapshot.contexts.length !== 1)
    return undefined;
  const resolutions = new Map(
    snapshot.resolutions.map((resolution) => [
      resolution.requestId,
      resolution,
    ]),
  );
  return freezeOwnedNativeData({
    version: 5,
    authority: {
      checker,
      adapter: 'typescript-declarations-v1',
      toolchain: context.inputs.toolchain,
      executionEntry: requireFromLimina.resolve('typescript/bin/tsc'),
    },
    sourceConfig: context.inputs.config,
    contextId: context.id,
    purpose: 'graph',
    coverageVersion: context.inputs.coverage,
    requestOrigins: snapshot.requests.map((request) => {
      const file = request.sourceFile?.lexicalPath ?? context.inputs.config;
      const resolution = resolutions.get(request.id);
      return {
        id: request.id,
        file,
        specifier: request.specifier,
        ...(isDeclarationFile(file) && {
          binding: {
            channel: request.channel,
            position:
              request.entry.kind === 'source' ? request.entry.position : -1,
            mode: request.resolutionMode,
            target: resolution?.target?.lexicalPath ?? null,
            resolutionState: resolution?.state ?? 'unavailable',
          },
        }),
      };
    }),
    declarations: nativeDeclarationObservations(snapshot),
    completeness: snapshot.run === 'completed' ? 'complete' : 'incomplete',
  });
}

export function collectDeclarationCompilationEvidence(
  collection: ProjectDependencyCollection,
  request: ProjectDependencyRequest,
): DeclarationCompilationEvidence | undefined {
  if (
    collection.nativeEvidence !== undefined &&
    request.context.semanticAuthority.family === 'typescript'
  )
    return nativeDeclarationEvidence(
      collection.nativeEvidence,
      request.context.analysisChecker,
    );
  const index =
    request.caches?.sourceConfigCoverage ??
    request.context.workspaceSourceBoundary.sourceConfigCoverage;
  const identity = request.context.vueSemanticIdentity;
  if (identity === undefined || index === undefined) return undefined;
  const inventory = request.importAnalysis.collectCheckerRequestInventory?.({
    checkerPresets: [],
    extensions: [...request.context.extensions],
    semanticFamily: 'vue',
    vueSemanticIdentity: identity,
  });
  if (inventory === undefined) return undefined;
  const fromVue = createRequire(identity.toolchain.paths.vueTsc);
  const buildEvidence = (): DeclarationCompilationEvidence =>
    withNativeFingerprintRecords(() => {
      const requestIds = inventory.requests.map((item) =>
        vueRequestId(identity.id, item),
      );
      const targetIdentities = new Map<string, NativeFileIdentity>();
      const targetIdentity = (target: string): NativeFileIdentity => {
        const cached = targetIdentities.get(target);
        if (cached !== undefined) return cached;
        const observed = freezeOwnedNativeData(
          observeNativeFileIdentity(target, index.inputVersion),
        );
        targetIdentities.set(target, observed);
        return observed;
      };
      const declarations: DeclarationCompilationEvidence['declarations'][number][] =
        [];
      const requestOrigins: DeclarationCompilationEvidence['requestOrigins'][number][] =
        [];
      for (let index_ = 0; index_ < inventory.requests.length; index_ += 1) {
        const item = inventory.requests[index_]!;
        const requestId = requestIds[index_]!;
        requestOrigins.push({
          id: requestId,
          file: item.file,
          specifier: item.specifier,
          ...(isDeclarationFile(item.file) &&
            item.channel !== 'root' && {
              binding: {
                channel: item.channel,
                position: item.position,
                mode: item.mode,
                target: item.target,
                resolutionState: item.resolutionState,
              },
            }),
        });
        if (
          item.target === null ||
          !isDeclarationFile(item.target) ||
          item.channel === 'augmentation'
        )
          continue;
        if (
          item.environment.noResolve === true &&
          noResolveExcludedChannels.has(item.channel)
        )
          continue;
        declarations.push({
          kind: item.channel === 'root' ? 'root-input' : 'consumption',
          contextId: identity.id,
          consumerConfig: request.context.configPath,
          file: targetIdentity(item.target),
          requestIds: [requestId],
        });
      }
      return freezeOwnedNativeData({
        version: 5,
        authority: {
          checker: request.context.analysisChecker ?? 'vue-tsc',
          adapter: 'vue-declarations-v1',
          toolchain: nativeFingerprint([
            identity.toolchain.paths,
            identity.toolchain.versions,
          ]),
          executionEntry: fromVue.resolve('vue-tsc/bin/vue-tsc.js'),
        },
        sourceConfig: request.context.configPath,
        contextId: identity.id,
        purpose: 'graph',
        coverageVersion: nativeFingerprint(index),
        requestOrigins,
        completeness:
          collection.failures.length === 0 && inventory.complete
            ? 'complete'
            : 'incomplete',
        declarations,
      });
    });
  return hasActivePathBindingReplay(true)
    ? buildEvidence()
    : new PathBindingReplay({ reuseLeafBindings: true }).run(buildEvidence);
}

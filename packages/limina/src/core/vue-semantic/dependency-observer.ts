import type { VueProjectSemanticIdentity } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import type { VueQueryResults } from '../analysis-cache/vue-contracts';
import {
  applyCompilerSourceSyntax,
  encodeCompilerSourceSyntax,
  vueObservationRequest,
  vueResolutionRequest,
} from '../analysis-cache/vue-graph-facts';
import {
  isFrameworkRuntimeCandidate,
  resolveFrameworkRuntimeOccurrence,
} from '../framework-semantic/runtime-dependencies';
import type { ImportRecord } from '../import-analysis/records';
import type { ImportAnalysisContext } from '../import-analysis/types';
import {
  collectTypeScriptSourceFileImports,
  collectTypeScriptSourceTextImports,
  readTypeScriptSourceText,
} from '../import-analysis/typescript-imports';
import {
  collectFrameworkEnvironmentEntries,
  collectTypeEnvironmentEntries,
} from '../typescript-semantic/type-environment-entries';
import { collectVueCompilerSource } from './compiler-source';
import type { VueSemanticContextManager } from './context';
import {
  observeVueGraphDependency,
  type VueDependencyObservation,
} from './dependency-observation';
import { collectVueRequestInventory } from './request-inventory';
import { createVueCheckerResolution } from './resolution';

const VUE_TYPESCRIPT_EXTENSIONS = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.ts',
  '.tsx',
]);

const identityFileSets = new WeakMap<
  VueProjectSemanticIdentity,
  ReadonlySet<string>
>();

function isVueTypeScriptSource(filePath: string): boolean {
  const index = filePath.lastIndexOf('.');
  return (
    index !== -1 &&
    VUE_TYPESCRIPT_EXTENSIONS.has(filePath.slice(index).toLowerCase())
  );
}

function isIdentityRootFile(
  identity: VueProjectSemanticIdentity,
  filePath: string,
): boolean {
  let files = identityFileSets.get(identity);
  if (files === undefined) {
    files = new Set(identity.fileNames.map(normalizeAbsolutePath));
    identityFileSets.set(identity, files);
  }
  return files.has(normalizeAbsolutePath(filePath));
}

function encodeRuntimeSourceSyntax(
  manager: VueSemanticContextManager,
  identity: VueProjectSemanticIdentity,
  filePath: string,
  syntaxRecords: ImportRecord[],
): VueQueryResults['runtime-source-syntax'] {
  const compilerRecords = manager.readExistingCompilerSource(
    identity,
    filePath,
  );
  return compilerRecords === undefined
    ? { mode: 'explicit', records: syntaxRecords }
    : encodeCompilerSourceSyntax(compilerRecords, syntaxRecords);
}

function collectRuntimeSourceSyntaxRecords(
  manager: VueSemanticContextManager,
  identity: VueProjectSemanticIdentity,
  filePath: string,
): readonly ImportRecord[] | undefined {
  if (!isIdentityRootFile(identity, filePath)) return undefined;
  const syntax = manager.query({
    identity,
    kind: 'runtime-source-syntax',
    request: [filePath],
    collect: () => {
      let syntaxRecords: ImportRecord[] | undefined;
      if (manager.hasActiveContext(identity)) {
        const active = manager.acquire(identity);
        const sourceFile = active.program.getSourceFile(filePath);
        syntaxRecords =
          sourceFile === undefined
            ? collectTypeScriptSourceTextImports({
                filePath,
                sourceText: readTypeScriptSourceText(filePath),
              })
            : collectTypeScriptSourceFileImports({
                filePath,
                sourceFile,
                tsModule: active.tsModule,
              });
      } else {
        try {
          syntaxRecords = collectTypeScriptSourceTextImports({
            filePath,
            sourceText: readTypeScriptSourceText(filePath),
          });
        } catch {
          syntaxRecords = undefined;
        }
      }
      return syntaxRecords === undefined
        ? undefined
        : encodeRuntimeSourceSyntax(manager, identity, filePath, syntaxRecords);
    },
  });
  if (syntax === undefined) return undefined;
  if (syntax.mode === 'explicit') return syntax.records;
  const compilerRecords = manager.readExistingCompilerSource(
    identity,
    filePath,
  );
  return compilerRecords === undefined
    ? undefined
    : applyCompilerSourceSyntax(compilerRecords, syntax);
}

function prewarmVueRuntime(
  manager: VueSemanticContextManager,
  prepareCheckerSemanticDependencies: ImportAnalysisContext['prepareCheckerSemanticDependencies'],
  {
    fileNames,
    identity,
  }: Parameters<
    NonNullable<ImportAnalysisContext['prewarmVueRuntimeQueries']>
  >[0],
): void {
  if (!manager.hasActiveCachedContext(identity)) return;
  const active = manager.acquire(identity);
  for (const fileName of fileNames) {
    if (identity.profilesByFileName.has(normalizeAbsolutePath(fileName))) {
      prepareCheckerSemanticDependencies({
        context: {
          checkerPresets: [],
          extensions: [...identity.extensions],
          semanticFamily: 'vue',
          vueSemanticIdentity: identity,
        },
        filePath: fileName,
        includeRuntimeOnly: true,
      });
      continue;
    }
    if (
      !isVueTypeScriptSource(fileName) ||
      active.program.getSourceFile(fileName) === undefined
    )
      continue;
    const syntaxRecords =
      collectRuntimeSourceSyntaxRecords(manager, identity, fileName) ?? [];
    for (const record of syntaxRecords) {
      if (!isFrameworkRuntimeCandidate(record)) continue;
      manager.query({
        identity,
        kind: 'runtime-resolution',
        request: vueResolutionRequest(record),
        collect: () => {
          let result:
            | ReturnType<typeof resolveFrameworkRuntimeOccurrence>
            | undefined;
          try {
            result = resolveFrameworkRuntimeOccurrence({
              compiler: active.tsModule,
              compilerRequests: active.compilerRequests,
              program: active.program,
              resolve: active.resolveRuntimeModule,
              target: (resolvedModule) =>
                createVueCheckerResolution({ context: active, resolvedModule }),
              occurrence: record,
            });
          } catch {
            result = undefined;
          }
          return result;
        },
      });
    }
  }
}

type ObserveRequest = Parameters<
  NonNullable<ImportAnalysisContext['observeCheckerDependency']>
>[0];
function collectSupportFiles(
  manager: VueSemanticContextManager,
  identity: VueProjectSemanticIdentity,
): VueQueryResults['support-inputs'] {
  return (
    manager.query({
      identity,
      kind: 'support-inputs',
      request: [],
      collect: () => {
        const context = manager.acquire(identity);
        const program = context.program;
        return program.getSourceFiles().map((file) => ({
          filePath: file.fileName,
          records: collectVueCompilerSource(context, file.fileName)!,
        }));
      },
    }) ?? []
  );
}
function observeDependency(
  manager: VueSemanticContextManager,
  identity: VueProjectSemanticIdentity,
  request: ObserveRequest,
): VueDependencyObservation {
  const evidence = request.resolution;
  const target =
    evidence.semanticEvidence === undefined
      ? evidence.typeScriptResolution
      : evidence.semanticEvidence.target;
  let observed: VueDependencyObservation | undefined;
  const restored = manager.query({
    identity,
    kind: 'dependency-observation',
    request: vueObservationRequest(request.importRecord, target),
    collect: () => {
      observed = observeVueGraphDependency({
        context: manager.acquire(identity),
        importRecord: request.importRecord,
        target,
      });
      return observed.coverage === 'complete' ? observed : undefined;
    },
  });
  return restored ?? observed!;
}
function unsupported(checker: string | undefined): VueDependencyObservation {
  return {
    coverage: 'unsupported',
    reason: `The ${checker ?? 'unknown'} semantic authority has no dependency observation adapter.`,
  };
}
export function createVueDependencyObserver(
  manager: VueSemanticContextManager,
  prepareCheckerSemanticDependencies: ImportAnalysisContext['prepareCheckerSemanticDependencies'],
): Pick<
  ImportAnalysisContext,
  | 'restoreVueGraphFacts'
  | 'collectCheckerRequestInventory'
  | 'collectCheckerSourceRecords'
  | 'collectCheckerRuntimeSourceRecords'
  | 'prewarmVueRuntimeQueries'
  | 'collectCheckerSupportInputs'
  | 'observeCheckerDependency'
  | 'collectCheckerTypeEnvironmentEntries'
> {
  return {
    restoreVueGraphFacts: (identity) => manager.graphFacts(identity),
    collectCheckerRequestInventory: (request) => {
      const identity = request.vueSemanticIdentity;
      return identity === undefined || request.semanticFamily !== 'vue'
        ? undefined
        : manager.readQuery({
            identity,
            kind: 'request-inventory',
            request: [],
            collect: () =>
              collectVueRequestInventory(manager.acquire(identity)),
          });
    },
    collectCheckerSourceRecords: ({ context, filePath }) => {
      const identity = context.vueSemanticIdentity;
      return identity === undefined || context.semanticFamily !== 'vue'
        ? undefined
        : manager.readQuery({
            identity,
            kind: 'compiler-source',
            request: [filePath],
            collect: () =>
              collectVueCompilerSource(manager.acquire(identity), filePath),
          });
    },
    collectCheckerRuntimeSourceRecords: ({ context, filePath }) => {
      const identity = context.vueSemanticIdentity;
      return identity === undefined || context.semanticFamily !== 'vue'
        ? undefined
        : collectRuntimeSourceSyntaxRecords(manager, identity, filePath);
    },
    prewarmVueRuntimeQueries: (options) =>
      prewarmVueRuntime(manager, prepareCheckerSemanticDependencies, options),
    collectCheckerTypeEnvironmentEntries: (request) => {
      const identity = request.vueSemanticIdentity;
      if ([!identity, request.semanticFamily !== 'vue'].some(Boolean))
        return [];
      return (
        manager.readQuery({
          identity: identity!,
          kind: 'type-environment-entries',
          request: [],
          collect: () => {
            const context = manager.acquire(identity!);
            return [
              ...collectFrameworkEnvironmentEntries({
                compiler: context.tsModule,
                host: context.languageServiceHost as ts.ModuleResolutionHost,
                rootNames: identity!.fileNames,
                scriptNames: context.languageServiceHost.getScriptFileNames(),
              }),
              ...collectTypeEnvironmentEntries({
                compiler: context.tsModule,
                options: identity!.options,
                host: context.languageServiceHost as ts.ModuleResolutionHost,
                configPath: identity!.configPath,
              }),
            ];
          },
        }) ?? []
      );
    },
    collectCheckerSupportInputs: (context) => {
      const identity = context.vueSemanticIdentity;
      return identity === undefined || context.semanticFamily !== 'vue'
        ? []
        : collectSupportFiles(manager, identity);
    },
    observeCheckerDependency: (request) => {
      const identity = request.context.vueSemanticIdentity;
      return identity === undefined || request.context.semanticFamily !== 'vue'
        ? unsupported(request.context.semanticFamily)
        : observeDependency(manager, identity, request);
    },
  };
}

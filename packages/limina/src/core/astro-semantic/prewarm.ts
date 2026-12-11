import type { AstroSemanticProject } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import {
  isFrameworkRuntimeCandidate,
  resolveFrameworkRuntimeOccurrence,
} from '../framework-semantic/runtime-dependencies';
import type { ImportRecord } from '../import-analysis/records';
import { collectTypeScriptSourceFileImports } from '../import-analysis/typescript-imports';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import { isModuleImportRecord } from '../typescript-semantic/import-record';
import { astroRuntimeResolutionKey } from './cache';
import type {
  AstroSemanticContext,
  AstroSemanticContextManager,
} from './context';
import {
  prewarmAstroFileBase,
  prewarmAstroFileRuntime,
  prewarmAstroFileSupport,
} from './preparation';
import { createAstroCheckerResolution } from './resolution-candidate';

function isAstroPreparedComponent(filePath: string): boolean {
  return /\.(?:astro|svelte|vue)$/iu.test(filePath);
}

function isAstroRuntimeRecord(record: ImportRecord): boolean {
  return (
    isFrameworkRuntimeCandidate(record) ||
    (record.domain === 'typescript' &&
      record.kind !== 'module-augmentation' &&
      isModuleImportRecord(record))
  );
}

function prewarmRuntimeRecord(options: {
  active: AstroSemanticContext;
  manager: AstroSemanticContextManager;
  projectId: string;
  record: ImportRecord;
}): void {
  if (!isAstroRuntimeRecord(options.record)) return;
  const key = astroRuntimeResolutionKey(options.record);
  if (
    options.manager.cache.getRuntimeResolution(options.projectId, key) !==
    undefined
  )
    return;
  const reads = new EpochInputs();
  try {
    const resolved = reads.run(() =>
      resolveFrameworkRuntimeOccurrence({
        compiler: options.active.toolchain.tsModule,
        compilerRequests: options.active.compilerRequests,
        occurrence: options.record,
        program: options.active.program,
        resolve: options.active.resolveRuntimeModule,
        target: (resolvedModule) =>
          createAstroCheckerResolution({
            project: options.active.project,
            resolvedModule,
          }),
      }),
    );
    options.manager.cache.setRuntimeResolution(options.projectId, key, {
      kind: 'resolved',
      reads,
      resolutionMode: resolved.resolutionMode,
      target: resolved.target,
    });
  } catch (error) {
    options.manager.cache.setRuntimeResolution(options.projectId, key, {
      kind: 'failed',
      reads,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

function prewarmSourceFileRuntime(options: {
  active: AstroSemanticContext;
  fileName: string;
  manager: AstroSemanticContextManager;
  projectId: string;
}): void {
  const sourceFile = options.active.program.getSourceFile(options.fileName);
  if (sourceFile === undefined) return;
  const records = collectTypeScriptSourceFileImports({
    filePath: options.fileName,
    sourceFile,
    tsModule: options.active.toolchain.tsModule,
  });
  for (const record of records) {
    prewarmRuntimeRecord({
      active: options.active,
      manager: options.manager,
      projectId: options.projectId,
      record,
    });
  }
}

function prewarmTransitiveComponentBases(options: {
  active: AstroSemanticContext;
  dependencyTargets: readonly string[];
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  manager: AstroSemanticContextManager;
  project: AstroSemanticProject;
  supportInputBoundary?: WorkspaceSourceBoundary;
}): void {
  const pending = options.dependencyTargets.filter(isAstroPreparedComponent);
  const visited = new Set<string>();
  while (pending.length > 0) {
    const filePath = normalizeAbsolutePath(pending.shift()!);
    if (visited.has(filePath)) continue;
    visited.add(filePath);
    const base = prewarmAstroFileBase({
      context: options.active,
      filePath,
      manager: options.manager,
      project: options.project,
    });
    if (base === undefined) continue;
    if (options.supportInputBoundary !== undefined) {
      prewarmAstroFileSupport({
        base,
        context: options.active,
        managedOutputLookup: options.managedOutputLookup,
        manager: options.manager,
        project: options.project,
        supportInputBoundary: options.supportInputBoundary,
      });
    }
    for (const fact of base.entryFacts) {
      if (
        fact.target !== null &&
        isAstroPreparedComponent(fact.target.resolvedFileName)
      ) {
        pending.push(fact.target.resolvedFileName);
      }
    }
  }
}

export function prewarmAstroRuntimeQueries(options: {
  dependencyTargets?: readonly string[];
  fileNames?: readonly string[];
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  manager: AstroSemanticContextManager;
  project: AstroSemanticProject;
  supportInputBoundary?: WorkspaceSourceBoundary;
  supportRecords?: readonly ImportRecord[];
}): void {
  if (!options.manager.hasActiveContext(options.project)) return;
  const active = options.manager.acquire(options.project);
  if (
    options.dependencyTargets !== undefined &&
    options.dependencyTargets.length > 0
  ) {
    prewarmTransitiveComponentBases({
      active,
      dependencyTargets: options.dependencyTargets,
      managedOutputLookup: options.managedOutputLookup,
      manager: options.manager,
      project: options.project,
      supportInputBoundary: options.supportInputBoundary,
    });
  }
  const projectId = options.project.seed.id;
  if (options.fileNames !== undefined) {
    for (const fileName of options.fileNames) {
      if (isAstroPreparedComponent(fileName)) {
        const base = prewarmAstroFileRuntime({
          context: active,
          filePath: fileName,
          manager: options.manager,
          project: options.project,
        });
        if (base !== undefined && options.supportInputBoundary !== undefined) {
          prewarmAstroFileSupport({
            base,
            context: active,
            managedOutputLookup: options.managedOutputLookup,
            manager: options.manager,
            project: options.project,
            supportInputBoundary: options.supportInputBoundary,
          });
        }
        continue;
      }
      prewarmSourceFileRuntime({
        active,
        fileName,
        manager: options.manager,
        projectId,
      });
    }
  }
  if (options.supportRecords !== undefined) {
    for (const record of options.supportRecords) {
      prewarmRuntimeRecord({
        active,
        manager: options.manager,
        projectId,
        record,
      });
    }
  }
}

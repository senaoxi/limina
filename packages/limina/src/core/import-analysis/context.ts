import { AstroSemanticContextManager } from '../astro-semantic/context';
import { prewarmAstroRuntimeQueries } from '../astro-semantic/prewarm';
import { SvelteSemanticContextManager } from '../svelte-semantic/context';
import { VueSemanticContextManager } from '../vue-semantic/context';
import { createVueDependencyObserver } from '../vue-semantic/dependency-observer';
import { createModuleResolutionRequestIndex } from './request-index';
import { createResolutionProvider } from './resolution-provider';
import {
  clearOxcResolverCaches,
  createImportAnalysisCaches,
} from './resolver-caches';
import { createSourceProvider } from './source-provider';
import { discoverSupplementalTarget } from './supplemental-resolution';
import type {
  CreateImportAnalysisContextOptions,
  ImportAnalysisContext,
} from './types';

function createOwnedManager<T>(provided: T | undefined, create: () => T) {
  return provided === undefined
    ? { manager: create(), owned: true }
    : { manager: provided, owned: false };
}

function disposeOwnedManager(options: {
  manager: { dispose(): void };
  owned: boolean;
}): void {
  if (options.owned) options.manager.dispose();
}

export function createImportAnalysisContext(
  options: CreateImportAnalysisContextOptions = {},
): ImportAnalysisContext {
  const astro = createOwnedManager(
    options.astroSemanticContexts,
    () => new AstroSemanticContextManager(),
  );
  const svelte = createOwnedManager(
    options.svelteSemanticContexts,
    () => new SvelteSemanticContextManager(),
  );
  const vue = createOwnedManager(
    options.vueSemanticContexts,
    () => new VueSemanticContextManager(),
  );
  const caches = createImportAnalysisCaches();
  const requests = createModuleResolutionRequestIndex({
    caches,
    metrics: options.metrics,
  });
  const source = createSourceProvider({ caches, contextOptions: options });
  const resolution = createResolutionProvider({
    astroSemanticContexts: astro.manager,
    caches,
    metrics: options.metrics,
    requests,
    svelteSemanticContexts: svelte.manager,
    vueSemanticContexts: vue.manager,
  });
  return {
    resolveSupplementalImport: (request) => {
      options.metrics?.record({
        name: 'oxc-resolution',
        provider: 'pending-supplement',
      });
      return discoverSupplementalTarget(request);
    },
    observeSvelteNativeComponentRequests: (project, scope) =>
      svelte.manager.acquire(project).observeNativeComponentRequests(scope),
    prewarmSvelteComponents: ({ fileNames, project, scope }) => {
      try {
        svelte.manager.acquire(project).prewarmComponents(fileNames, scope);
      } catch {
        // Defer toolchain acquisition failures to prepareCheckerSemanticDependencies
        // so each file reports the classified semantic failure stage.
      }
    },
    prewarmAstroRuntimeQueries: (request) =>
      prewarmAstroRuntimeQueries({ ...request, manager: astro.manager }),
    replayAstroProgramReads: (
      project,
      rootFiles,
      callerDefaultLibraryDirectory,
    ) =>
      astro.manager.replayProgramReads(
        project,
        rootFiles,
        callerDefaultLibraryDirectory,
      ),
    clearOxcResolverCaches: () => clearOxcResolverCaches(caches),
    collectImportsFromFile: source.collectImportsFromFile,
    dispose: () => {
      disposeOwnedManager(astro);
      disposeOwnedManager(svelte);
      disposeOwnedManager(vue);
    },
    ...resolution,
    ...createVueDependencyObserver(
      vue.manager,
      resolution.prepareCheckerSemanticDependencies,
    ),
  };
}

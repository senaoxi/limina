import path from 'pathe';
import { compareDependencyEdges } from './dependency-edge-order';
import {
  createDependencyEdgeManifest,
  createManifestSections,
} from './manifest';
import { stringifyJson } from './problems';
import type { SvelteConsumerView } from './svelte-consumer-view';
import type {
  GeneratedDependencyEdge,
  GeneratedTsconfigGraphManifest,
} from './types';

interface SequencedDependencyEdge {
  readonly edge: GeneratedDependencyEdge;
  readonly originalSeq: number;
}

export function projectShadowManifestBytes(options: {
  input: Parameters<typeof createManifestSections>[0];
  edges: readonly SequencedDependencyEdge[];
  consumerView?: Readonly<Pick<SvelteConsumerView, 'bindings' | 'receipt'>>;
}): string {
  const { rootDir } = options.input;
  const dependencyEdges = [...options.edges]
    .sort(
      (left, right) =>
        compareDependencyEdges(left.edge, right.edge) ||
        left.originalSeq - right.originalSeq,
    )
    .map(({ edge }) => createDependencyEdgeManifest(edge, rootDir));
  const manifest: GeneratedTsconfigGraphManifest = {
    ...createManifestSections(options.input),
    dependencyEdges,
  };
  const view = options.consumerView;
  if (view !== undefined) {
    const { identity: receipt } = view.receipt;
    manifest.declarationBindings = Array.from(
      view.bindings.values(),
      (binding) => ({
        sourceConfig: path.relative(rootDir, binding.sourceConfig),
        sourceFile: path.relative(rootDir, binding.sourceFile),
        outputFile: path.relative(rootDir, binding.outputFile),
        mirrorFile: path.relative(rootDir, binding.mirrorFile),
        contentIdentity: binding.contentIdentity,
        receipt,
      }),
    );
  }
  return stringifyJson(manifest);
}

import { compareCodeUnits } from '#utils/collections';
import { readFile } from 'node:fs/promises';
import path from 'pathe';
import type { LiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import { createRevisionedArtifactPlan } from '../../domain/artifacts/plan';
import { removeStaleGeneratedFiles } from './artifact-ledger';
import { recordGeneratedContent, writeGeneratedJson } from './artifact-writer';
import { generatedGraphManifestVersion } from './manifest-version';
import {
  materializationLedgerRelativePath,
  readMaterializationStateSnapshot,
} from './materialization-state';
import {
  assertProducerBuildReceipt,
  type ProducerBuildReceipt,
} from './producer-receipt';
import { createSvelteDeclarationBindings } from './svelte-consumer-view';
import type { GeneratedGraphWriteContext } from './types';

const maxConcurrentMirrorReads = 32;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = Array.from<R>({ length: items.length });
  let index = 0;
  let hasFailed = false;
  const runWorker = async () => {
    while (!hasFailed) {
      const current = index++;
      if (current >= items.length) return;
      try {
        results[current] = await mapper(items[current]!);
      } catch (error) {
        hasFailed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, runWorker),
  );
  return results;
}

function isMissingEntryError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/**
Declaration publication belongs to the producer phase, before consumer reads.
*/
export async function prepareProducerDeclarationMirrors(
  receipt: ProducerBuildReceipt,
  namespace: LiminaArtifactNamespace,
  projectRootDirectory: string,
): Promise<ReturnType<typeof createRevisionedArtifactPlan>> {
  assertProducerBuildReceipt(receipt);
  const context: GeneratedGraphWriteContext = {
    rootDir: projectRootDirectory,
    changed: false,
    changes: [],
    files: new Map(),
    expectedFiles: new Set(),
  };
  const bindings = createSvelteDeclarationBindings(
    receipt,
    projectRootDirectory,
  );
  const base = await readMaterializationStateSnapshot(namespace);
  const previous = base.ownedPaths.map((file) =>
    path.join(namespace.rootDir, file),
  );
  const ledger = path.join(
    namespace.rootDir,
    materializationLedgerRelativePath,
  );
  context.expectedFiles.add(ledger);
  const bindingEntries = [...bindings];
  const bindingStatuses = await mapWithConcurrency(
    bindingEntries,
    maxConcurrentMirrorReads,
    async ([filePath, binding]): Promise<'create' | 'unchanged' | 'update'> => {
      try {
        const previousContent = await readFile(filePath, 'utf8');
        return previousContent === binding.content ? 'unchanged' : 'update';
      } catch (error) {
        if (isMissingEntryError(error)) return 'create';
        throw error;
      }
    },
  );
  for (const [index, [filePath, binding]] of bindingEntries.entries()) {
    recordGeneratedContent({
      context,
      filePath,
      content: binding.content,
      status: bindingStatuses[index]!,
    });
  }
  const preservedPaths = previous.filter(
    (filePath) =>
      !context.expectedFiles.has(filePath) &&
      !filePath.startsWith(`${namespace.rootDir}/declarations/svelte/`),
  );
  const preservedContents = await mapWithConcurrency(
    preservedPaths,
    maxConcurrentMirrorReads,
    async (filePath): Promise<string | undefined> => {
      try {
        return await readFile(filePath, 'utf8');
      } catch (error) {
        if (isMissingEntryError(error)) return undefined;
        throw error;
      }
    },
  );
  for (const [index, filePath] of preservedPaths.entries()) {
    const content = preservedContents[index];
    if (content === undefined) continue;
    recordGeneratedContent({
      context,
      filePath,
      content,
      status: 'unchanged',
    });
  }
  await removeStaleGeneratedFiles({ context, previousOwnedPaths: previous });
  await writeGeneratedJson({
    context,
    filePath: ledger,
    value: {
      version: generatedGraphManifestVersion,
      generatedBy: 'limina',
      ownedArtifacts: [...context.expectedFiles]
        .map((file) => path.relative(namespace.rootDir, file))
        .sort(compareCodeUnits),
    },
  });
  const plan = createRevisionedArtifactPlan(namespace, context.changes, {
    baseOwnedPaths: previous,
    baseRevision: base.revision,
    ownedPaths: [...context.expectedFiles],
  });
  return plan;
}

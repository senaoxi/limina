import { normalizeAbsolutePath } from '#utils/path';
import path from 'node:path';
import type ts from 'typescript';
import { createVueProjectSemanticIdentity } from '../../checker/vue-semantic-identity';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { observedCompilerSystem } from '../typescript-semantic/observed-resolution-host';
import type { PreparedTsconfigGraph } from './types';

export type VueExecutionReceipts = ReadonlyMap<string, EpochInputs>;

const receipts = new WeakMap<PreparedTsconfigGraph, VueExecutionReceipts>();

export function retainVueExecutionReceipts(
  graph: PreparedTsconfigGraph,
  inputs: VueExecutionReceipts,
): void {
  receipts.set(graph, inputs);
}

export function generatedVueExecutionInputs(
  graph: PreparedTsconfigGraph,
  generatedConfig: string,
): EpochInputs {
  const inputs = receipts.get(graph)?.get(generatedConfig);
  if (inputs === undefined)
    throw new Error(`Vue execution inputs are unavailable: ${generatedConfig}`);
  return inputs;
}

export function peekGeneratedVueExecutionInputs(
  graph: PreparedTsconfigGraph,
  generatedConfig: string,
): EpochInputs | undefined {
  return receipts.get(graph)?.get(generatedConfig);
}

export function readVueExecutionLeaf(
  target: {
    sourceConfig: string;
    generatedConfig: string;
    executionRoot?: string;
  },
  files: ReadonlyMap<string, string>,
): ReturnType<typeof createVueProjectSemanticIdentity> & {
  inputs: EpochInputs;
} {
  const inputs = new EpochInputs();
  const leaf = inputs.collect(() =>
    createVueProjectSemanticIdentity({
      configPath: target.generatedConfig,
      projectRootDir: target.executionRoot ?? path.dirname(target.sourceConfig),
      virtualFiles: files,
      wrapSystem: (overlay, toolchain): ts.System => {
        const observed = observedCompilerSystem(
          toolchain.tsModule,
          target.generatedConfig,
          overlay,
        );
        return {
          ...observed,
          readFile: (file, encoding) =>
            files.has(normalizeAbsolutePath(file))
              ? overlay.readFile(file, encoding)
              : observed.readFile(file, encoding),
          fileExists: (file) =>
            files.has(normalizeAbsolutePath(file)) || observed.fileExists(file),
        };
      },
    }),
  );
  return { ...leaf, inputs };
}

import type { DeclarationCandidateObservation } from '../declaration-governance/candidate';
import { DeclarationObservationUnavailable } from '../declaration-governance/candidate';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import type { GeneratedDependencyEdge } from './types';

interface ReferenceInput {
  file: string;
  provider: string;
}

/** Obligations are admitted separately. Every emitted implementation relation
 * must additionally work at the compiler's lexical reference-map boundary. */
export function implementationReferenceInputs(
  edges: readonly GeneratedDependencyEdge[],
): Map<string, ReferenceInput[]> {
  const inputs = new Map<string, ReferenceInput[]>();
  const seenByConfig = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (
      edge.kind !== 'declaration-provider' ||
      isDeclarationFile(edge.resolvedFilePath)
    )
      continue;
    let entries = inputs.get(edge.fromConfigPath);
    let seen = seenByConfig.get(edge.fromConfigPath);
    if (entries === undefined || seen === undefined) {
      entries = [];
      seen = new Set<string>();
      inputs.set(edge.fromConfigPath, entries);
      seenByConfig.set(edge.fromConfigPath, seen);
    }
    const key = `${edge.resolvedFilePath}\0${edge.toConfigPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      file: edge.resolvedFilePath,
      provider: edge.toConfigPath,
    });
  }
  return inputs;
}

export function validateImplementationMappings(
  inputs: readonly ReferenceInput[],
  closure: readonly { sourceConfig: string; generatedConfig: string }[],
  observation: DeclarationCandidateObservation,
): void {
  if (inputs.length === 0) return;
  const closureBySource = new Map<
    string,
    { sourceConfig: string; generatedConfig: string }
  >();
  for (const project of closure) {
    if (!closureBySource.has(project.sourceConfig)) {
      closureBySource.set(project.sourceConfig, project);
    }
  }
  const mappingByFile = new Map<
    string,
    DeclarationCandidateObservation['mappings'][number]
  >();
  for (const item of observation.mappings) {
    if (!mappingByFile.has(item.file)) {
      mappingByFile.set(item.file, item);
    }
  }
  for (const input of inputs) {
    const provider = closureBySource.get(input.provider);
    const mapping = mappingByFile.get(input.file);
    if (
      !provider ||
      !mapping?.qualified ||
      mapping.referenceConfig !== provider.generatedConfig ||
      mapping.declarationOutput === null
    )
      throw new DeclarationObservationUnavailable(
        `Required compilation input is not covered by the compiler reference mapping: ${input.file}; provider: ${input.provider}; actual reference: ${mapping?.referenceConfig ?? 'unproved'}.`,
      );
  }
}

import { normalizeAbsolutePath } from '#utils/path';
import {
  decideReferenceRequirement,
  type DeclarationReferenceRequirement,
  pendingRequirementReason,
} from '../dependency-semantics';
import type { PreparedDependencyFact } from '../framework-semantic/contracts';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import type {
  ProjectDependency,
  ProjectDependencyCollection,
  ProjectDependencyRequest,
} from './contracts';
import { createPreparedDependencyEvidence } from './evidence';
import { createProjectDependencyFailure } from './failure';
import { isNativeProjectDependencyTarget } from './source-evidence';

export { collectProjectDependencyRecord } from './direct-dependency-record';

interface CollectFactOptions {
  collection: ProjectDependencyCollection;
  fact: PreparedDependencyFact;
  request: ProjectDependencyRequest;
}

function getTargetKind(
  resolvedFilePath: string,
): ProjectDependency['targetKind'] {
  return isDeclarationFile(resolvedFilePath) ? 'declaration' : 'source';
}

function isFrameworkProjectTarget(options: {
  fact: PreparedDependencyFact;
  request: ProjectDependencyRequest;
}): boolean {
  const target = options.fact.target;
  return target !== null && isResolvedFrameworkTarget(options, target);
}

function isResolvedFrameworkTarget(
  options: {
    fact: PreparedDependencyFact;
    request: ProjectDependencyRequest;
  },
  target: NonNullable<PreparedDependencyFact['target']>,
): boolean {
  return (
    isNativeProjectDependencyTarget(target.resolvedFileName) ||
    target.resolvedBy === 'checker-source' ||
    hasFrameworkExtension(options)
  );
}

function hasFrameworkExtension(options: {
  fact: PreparedDependencyFact;
  request: ProjectDependencyRequest;
}): boolean {
  const target = options.fact.target!;
  const normalized = target.resolvedFileName.toLowerCase();
  // Vue discovery includes native JSON resources. That extension does not
  // identify a framework service script or a declaration-producing project.
  return (
    !(options.fact.framework === 'vue' && normalized.endsWith('.json')) &&
    options.request.context.extensions.some((extension) =>
      normalized.endsWith(extension.toLowerCase()),
    )
  );
}

function addMappedDependency(
  options: CollectFactOptions,
  requirement: DeclarationReferenceRequirement | null,
): void {
  const target = options.fact.target!;
  const resolvedFilePath = normalizeAbsolutePath(target.resolvedFileName);
  const dependency: ProjectDependency = {
    evidence: createPreparedDependencyEvidence(options),
    framework: options.fact.framework,
    importRecord: options.fact.importRecord,
    provenance: options.fact.provenance,
    referenceRequirement: requirement,
    resolutionMode: options.fact.resolutionMode,
    resolvedFilePath,
    targetKind: getTargetKind(resolvedFilePath),
  };
  options.collection.dependencies.push(dependency);
}

function addTargetlessFact(options: CollectFactOptions): void {
  const evidence = createPreparedDependencyEvidence(options);
  options.collection.observations.push({
    evidence,
    importRecord: options.fact.importRecord,
    resolutionMode: options.fact.resolutionMode,
    kind:
      evidence.runtime?.classification === 'resource' ? 'resource' : 'missing',
  });
}

export function collectPreparedProjectDependencyFact(
  options: CollectFactOptions,
): void {
  if (options.fact.runtimeOnly) {
    if (options.request.purpose === 'runtime-source')
      collectFactTarget(options, null);
    return;
  }
  if (isFrameworkProjectTarget(options)) collectDecidedFact(options);
  else collectFactTarget(options, null);
}
function collectDecidedFact(options: CollectFactOptions): void {
  const decision = decideReferenceRequirement({
    ...options.fact,
    requireCompilationObligation:
      options.fact.framework === 'vue' ||
      options.fact.provenance === 'compiler-request',
  });
  if (isRecordPendingFact(options, decision)) return;
  if (decision.state === 'decided') collectFactTarget(options, decision.value);
}
function isRecordPendingFact(
  options: CollectFactOptions,
  decision: ReturnType<typeof decideReferenceRequirement>,
): boolean {
  if (decision.state !== 'pending') return false;
  options.collection.failures.push(
    createProjectDependencyFailure({
      evidence: createPreparedDependencyEvidence(options),
      decision,
      importRecord: options.fact.importRecord,
      request: options.request,
      stage: 'dependency-semantics',
      reason: pendingRequirementReason(decision),
    }),
  );
  return true;
}
function collectFactTarget(
  options: CollectFactOptions,
  requirement: DeclarationReferenceRequirement | null,
): void {
  if (isFrameworkProjectTarget(options)) {
    addMappedDependency(options, requirement);
    return;
  }
  addTargetlessFact(options);
}

import type { VueProjectSemanticIdentity } from '#checkers';
import { compareCodeUnits } from '#utils/collections';
import type ts from 'typescript';
import type {
  DeclarationCandidateRequest,
  DeclarationContextDecision,
  DeclarationContextReceipt,
} from '../../domain/analysis/declaration-context';
import type { DeclarationCompilationEvidence } from '../../domain/analysis/declaration-governance';
import {
  type DeclarationCandidateInput,
  type DeclarationCandidateObservation,
  DeclarationObservationUnavailable,
} from '../declaration-governance/candidate';
import type { CandidateReferenceMap } from '../declaration-governance/native-reference-map';
import { deriveCompilerCoverage } from '../typescript-semantic/compiler-coverage';
import { observeNativeFileIdentity } from '../typescript-semantic/native-file-identity';
import { createDeclarationPackageValidator } from './declaration-package-format';
import { validateJsonInputMembership } from './json-input-membership';

export interface ConsumerDeclarationProject {
  sourceConfig: string;
  generatedConfig: string;
  parsed: ts.ParsedCommandLine;
  executionIdentity?: VueProjectSemanticIdentity;
}

interface ConsumerRequestsInput {
  candidate: DeclarationCandidateInput;
  seeds: readonly DeclarationContextDecision[];
  selected: ReadonlyMap<string, ConsumerDeclarationProject>;
  closure: readonly ConsumerDeclarationProject[];
  observation: Pick<
    DeclarationCandidateObservation,
    'mappings' | 'requests' | 'sources'
  >;
  evidence: readonly DeclarationCompilationEvidence[];
  referenceMap?: CandidateReferenceMap;
  validateFormat?: ReturnType<typeof createDeclarationPackageValidator>;
  fileKey(file: string): string;
}

/** An observation validates existing reference relationships. No request from
 * the staged compiler can contribute a new source fact or graph edge. */
export function validateConsumerDeclarationRequests(
  input: ConsumerRequestsInput,
): DeclarationContextReceipt['mappings'] {
  const { candidate, observation, fileKey } = input;
  const validateFormat =
    input.validateFormat ?? createDeclarationPackageValidator(candidate.files);
  const closureByGeneratedConfig = new Map(
    input.closure.map((project) => [project.generatedConfig, project]),
  );
  const selected = new Map(
    [...input.selected].map(([file, owner]) => [fileKey(file), owner]),
  );
  const requestsByFile = Map.groupBy(observation.requests, (request) =>
    fileKey(request.file),
  );
  const loaded = new Set(observation.sources.map(({ file }) => fileKey(file)));
  const mappings = new Map(
    observation.mappings.map((mapping) => [fileKey(mapping.file), mapping]),
  );
  const visited = new Set<string>();
  const pending = input.seeds.map((decision) => decision.file.lexicalPath);
  const governed: DeclarationContextReceipt['mappings'][number][] = [];
  const ownerRequests = new Map<
    string,
    {
      files: Set<string>;
      requests: DeclarationCandidateRequest[];
    }
  >();
  const json = new Set<string>();
  const roots = new Set(candidate.parsed.fileNames.map(fileKey));
  while (pending.length > 0) {
    const file = pending.pop()!;
    const key = fileKey(file);
    if (visited.has(key)) continue;
    visited.add(key);
    const coverage = declarationCoverage(input, file);
    const owner = selected.get(key);
    const requests = requestsByFile.get(key) ?? [];
    if (coverage.members.length > 0) {
      input.referenceMap?.assertOrderingQualified(file);
      if (
        owner === undefined ||
        coverage.members.every(
          (member) => member.configId !== owner.sourceConfig,
        )
      )
        throw unavailable(
          input,
          file,
          'Selected declaration provider is outside the staged reference closure',
        );
      const mapping = mappings.get(key);
      if (
        !mapping?.qualified ||
        (mapping.referenceConfig ?? candidate.generatedConfig) !==
          owner.generatedConfig ||
        owner.parsed.fileNames.every((member) => fileKey(member) !== key)
      )
        throw unavailable(
          input,
          file,
          `Cannot prove selected declaration mapping to ${owner.sourceConfig}`,
        );
      governed.push({
        file,
        sourceConfig: owner.sourceConfig,
        referenceConfig: owner.generatedConfig,
        loaded: true,
      });
      const entry = ownerRequests.get(owner.sourceConfig) ?? {
        files: new Set<string>(),
        requests: [],
      };
      entry.files.add(key);
      entry.requests.push(...requests);
      ownerRequests.set(owner.sourceConfig, entry);
      if (owner.generatedConfig !== candidate.generatedConfig)
        for (const request of requests)
          validateRequestRedirect(input, request, owner.generatedConfig);
    }
    if (!loaded.has(key))
      throw unavailable(
        input,
        file,
        'Declaration was not loaded for this consumer',
      );
    for (const request of requests) {
      const effect = request.inputEffect;
      if (effect === 'none') continue;
      if (effect === undefined || effect === 'unavailable')
        throw unavailable(
          input,
          file,
          `Unproved declaration request input effect: ${request.specifier}`,
        );
      const target = requiredTarget(
        input,
        request,
        request.referencedPathInput ?? request.target,
      );
      if (effect === 'declaration') pending.push(target);
      else if (effect === 'json-membership') json.add(target);
      else {
        const targetKey = fileKey(target);
        if (!roots.has(targetKey))
          validateImplementation(
            input,
            target,
            mappings.get(targetKey),
            validateFormat,
            closureByGeneratedConfig,
          );
      }
    }
  }
  const evidenceByKey =
    ownerRequests.size > 0
      ? indexEvidenceBySourceAndChecker(input.evidence)
      : undefined;
  for (const [sourceConfig, { files, requests }] of ownerRequests)
    validateSelectedDeclarationRequests(
      { sourceConfig, checker: candidate.checker, requests },
      files,
      evidenceByKey!,
      fileKey,
    );
  validateJsonInputMembership(
    json,
    candidate.parsed.fileNames,
    candidate.generatedConfig,
    fileKey,
  );
  return governed;
}

function requiredTarget(
  input: ConsumerRequestsInput,
  request: DeclarationCandidateRequest,
  target: string | null,
): string {
  if (target === null)
    throw unavailable(
      input,
      request.file,
      `Missing declaration request target: ${request.specifier}`,
    );
  return target;
}

function declarationCoverage(input: ConsumerRequestsInput, file: string) {
  const { coverage } = input.candidate;
  const identity = observeNativeFileIdentity(file, coverage.inputVersion);
  const proof = deriveCompilerCoverage(coverage, identity, input.fileKey);
  if (proof.completeness !== 'complete')
    throw unavailable(input, file, 'Declaration Coverage is incomplete');
  return proof;
}

function validateRequestRedirect(
  input: ConsumerRequestsInput,
  request: DeclarationCandidateRequest,
  expected: string,
): void {
  if (
    request.resolutionState === 'ambient' &&
    (request.channel === 'module' || request.channel === 'augmentation')
  ) {
    if (
      request.target !== null ||
      request.redirects.some((value) => value !== expected)
    )
      throw unavailable(
        input,
        request.file,
        `Conflicting ambient declaration context: ${request.specifier}`,
      );
    return;
  }
  if (
    request.resolutionState !== 'suppressed' &&
    ['module', 'augmentation', 'type-directive'].includes(request.channel) &&
    !request.redirects.includes(expected)
  )
    throw unavailable(
      input,
      request.file,
      `Declaration request did not use the selected reference: ${request.specifier}`,
    );
}

function validateImplementation(
  input: ConsumerRequestsInput,
  file: string,
  mapping: DeclarationCandidateObservation['mappings'][number] | undefined,
  validateFormat: ReturnType<typeof createDeclarationPackageValidator>,
  closureByGeneratedConfig: ReadonlyMap<string, ConsumerDeclarationProject>,
): void {
  const { candidate, fileKey } = input;
  const proof = declarationCoverage(input, file);
  input.referenceMap?.assertOrderingQualified(file);
  const provider =
    mapping?.referenceConfig == null
      ? undefined
      : closureByGeneratedConfig.get(mapping.referenceConfig);
  if (
    provider === undefined ||
    !mapping?.qualified ||
    mapping.declarationOutput === null ||
    proof.members.every(
      (member) => member.configId !== provider.sourceConfig,
    ) ||
    (proof.members.length !== 1 &&
      candidate.referenceInputs?.some(
        (existing) => fileKey(existing) === fileKey(file),
      ) !== true)
  )
    throw unavailable(
      input,
      file,
      'Unproved necessary compilation relation from declaration consumer',
    );
  if (provider.parsed.options.emitDeclarationOnly)
    validateFormat(provider, file, mapping.declarationOutput);
}

function unavailable(
  input: ConsumerRequestsInput,
  file: string,
  reason: string,
) {
  return new DeclarationObservationUnavailable(
    `${reason}: ${file}; consumer: ${input.candidate.generatedConfig}.`,
  );
}

type RequestOrigin = DeclarationCompilationEvidence['requestOrigins'][number];

function indexEvidenceBySourceAndChecker(
  evidence: readonly DeclarationCompilationEvidence[],
): ReadonlyMap<string, DeclarationCompilationEvidence> {
  const indexed = new Map<string, DeclarationCompilationEvidence>();
  for (const item of evidence) {
    const key = `${item.sourceConfig}\0${item.authority.checker}`;
    if (!indexed.has(key)) indexed.set(key, item);
  }
  return indexed;
}

/**
 * Compare direct requests issued under the selected compilation context.
 */
function validateSelectedDeclarationRequests(
  selection: {
    sourceConfig: string;
    checker: string;
    requests: readonly DeclarationCandidateRequest[];
  },
  files: ReadonlySet<string>,
  evidenceByKey: ReadonlyMap<string, DeclarationCompilationEvidence>,
  fileKey: (file: string) => string,
): void {
  const source = evidenceByKey.get(
    `${selection.sourceConfig}\0${selection.checker}`,
  );
  if (!source || source.completeness !== 'complete')
    throw new DeclarationObservationUnavailable(
      `Missing selected declaration request inventory: ${selection.sourceConfig}`,
    );
  const signature = (
    file: string,
    specifier: string,
    binding: NonNullable<RequestOrigin['binding']>,
  ) =>
    JSON.stringify([
      fileKey(file),
      specifier,
      binding.position,
      binding.channel,
      binding.mode,
      binding.resolutionState,
      binding.target === null ? null : fileKey(binding.target),
    ]);
  const expected = source.requestOrigins
    .flatMap((item) =>
      item.binding && files.has(fileKey(item.file))
        ? [signature(item.file, item.specifier, item.binding)]
        : [],
    )
    .sort(compareCodeUnits);
  const observed = selection.requests
    .filter((item) => item.channel !== 'root' && files.has(fileKey(item.file)))
    .map((item) =>
      signature(
        item.file,
        item.specifier,
        item.referencedPathInput === undefined
          ? item
          : {
              ...item,
              target: item.referencedPathInput,
              resolutionState: 'resolved',
            },
      ),
    )
    .sort(compareCodeUnits);
  if (
    expected.length !== observed.length ||
    expected.some((item, index) => item !== observed[index])
  )
    throw new DeclarationObservationUnavailable(
      `Generated declaration requests differ from their selected source context: ${selection.sourceConfig}`,
    );
}

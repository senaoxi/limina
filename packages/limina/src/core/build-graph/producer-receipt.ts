import { isBuildCapablePreset } from '#checkers';
import {
  observeAnalysisRead,
  readAnalysisFileDigest,
} from '#utils/analysis-input';
import { configFileStamp } from '#utils/config-file-stamp';
import { digestCheckInput, digestFile } from '#utils/file-digest';
import { normalizeAbsolutePath } from '#utils/path';
import { typeScriptBomText } from '#utils/typescript-bom';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'pathe';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import {
  pathBinding,
  PathBindingReplay,
} from '../analysis-cache/directory-fingerprint';
import { EpochInputReplay } from '../analysis-cache/epoch-inputs';
import {
  getRemoteGraphExecutionInputData,
  graphExecutionInputScope,
} from '../analysis-cache/execution-inputs';
import type { AnalysisInputs } from '../analysis-cache/inputs';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import { canProject } from '../analysis-cache/resident-projection';
import { vueExecutionInputs } from '../analysis-cache/vue-execution-inputs';
import { observeWork } from '../analysis-profile';
import { traceProgramCreation } from '../incremental-program';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { reserveProgram } from '../typescript-semantic/program-budget';
import { parseTypeScriptProjectConfig } from '../typescript-semantic/project-references';
import { observeNativeReferenceMapping } from '../typescript-semantic/reference-redirect';
import { withVirtualResolutionFiles } from '../typescript-semantic/virtual-resolution-host';
import {
  hasVueCandidatePlugins,
  observeVueProducerOutputMappings,
} from '../vue-semantic/declaration-candidate';
import { copyGeneratedFiles } from './artifact-writer';
import { governedSourceConfig } from './governed-sources';
import type { PreparedTsconfigGraph, ProducerBuildPlan } from './types';
import { generatedVueExecutionInputs } from './vue-execution-receipt';

export interface ProducerDeclaration {
  checker: string;
  sourceConfig: string;
  generatedConfig: string;
  sourceFile: string;
  outputFile: string;
  content: string;
  contentIdentity: string;
}

export type ProducerOutputMapping = Omit<
  ProducerDeclaration,
  'content' | 'contentIdentity'
>;

export interface ProducerBuildInputs {
  readonly semantics: string;
  readonly ownership: string;
  readonly sourceConfigClosures: string;
  readonly inputs: ReadonlyMap<string, string>;
}

/**
Invocation-local evidence; a persisted manifest cannot mint this receipt.
*/
export interface ProducerBuildReceipt extends ProducerBuildInputs {
  readonly identity: string;
  readonly plan: ProducerBuildPlan;
  readonly declarations: readonly ProducerDeclaration[];
}

const issued = new WeakMap<ProducerBuildReceipt, string>();
const inputStamps = new WeakMap<
  ReadonlyMap<string, string>,
  Map<string, string>
>();
const declarationStamps = new WeakMap<ProducerDeclaration, string>();
const declarationDigests = new WeakMap<ProducerDeclaration, string>();
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

export function isIssuedProducerDeclaration(
  declaration: ProducerDeclaration,
): boolean {
  return declarationDigests.has(declaration);
}

function assertFileDigest(
  file: string,
  expected: string,
  stamp: string | undefined,
  errorMessage: string,
): void {
  if (stamp !== undefined && configFileStamp(file) === stamp) {
    observeAnalysisRead({
      path: file,
      descriptor: { kind: 'file-digest', path: file },
      key: JSON.stringify(['file-digest', file]),
      configStamp: stamp,
      value: expected,
      read: () => digestFile(file).hash,
    });
    return;
  }
  if (readAnalysisFileDigest(file) !== expected) throw new Error(errorMessage);
}

export function producerSemantics(graph: PreparedTsconfigGraph): string {
  const units = graph.governedSources
    .values()
    .flatMap((group) => group.values())
    .filter((unit) => isBuildCapablePreset(unit.primaryCheckerName))
    .toArray()
    .sort((a, b) => a.configPath.localeCompare(b.configPath));
  const outgoing = Map.groupBy(
    graph.dependencyEdges,
    (edge) => edge.fromConfigPath,
  );
  const contexts = graph.dependencyAnalysis?.declarationContexts;
  const decisions =
    contexts === undefined
      ? undefined
      : Map.groupBy(contexts, (decision) => decision.consumerConfig);
  return nativeFingerprint(
    units.map((unit) => {
      const generated = graph.sourceToDts
        .get(unit.primaryCheckerName)
        ?.get(unit.configPath);
      const declarations =
        decisions === undefined
          ? undefined
          : (decisions.get(unit.configPath) ?? []);
      return {
        config: unit.configPath,
        checker: unit.primaryCheckerName,
        authority: unit.semanticAuthority,
        roots: unit.ownedFileNames,
        declarations: declarations
          ?.map((decision) =>
            nativeFingerprint({
              kind: decision.kind,
              file: decision.file.lexicalPath,
              selection: decision.selection,
              owners: decision.coverage.members
                .map((member) => member.configId)
                .sort((a, b) => a.localeCompare(b)),
            }),
          )
          .sort((a, b) => a.localeCompare(b)),
        generated,
        configContent:
          generated === undefined ? null : graph.generatedFiles.get(generated),
        toolchain:
          unit.context.vueSemanticIdentity?.toolchain.paths ??
          getRemoteGraphExecutionInputData(graph)?.vueBySourceConfig.get(
            unit.configPath,
          )?.toolchainPaths,
        outgoing: outgoing.get(unit.configPath) ?? [],
      };
    }),
  );
}

function ownershipIdentity(graph: PreparedTsconfigGraph): string {
  return nativeFingerprint(
    graph.governedSources
      .values()
      .flatMap((units) => units.values())
      .map((unit) => [
        unit.configPath,
        unit.primaryCheckerName,
        unit.semanticAuthority,
        unit.packageRootDir,
        unit.ownedFileNames,
        ...(unit.frameworkPromotion === undefined
          ? []
          : [unit.frameworkPromotion.checker]),
      ])
      .toArray()
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
}

function sourceConfigClosureIdentity(graph: PreparedTsconfigGraph): string {
  const units = graph.governedSources
    .values()
    .flatMap((units) => units.values())
    .toArray()
    .sort(
      (a, b) =>
        a.configPath.localeCompare(b.configPath) ||
        a.primaryCheckerName.localeCompare(b.primaryCheckerName),
    );
  const bindings = new PathBindingReplay({ reuseLeafBindings: true });
  return bindings.run(() =>
    nativeFingerprint(
      units.map((unit) => ({
        configPath: unit.configPath,
        checker: unit.primaryCheckerName,
        closure: governedSourceConfig(unit).configClosure.map(
          ({ filePath, contentHash }) => [
            filePath,
            contentHash,
            pathBinding(filePath),
          ],
        ),
      })),
    ),
  );
}

export function captureProducerBuildInputs(
  plan: ProducerBuildPlan,
  analysisInputs?: AnalysisInputs,
  options?: { readonly retainInputDigests: boolean },
): ProducerBuildInputs {
  const readDigest = options?.retainInputDigests
    ? digestCheckInput
    : digestFile;
  const inputs = new Map<string, string>();
  const stamps = new Map<string, string>();
  const recordObservedDigest = (
    file: string,
    digest: string,
    stamp: string | undefined,
  ) => {
    observeAnalysisRead({
      path: file,
      descriptor: { kind: 'file-digest', path: file },
      key: JSON.stringify(['file-digest', file]),
      configStamp: stamp,
      value: digest,
      read: () => digestFile(file).hash,
    });
  };
  const captureInput = (file: string, knownBefore?: string) => {
    if (inputs.has(file)) return;
    const before = knownBefore ?? configFileStamp(file);
    const verified =
      before === undefined
        ? undefined
        : analysisInputs?.verifiedDigest(file, before);
    if (verified !== undefined) {
      recordObservedDigest(file, verified, before);
      inputs.set(file, verified);
      stamps.set(file, before!);
      return;
    }
    const digest = readDigest(file).hash;
    const stamp =
      before !== undefined && before === configFileStamp(file)
        ? before
        : undefined;
    recordObservedDigest(file, digest, stamp);
    inputs.set(file, digest);
    if (stamp !== undefined) stamps.set(file, stamp);
  };
  const producers = plan.governedSources
    .values()
    .flatMap((units) => units.values())
    .filter((unit) => isBuildCapablePreset(unit.primaryCheckerName))
    .toArray();
  const configs = new Set(producers.map((unit) => unit.configPath));
  const remoteData = getRemoteGraphExecutionInputData(plan);
  const scope = graphExecutionInputScope(plan, configs, new Set<string>());
  const observed = new Set(scope.paths);
  for (const unit of producers) {
    const generated = plan.sourceToDts
      .get(unit.primaryCheckerName)
      ?.get(unit.configPath);
    if (generated !== undefined && unit.primaryCheckerName === 'vue-tsc') {
      if (remoteData === undefined) {
        generatedVueExecutionInputs(plan, generated).appendPathsTo(observed);
      } else {
        const vuePaths =
          remoteData.byGeneratedConfig.get(generated)?.vuePaths ?? [];
        for (const file of vuePaths) {
          observed.add(file);
        }
      }
    }
    if (unit.semanticAuthority.family !== 'vue') continue;
    if (remoteData === undefined) {
      const vueInputs = vueExecutionInputs(unit.context.vueSemanticIdentity);
      for (const file of vueInputs.paths) observed.add(file);
    } else {
      const inputPaths =
        remoteData.vueBySourceConfig.get(unit.configPath)?.inputPaths ?? [];
      for (const file of inputPaths) {
        observed.add(file);
      }
    }
  }
  const outputs = new Set(
    plan.declarationOutputs?.map((entry) => entry.outputFile),
  );
  // Retain actual compiler input contents, including external declarations.
  // Generated configs are already bound by semantics; producer outputs are
  // expected to change during the build and receive their own output identity.
  for (const file of observed) {
    if (
      inputs.has(file) ||
      plan.generatedFiles.has(file) ||
      outputs.has(file) ||
      file.endsWith('.tsbuildinfo')
    )
      continue;
    const before = configFileStamp(file);
    if (before !== undefined) captureInput(file, before);
    else if (statSync(file, { throwIfNoEntry: false })?.isFile())
      captureInput(file);
  }
  const fromRuntime = createRequire(import.meta.url);
  for (const specifier of [
    'typescript',
    'typescript/bin/tsc',
    'typescript/package.json',
  ]) {
    const file = fromRuntime.resolve(specifier);
    captureInput(file);
  }
  const splitCompiler = path.join(
    path.dirname(fromRuntime.resolve('typescript')),
    '_tsc.js',
  );
  if (existsSync(splitCompiler)) captureInput(splitCompiler);
  // Include the ownership inputs too: a later consumer relation may not recolor
  // the already admitted producer closure.
  for (const units of plan.governedSources.values())
    for (const unit of units.values()) {
      const { configClosure } = governedSourceConfig(unit);
      const vueRemote = remoteData?.vueBySourceConfig.get(unit.configPath);
      const svelteClosure =
        unit.svelteSemanticProject?.configClosure ??
        remoteData?.svelteConfigClosures.get(unit.configPath) ??
        [];
      const vueClosure =
        unit.context.vueSemanticIdentity?.configClosure ??
        vueRemote?.configClosure ??
        [];
      const files = [
        unit.configPath,
        ...unit.ownedFileNames,
        ...Object.values(
          unit.context.vueSemanticIdentity?.toolchain.paths ??
            vueRemote?.toolchainPaths ??
            {},
        ),
        ...configClosure.map((entry) => entry.filePath),
        ...svelteClosure.map((entry) => entry.filePath),
        ...vueClosure.map((entry) => entry.filePath),
      ];
      for (const file of files) captureInput(file);
    }
  inputStamps.set(inputs, stamps);
  return {
    semantics: producerSemantics(plan),
    ownership: ownershipIdentity(plan),
    sourceConfigClosures: sourceConfigClosureIdentity(plan),
    inputs,
  };
}

function assertInputs(inputs: ReadonlyMap<string, string>): void {
  const stamps = inputStamps.get(inputs);
  for (const [file, identity] of inputs)
    assertFileDigest(
      file,
      identity,
      stamps?.get(file),
      `Producer build input changed: ${file}`,
    );
}

export async function observeProducerOutputMappings(
  plan: ProducerBuildPlan,
  projectRootDirectory: string,
  analysis?: NativeAnalysisCache,
): Promise<ProducerOutputMapping[]> {
  const declarations: ProducerOutputMapping[] = [];
  for (const [checker, configs] of plan.sourceToDts) {
    if (configs.size === 0) continue;
    const probe = normalizeAbsolutePath(
      path.join(projectRootDirectory, '.limina', 'producer-reference-map.json'),
    );
    const files = copyGeneratedFiles(plan.generatedFiles);
    files.set(
      probe,
      JSON.stringify({
        files: [],
        references: configs
          .values()
          .map((config) => ({ path: config }))
          .toArray(),
      }),
    );
    const parsed = parseTypeScriptProjectConfig({
      configPath: probe,
      tsModule: ts,
      virtualFiles: files,
    })!;
    const units = plan.governedSources.get(checker)!;
    const sourceInputs = configs
      .keys()
      .flatMap((source) => units.get(source)?.ownedFileNames ?? [])
      .toArray();
    const mappings =
      checker === 'vue-tsc'
        ? await observeVueProducerOutputMappings(
            {
              checker,
              sourceConfig: configs.keys().toArray()[0]!,
              generatedConfig: probe,
              executionRoot: projectRootDirectory,
              parsed,
              files,
              coverage: plan.sourceConfigCoverage!,
              configs: files
                .keys()
                .filter((file) => file.endsWith('.json'))
                .toArray(),
              referenceInputs: sourceInputs,
            },
            canProject(analysis) &&
              configs.keys().every((source) => {
                const identity = units.get(source)?.context.vueSemanticIdentity;
                return (
                  identity !== undefined && !hasVueCandidatePlugins(identity)
                );
              })
              ? {
                  analysis,
                  replay: new EpochInputReplay({ strictConfigContents: true }),
                }
              : undefined,
          )
        : (() => {
            const host = withVirtualResolutionFiles(
              ts.createCompilerHost(parsed.options),
              files,
            );
            const getSourceFile = host.getSourceFile.bind(host);
            host.getSourceFile = (
              file,
              languageVersion,
              onError,
              shouldCreateNewSourceFile,
            ) => {
              const virtual = files.get(normalizeAbsolutePath(file));
              return virtual === undefined
                ? getSourceFile(
                    file,
                    languageVersion,
                    onError,
                    shouldCreateNewSourceFile,
                  )
                : ts.createSourceFile(file, virtual, languageVersion);
            };
            const budget = reserveProgram(sourceInputs, undefined, true);
            try {
              const program = observeWork(
                currentProfile(),
                'producer-output-mapping-program-create',
                () =>
                  traceProgramCreation(
                    () => ({
                      category: 'producer-mapping',
                      config: probe,
                      sourceConfigs: configs.keys(),
                      role: 'producer-output-mapping',
                      roots: [],
                      pass: 1,
                    }),
                    () =>
                      ts.createProgram({
                        rootNames: [],
                        options: parsed.options,
                        projectReferences: parsed.projectReferences,
                        host,
                      }),
                  ),
                undefined,
                1,
              );
              return sourceInputs.map((file) => ({
                file,
                ...observeNativeReferenceMapping(program, file, ts),
              }));
            } finally {
              budget?.release();
            }
          })();
    const sourceConfigByGenerated = new Map<string, string>();
    for (const [source, generated] of configs)
      sourceConfigByGenerated.set(generated, source);
    for (const mapping of mappings) {
      if (
        /\.d\.[cm]?ts$/iu.test(mapping.file) ||
        mapping.file.endsWith('.json')
      )
        continue;
      const output = mapping.declarationOutput;
      const sourceConfig =
        mapping.referenceConfig == null
          ? undefined
          : sourceConfigByGenerated.get(mapping.referenceConfig);
      if (output == null || sourceConfig === undefined || !mapping.qualified)
        throw new Error(
          `Producer has no qualified declaration output mapping: ${mapping.file}`,
        );
      declarations.push({
        checker,
        sourceConfig,
        generatedConfig: mapping.referenceConfig!,
        sourceFile: mapping.file,
        outputFile: output,
      });
    }
  }
  return declarations;
}

function assertProducerPlan(
  plan: ProducerBuildPlan,
  baseline: ProducerBuildInputs,
): void {
  if (producerSemantics(plan) !== baseline.semantics)
    throw new Error('Producer compilation semantics changed during build.');
  if (sourceConfigClosureIdentity(plan) !== baseline.sourceConfigClosures)
    throw new Error('Producer Source Config closure changed during build.');
}

export async function issueProducerBuildReceipt(
  plan: ProducerBuildPlan,
  baseline: ProducerBuildInputs,
  projectRootDirectory: string,
): Promise<ProducerBuildReceipt> {
  assertInputs(baseline.inputs);
  assertProducerPlan(plan, baseline);
  const mappings = await observeProducerOutputMappings(
    plan,
    projectRootDirectory,
  );
  // The isolated compiler may yield to a task that replaces the live plan.
  assertProducerPlan(plan, baseline);
  if (JSON.stringify(mappings) !== JSON.stringify(plan.declarationOutputs))
    throw new Error(
      'Producer declaration output mapping changed during build.',
    );
  const declarations = Object.freeze(
    mappings.map((mapping) => {
      const before = configFileStamp(mapping.outputFile);
      const bytes = readFileSync(mapping.outputFile);
      const stamp =
        before !== undefined && before === configFileStamp(mapping.outputFile)
          ? before
          : undefined;
      const declaration = Object.freeze({
        ...mapping,
        content: typeScriptBomText(bytes) ?? bytes.toString('utf8'),
        contentIdentity: readAnalysisFileDigest(
          mapping.outputFile,
          bytes,
          stamp,
        ),
      });
      if (stamp !== undefined) declarationStamps.set(declaration, stamp);
      declarationDigests.set(declaration, hash(JSON.stringify(declaration)));
      return declaration;
    }),
  );
  assertInputs(baseline.inputs);
  const receipt: ProducerBuildReceipt = {
    ...baseline,
    plan,
    declarations,
    identity: hash(
      JSON.stringify([
        baseline.semantics,
        baseline.ownership,
        baseline.sourceConfigClosures,
        [...baseline.inputs],
        declarations.map((entry) => [
          entry.sourceConfig,
          entry.sourceFile,
          entry.outputFile,
          entry.contentIdentity,
        ]),
      ]),
    ),
  };
  issued.set(receipt, receiptIdentity(receipt));
  return receipt;
}

export function assertProducerBuildReceipt(
  receipt: ProducerBuildReceipt,
  finalGraph?: PreparedTsconfigGraph,
): void {
  if (issued.get(receipt) !== receiptIdentity(receipt))
    throw new Error('Producer receipt was not issued by this invocation.');
  if (producerSemantics(receipt.plan) !== receipt.semantics)
    throw new Error('Producer compilation semantics changed after build.');
  assertInputs(receipt.inputs);
  if (
    sourceConfigClosureIdentity(receipt.plan) !== receipt.sourceConfigClosures
  )
    throw new Error(
      'Producer Source Config closure binding changed after build.',
    );
  for (const declaration of receipt.declarations)
    assertFileDigest(
      declaration.outputFile,
      declaration.contentIdentity,
      declarationStamps.get(declaration),
      `Producer declaration changed after build: ${declaration.outputFile}`,
    );
  if (
    finalGraph !== undefined &&
    ownershipIdentity(finalGraph) !== receipt.ownership
  )
    throw new Error(
      'Final reference graph changes frozen checker ownership or semantic authority.',
    );
  if (
    finalGraph !== undefined &&
    sourceConfigClosureIdentity(finalGraph) !== receipt.sourceConfigClosures
  )
    throw new Error(
      'Final reference graph changes the frozen Source Config closure.',
    );
  if (
    finalGraph !== undefined &&
    producerSemantics(finalGraph) !== receipt.semantics
  )
    throw new Error(
      'Final reference graph changes the already built producer compilation semantics.',
    );
}

function declarationIdentity(declaration: ProducerDeclaration): string {
  const cached = declarationDigests.get(declaration);
  return cached !== undefined && Object.isFrozen(declaration)
    ? cached
    : hash(JSON.stringify(declaration));
}

function receiptIdentity(receipt: ProducerBuildReceipt): string {
  return hash(
    JSON.stringify([
      receipt.identity,
      receipt.semantics,
      receipt.ownership,
      receipt.sourceConfigClosures,
      [...receipt.inputs],
      receipt.declarations.map(declarationIdentity),
    ]),
  );
}

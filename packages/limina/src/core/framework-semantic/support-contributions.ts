import type ts from 'typescript';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { decideReferenceRequirement } from '../dependency-semantics';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import { isTypeScriptSemanticSource } from '../project-dependencies/source-evidence';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import { compilerPathPolicy } from '../typescript-semantic/compiler-path-key';
import { isDependencyContributionInput } from '../typescript-semantic/contribution-inputs';
import {
  type DeclarationClosure,
  type DeclarationEntry,
  projectDeclarationClosure,
} from '../typescript-semantic/declaration-closure';
import { createImportRecordIdentity } from '../typescript-semantic/import-record';
import { observeProjectReferenceRedirect } from '../typescript-semantic/reference-redirect';
import { requestEligibility } from '../typescript-semantic/request-eligibility';
import {
  getResolutionOrigin,
  resolveTypeWithOrigin,
} from '../typescript-semantic/resolution-origin';
import {
  collectFrameworkEnvironmentEntries,
  collectTypeEnvironmentEntries,
} from '../typescript-semantic/type-environment-entries';
import type {
  FrameworkSemanticKind,
  PreparedDependencyFact,
} from './contracts';
import {
  enumerateGeneratedSemanticDependencies,
  type GeneratedSemanticDependency,
} from './generated-dependencies';
import {
  createPreparedFact,
  type ResolvedFrameworkCandidate,
} from './prepared-type-evidence';

export interface SupportContributionObserver {
  onEnvironmentEntries?(
    entries: readonly DeclarationEntry[],
    reads: EpochInputs,
    noResolve: boolean | undefined,
  ): void;
  onSupportFile?(
    file: string,
    entry: {
      existsInProgram: boolean;
      facts?: PreparedDependencyFact[];
      isNonRootPhysicalTs: boolean;
      reads: EpochInputs;
    },
  ): void;
}

export interface CachedSupportFileContribution {
  readonly existsInProgram: boolean;
  readonly facts?: PreparedDependencyFact[];
  readonly isNonRootPhysicalTs: boolean;
  readonly reads: EpochInputs;
}

interface SupportOptions {
  cachedEnvironment?: {
    readonly entries: readonly DeclarationEntry[];
    readonly reads: EpochInputs;
  };
  cachedSupportFile?: (
    file: string,
  ) => CachedSupportFileContribution | undefined;
  configPath: string;
  entryFacts: readonly PreparedDependencyFact[];
  boundary: WorkspaceSourceBoundary;
  checkerName: string;
  framework: FrameworkSemanticKind;
  identity: string;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  observer?: SupportContributionObserver;
  program: ts.Program;
  rootNames: readonly string[];
  tsModule: typeof ts;
  resolutionHost: ts.ModuleResolutionHost;
  resolve(
    candidate: ResolvedFrameworkCandidate['candidate'],
  ): Omit<ResolvedFrameworkCandidate, 'candidate'>;
}

function createSupportFileClassifier(options: SupportOptions) {
  const fileKey = compilerPathPolicy(
    options.tsModule,
    options.tsModule.createCompilerHost(options.program.getCompilerOptions()),
  ).key;
  const rootKeySet = new Set(options.rootNames.map(fileKey));
  const compilerOptions = options.program.getCompilerOptions();
  const isNonRootPhysical = (file: ts.SourceFile): boolean =>
    !rootKeySet.has(fileKey(file.fileName)) &&
    isTypeScriptSemanticSource(file.fileName) &&
    // Generated files need their adapter's source mapping, never a guessed owner.
    options.tsModule.sys.fileExists(file.fileName);
  const isContributionInput = (fileName: string): boolean =>
    isDependencyContributionInput(
      {
        configPath: '',
        fileNames: options.rootNames,
        options: compilerOptions,
        workspaceSourceBoundary: options.boundary,
      },
      fileName,
      fileKey,
    );
  return { isContributionInput, isNonRootPhysical };
}

function sourceModuleFact(
  options: SupportOptions,
  dependency: GeneratedSemanticDependency,
): PreparedDependencyFact | undefined {
  if (dependency.literal === null) return undefined;
  const candidate: ResolvedFrameworkCandidate['candidate'] = {
    containingSourceFile: dependency.sourceFile,
    literal: dependency.literal,
    framework: options.framework,
    identityId: options.identity,
    provenance: 'direct-source',
    semanticSpecifier: dependency.record.specifier,
    sourceRecord: dependency.record,
  };
  const resolved = { candidate, ...options.resolve(candidate) };
  return createPreparedFact({
    ...options,
    resolved,
    managedOutputLookup: options.managedOutputLookup,
  });
}

function directiveTarget(
  options: SupportOptions,
  dependency: GeneratedSemanticDependency,
): PreparedDependencyFact['target'] {
  const record = dependency.record;
  if (record.kind === 'triple-slash-path')
    return pathTarget(options, dependency);
  return record.kind === 'triple-slash-types'
    ? typeTarget(options, dependency)
    : null;
}
function typeTarget(
  options: SupportOptions,
  dependency: GeneratedSemanticDependency,
): PreparedDependencyFact['target'] {
  const record = dependency.record;
  const target = resolveTypeWithOrigin(
    options.tsModule,
    record.specifier,
    record.filePath,
    options.program.getCompilerOptions(),
    options.resolutionHost,
    undefined,
    undefined,
    directiveMode(dependency),
  ).resolvedTypeReferenceDirective;
  return target?.resolvedFileName
    ? {
        resolvedFileName: target.resolvedFileName,
        resolvedBy: 'typescript',
        isExternalLibraryImport: target.isExternalLibraryImport === true,
        resolutionOrigin: getResolutionOrigin(target),
      }
    : null;
}
function pathTarget(
  options: SupportOptions,
  dependency: GeneratedSemanticDependency,
): PreparedDependencyFact['target'] {
  const record = dependency.record;
  const target = options.tsModule.resolveTripleslashReference(
    record.specifier,
    record.filePath,
  );
  return options.resolutionHost.fileExists(target)
    ? {
        resolvedFileName: target,
        resolvedBy: 'typescript',
        isExternalLibraryImport: false,
        resolutionOrigin: {
          version: 1,
          compiler: options.tsModule.version,
          route: 'local',
          target,
        },
      }
    : null;
}
function directiveMode(
  dependency: GeneratedSemanticDependency,
): ts.ResolutionMode {
  const directive = dependency.sourceFile.typeReferenceDirectives.find(
    (item) => item.fileName === dependency.record.specifier,
  );
  return directive?.resolutionMode ?? dependency.sourceFile.impliedNodeFormat;
}
function compilerInputFact(
  options: SupportOptions,
  dependency: GeneratedSemanticDependency,
): PreparedDependencyFact | undefined {
  const target = directiveTarget(options, dependency);
  if (
    !['triple-slash-path', 'triple-slash-types'].includes(
      dependency.record.kind,
    )
  )
    return undefined;
  return {
    framework: options.framework,
    provenance: 'direct-source',
    importRecord: dependency.record,
    semanticSpecifier: dependency.record.specifier,
    resolutionMode: String(dependency.sourceFile.impliedNodeFormat),
    target,
    redirect:
      target === null
        ? undefined
        : observeProjectReferenceRedirect(
            options.program,
            target.resolvedFileName,
            options.tsModule,
          ),
  };
}

function contributionFact(
  options: SupportOptions,
  dependency: GeneratedSemanticDependency,
): PreparedDependencyFact | undefined {
  const fact =
    dependency.literal === null
      ? compilerInputFact(options, dependency)
      : sourceModuleFact(options, dependency);
  return fact === undefined
    ? undefined
    : {
        ...fact,
        eligibility: requestEligibility(
          dependency.sourceFile,
          dependency.record,
          options.tsModule,
        ),
      };
}

function indexFactsByIdentity(
  facts: readonly PreparedDependencyFact[],
): Map<string, PreparedDependencyFact> {
  const byIdentity = new Map<string, PreparedDependencyFact>();
  for (const fact of facts) {
    const id = createImportRecordIdentity(fact.importRecord);
    if (!byIdentity.has(id)) byIdentity.set(id, fact);
  }
  return byIdentity;
}

// Project physical support through the shared policy.
export function collectFrameworkSupportContributions(options: SupportOptions): {
  closure: DeclarationClosure;
  facts: PreparedDependencyFact[];
} {
  const byFile = Map.groupBy(
    options.entryFacts,
    (fact) => fact.importRecord.filePath,
  );
  const factIndexByFile = new Map<
    string,
    Map<string, PreparedDependencyFact>
  >();
  const entryFiles = new Set(byFile.keys());
  const classifier = createSupportFileClassifier(options);
  const lookup = (file: string): PreparedDependencyFact[] => {
    const cached = byFile.get(file);
    if (cached) return cached;
    const precomputed = options.cachedSupportFile?.(file);
    if (precomputed !== undefined) {
      if (!precomputed.existsInProgram) {
        precomputed.reads.publish();
        byFile.set(file, []);
        return [];
      }
      const isSupport =
        precomputed.isNonRootPhysicalTs && classifier.isContributionInput(file);
      if (!isSupport) {
        precomputed.reads.publish();
        byFile.set(file, []);
        return [];
      }
      if (precomputed.facts !== undefined) {
        precomputed.reads.publish();
        byFile.set(file, precomputed.facts);
        return precomputed.facts;
      }
    }
    const reads =
      options.observer === undefined ? undefined : new EpochInputs();
    const collect = (): PreparedDependencyFact[] => {
      const source = options.program.getSourceFile(file);
      const isNonRootPhysicalTs =
        source !== undefined && classifier.isNonRootPhysical(source);
      const isSupport =
        isNonRootPhysicalTs && classifier.isContributionInput(source.fileName);
      const facts = isSupport
        ? enumerateGeneratedSemanticDependencies({
            generatedFilePath: file,
            sourceFile: source,
            tsModule: options.tsModule,
          }).flatMap(
            (dependency) => contributionFact(options, dependency) ?? [],
          )
        : [];
      if (reads !== undefined)
        options.observer?.onSupportFile?.(file, {
          existsInProgram: source !== undefined,
          facts: isSupport ? facts : undefined,
          isNonRootPhysicalTs,
          reads,
        });
      return facts;
    };
    const facts = reads === undefined ? collect() : reads.collect(collect);
    byFile.set(file, facts);
    return facts;
  };
  const lookupFact = (
    file: string,
    record: PreparedDependencyFact['importRecord'],
  ): PreparedDependencyFact => {
    let index = factIndexByFile.get(file);
    if (index === undefined) {
      index = indexFactsByIdentity(lookup(file));
      factIndexByFile.set(file, index);
    }
    return index.get(createImportRecordIdentity(record))!;
  };
  let environmentEntries: readonly DeclarationEntry[];
  if (options.cachedEnvironment === undefined) {
    const environmentReads =
      options.observer === undefined ? undefined : new EpochInputs();
    const collectEnvironment = (): DeclarationEntry[] => [
      ...collectFrameworkEnvironmentEntries({
        compiler: options.tsModule,
        host: options.resolutionHost,
        rootNames: options.rootNames,
        scriptNames: options.program.getRootFileNames(),
      }),
      ...collectTypeEnvironmentEntries({
        compiler: options.tsModule,
        options: options.program.getCompilerOptions(),
        host: options.resolutionHost,
        configPath: options.configPath,
      }),
    ];
    environmentEntries =
      environmentReads === undefined
        ? collectEnvironment()
        : environmentReads.collect(collectEnvironment);
    if (environmentReads !== undefined)
      options.observer?.onEnvironmentEntries?.(
        environmentEntries,
        environmentReads,
        options.program.getCompilerOptions().noResolve,
      );
  } else {
    options.cachedEnvironment.reads.publish();
    environmentEntries = options.cachedEnvironment.entries;
  }
  const closure = projectDeclarationClosure({
    configPath: options.configPath,
    entries: [
      ...[...entryFiles].map((fileName) => ({
        kind: 'root' as const,
        fileName,
      })),
      ...environmentEntries,
    ],
    noResolve: options.program.getCompilerOptions().noResolve,
    boundary: options.boundary,
    managedOutputLookup: options.managedOutputLookup,
    records: (file) => {
      const hasFile =
        entryFiles.has(file) ||
        options.program.getSourceFile(file) !== undefined;
      if (!hasFile) {
        options.observer?.onSupportFile?.(file, {
          existsInProgram: false,
          isNonRootPhysicalTs: false,
          reads: new EpochInputs(),
        });
      }
      return hasFile
        ? lookup(file).map((fact) => fact.importRecord)
        : undefined;
    },
    fact: (record) => {
      const fact = lookupFact(record.filePath, record);
      const decision = decideReferenceRequirement(fact);
      return {
        ...fact,
        referenceRequirement:
          decision.state === 'decided' ? decision.value : null,
      };
    },
  });
  return {
    closure,
    facts: closure.records
      .filter((record) => !entryFiles.has(record.filePath))
      .map((record) => lookupFact(record.filePath, record)),
  };
}

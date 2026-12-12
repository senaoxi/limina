import { compareCodeUnits } from '#utils/collections';
import type ts from 'typescript';
import type { ImportRecord } from '../import-analysis/records';
import { compilerPathPolicy } from '../typescript-semantic/compiler-path-key';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import type {
  ImporterRecord,
  InputDependency,
  ProjectRecord,
  ResolutionRecord,
} from './contracts';
import { analysisHash, nativeContextId } from './identity';
import type { AnalysisInputs } from './inputs';
import { projectReferenceInputs } from './reference-inputs';

function isEnvironmentContributor(
  file: ts.SourceFile,
  tsModule: typeof ts,
): boolean {
  return (
    !tsModule.isExternalModule(file) ||
    file.statements.some((statement) => isAugmentation(statement, tsModule))
  );
}

function isAugmentation(node: ts.Node, tsModule: typeof ts): boolean {
  return (
    tsModule.isNamespaceExportDeclaration(node) ||
    isAugmentationModule(node, tsModule)
  );
}

function isAugmentationModule(node: ts.Node, tsModule: typeof ts): boolean {
  return (
    tsModule.isModuleDeclaration(node) && isModuleAugmentation(node, tsModule)
  );
}

interface SemanticStateOptions {
  project: TypeScriptSemanticProject;
  program: ts.Program;
  tsModule: typeof ts;
  inputs: AnalysisInputs;
  queries: Record<string, ResolutionRecord>;
  queriesByFile: Map<string, Set<string>>;
  environmentDependencies: InputDependency[];
}

export class SemanticState {
  readonly #referenceInputs: Map<string, string[]>;
  readonly #fileKey: (file: string) => string;
  readonly contextId: string;
  readonly environmentDependencies: InputDependency[];
  readonly projectRecord: ProjectRecord;
  readonly environmentVersion: string;
  readonly edges: Map<string, Set<string>> = new Map<string, Set<string>>();
  readonly queriesByFile: Map<string, Set<string>>;
  readonly implicitQueryIds: string[];
  readonly environmentQueryIds: string[];

  readonly options: SemanticStateOptions;
  constructor(options: SemanticStateOptions) {
    this.options = options;
    this.#fileKey = compilerPathPolicy(
      options.tsModule,
      options.tsModule.createCompilerHost(options.project.options),
    ).key;
    this.contextId = nativeContextId(options.project);
    this.#referenceInputs = projectReferenceInputs(
      options.program,
      options.tsModule,
    );
    const files = options.program.getSourceFiles();
    this.queriesByFile = options.queriesByFile;
    this.projectRecord = {
      roots: [...options.program.getRootFileNames()],
      members: files.map((file) => file.fileName),
      environment: files
        .filter((file) => isEnvironmentContributor(file, options.tsModule))
        .map((file) => file.fileName),
      references: options.project.projectReferences ?? [],
    };
    const memberKeys = new Set(this.projectRecord.members.map(this.#fileKey));
    this.implicitQueryIds = [...this.queriesByFile]
      .filter(([file]) => !memberKeys.has(this.#fileKey(file)))
      .flatMap(([, ids]) => [...ids]);
    const environmentPaths = new Set(
      this.projectRecord.environment.flatMap((file) => this.#closure(file)),
    );
    this.environmentQueryIds = [
      ...new Set([
        ...this.implicitQueryIds,
        ...[...environmentPaths].flatMap((file) => this.#queries(file)),
      ]),
    ];
    const dependencies = [
      ...options.environmentDependencies,
      ...[...environmentPaths].map((file) =>
        options.inputs.observe(file, 'content'),
      ),
      ...this.environmentQueryIds.flatMap(
        (id) => options.queries[id].dependencies,
      ),
    ];
    this.environmentDependencies = new Map(
      dependencies.map((dependency) => [dependency.inputId, dependency]),
    )
      .values()
      .toArray();
    this.environmentVersion = analysisHash(this.environmentDependencies);
    for (const [file, ids] of this.queriesByFile) this.#addEdges(file, ids);
  }

  #addEdges(file: string, ids: Set<string>): void {
    const targets = new Set<string>(this.#referenceInputs.get(file));
    for (const id of ids) this.#addTarget(targets, this.options.queries[id]);
    this.#addProvider(file, targets);
    this.edges.set(file, targets);
  }

  #addProvider(file: string, targets: Set<string>): void {
    const source = this.options.program.getSourceFile(file);
    if (source !== undefined) targets.add(source.fileName);
  }

  #addTarget(targets: Set<string>, query: ResolutionRecord): void {
    const raw = query.result as {
      resolvedModule?: { resolvedFileName: string };
      resolvedTypeReferenceDirective?: { resolvedFileName: string };
    };
    const target = raw.resolvedModule ?? raw.resolvedTypeReferenceDirective;
    if (target !== undefined) targets.add(target.resolvedFileName);
  }

  #queries(file: string): string[] {
    return [...(this.queriesByFile.get(file) ?? [])];
  }

  #membership(file: string) {
    const key = this.#fileKey(file);
    const source = this.options.program.getSourceFile(file);
    const isReferencedInput = this.#references().some((reference) =>
      reference?.commandLine.fileNames.some(
        (name) => this.#fileKey(name) === key,
      ),
    );
    return [
      file,
      this.projectRecord.roots.some((name) => this.#fileKey(name) === key),
      this.projectRecord.members.some((name) => this.#fileKey(name) === key),
      isReferencedInput,
      this.options.project.workspaceSourceBoundary.has(file),
      source?.impliedNodeFormat,
      source !== undefined &&
        this.options.program.isSourceFileFromExternalLibrary(source),
    ];
  }

  #references() {
    return this.options.program.getResolvedProjectReferences() ?? [];
  }

  #closure(file: string): string[] {
    const seen = new Set<string>();
    const queue = [file];
    while (queue.length > 0) this.#visit(queue.pop()!, seen, queue);
    return [...seen].sort(compareCodeUnits);
  }

  #visit(file: string, seen: Set<string>, queue: string[]): void {
    if (seen.has(file)) return;
    seen.add(file);
    this.#addEdges(file, new Set(this.#queries(file)));
    queue.push(...(this.edges.get(file) ?? []));
  }

  dependencies(filePath: string): {
    dependencies: InputDependency[];
    queryIds: string[];
    membershipVersion: string;
    complete: boolean;
  } {
    const paths = this.#closure(filePath);
    const queryIds = [...new Set(paths.flatMap((file) => this.#queries(file)))];
    const queries = queryIds.map((id) => this.options.queries[id]);
    const dependencies = paths
      .map((file) => this.options.inputs.observe(file, 'content'))
      .concat(queries.flatMap((query) => query.dependencies));
    return {
      dependencies: new Map(
        dependencies.map((dependency) => [dependency.inputId, dependency]),
      )
        .values()
        .toArray(),
      queryIds,
      membershipVersion: analysisHash(
        paths.map((file) => this.#membership(file)),
      ),
      complete: [
        ...queries,
        ...this.environmentQueryIds.map((id) => this.options.queries[id]),
      ].every((query) => query.coverage === 'complete'),
    };
  }
}

export function occurrenceKey(record: ImportRecord): string {
  return JSON.stringify([
    record.domain,
    record.compilerRequest,
    record.kind,
    record.specifier,
    [
      record.locator.occurrence,
      record.locator.sourceStart,
      record.locator.sourceEnd,
    ],
    record.configurationSource === undefined
      ? null
      : [
          record.configurationSource.configPath,
          record.configurationSource.option,
          record.configurationSource.resolutionMode,
        ],
  ]);
}

// A decoded row owns both sides of the join. A replacement row can reuse
// the same occurrences with different facts, so neither side alone is a key.
const storedFacts = new WeakMap<
  ImporterRecord,
  ReadonlyMap<ImportRecord, NativeDependencyFact>
>();

function isFrozenOccurrence(record: ImportRecord): boolean {
  return (
    Object.isFrozen(record) &&
    Object.isFrozen(record.locator) &&
    Object.isFrozen(record.compilerRequest) &&
    Object.isFrozen(record.configurationSource)
  );
}

export function indexStoredImporterFacts(importer: ImporterRecord): void {
  if (
    importer.occurrences.length === 0 ||
    !Object.isFrozen(importer) ||
    !Object.isFrozen(importer.facts) ||
    !Object.isFrozen(importer.occurrences)
  )
    return;
  const facts = new Map<ImportRecord, NativeDependencyFact>();
  for (const record of importer.occurrences) {
    if (!isFrozenOccurrence(record)) return;
    const fact = importer.facts[occurrenceKey(record)];
    if (fact === undefined) return;
    facts.set(record, fact);
  }
  storedFacts.set(importer, facts);
}

export function hasStoredImporterFacts(importer: ImporterRecord): boolean {
  return storedFacts.has(importer);
}

export function hasAllOccurrenceFacts(importer: ImporterRecord): boolean {
  return (
    hasStoredImporterFacts(importer) ||
    importer.occurrences.every(
      (record) => importer.facts[occurrenceKey(record)] !== undefined,
    )
  );
}

export function importerFact(
  importer: ImporterRecord | undefined,
  record: ImportRecord,
): NativeDependencyFact | undefined {
  return importer === undefined
    ? undefined
    : (storedFacts.get(importer)?.get(record) ??
        importer.facts[occurrenceKey(record)]);
}

function isModuleAugmentation(
  node: ts.ModuleDeclaration,
  tsModule: typeof ts,
): boolean {
  return (
    Boolean(node.flags & tsModule.NodeFlags.GlobalAugmentation) ||
    tsModule.isStringLiteral(node.name)
  );
}

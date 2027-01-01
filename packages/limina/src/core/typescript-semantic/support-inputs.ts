import path from 'node:path';
import type ts from 'typescript';
import { collectTypeScriptSourceFileImports } from '../import-analysis/typescript-imports';
import type { TypeScriptInclusionLedger } from './admission';
import type { TypeScriptSemanticProject } from './contracts';
import {
  findImportRecordLiterals,
  isModuleImportRecord,
} from './import-record';
import {
  canExpandJsDocumentImports,
  requestEligibility,
} from './request-eligibility';

export type MeasureSupportInput = <T>(
  phase:
    | 'read-text'
    | 'source-format'
    | 'create-source-file'
    | 'resolve-references',
  operation: () => T,
) => T;

const runOperation: MeasureSupportInput = (_phase, operation) => operation();

interface SupportInputOptions {
  admission: TypeScriptInclusionLedger;
  host: ts.ModuleResolutionHost;
  project: TypeScriptSemanticProject;
  tsModule: typeof ts;
  measure?: MeasureSupportInput;
  moduleResolutionCache?: ts.ModuleResolutionCache;
  resolveModules?: (
    file: ts.SourceFile,
    literals: ts.StringLiteralLike[],
  ) => readonly ts.ResolvedModuleWithFailedLookupLocations[];
}

interface SupportResolutionCaches {
  readonly moduleCache: ts.ModuleResolutionCache;
  readonly typeCache: ts.TypeReferenceDirectiveResolutionCache;
  readonly packageJsonCache: ts.PackageJsonInfoCache | undefined;
}

function createSupportResolutionCaches(
  options: SupportInputOptions,
): SupportResolutionCaches {
  const { host, project, tsModule } = options;
  const currentDirectory = host.getCurrentDirectory?.() ?? '';
  const getCanonicalFileName = (fileName: string) =>
    tsModule.sys.useCaseSensitiveFileNames ? fileName : fileName.toLowerCase();
  const moduleCache =
    options.moduleResolutionCache ??
    tsModule.createModuleResolutionCache(
      currentDirectory,
      getCanonicalFileName,
      project.options,
    );
  const packageJsonCache = moduleCache.getPackageJsonInfoCache();
  const typeCache = tsModule.createTypeReferenceDirectiveResolutionCache(
    currentDirectory,
    getCanonicalFileName,
    project.options,
    packageJsonCache,
  );
  return { moduleCache, typeCache, packageJsonCache };
}
function admitTypeReference(
  options: SupportInputOptions,
  result: ts.ResolvedTypeReferenceDirectiveWithFailedLookupLocations,
): void {
  const target = result.resolvedTypeReferenceDirective?.resolvedFileName;
  if (target !== undefined) options.admission.addTypeReference(target);
}
function seedTypeEnvironment(
  options: SupportInputOptions,
  caches: SupportResolutionCaches,
): void {
  const { admission, host, project, tsModule } = options;
  const containingFile = path.join(
    path.dirname(project.configPath),
    '__inferred type names__.ts',
  );
  const names = tsModule.getAutomaticTypeDirectiveNames(project.options, host);
  for (const name of names) {
    admitTypeReference(
      options,
      tsModule.resolveTypeReferenceDirective(
        name,
        containingFile,
        project.options,
        host,
        undefined,
        caches.typeCache,
      ),
    );
  }
  if (!project.options.noLib)
    admission.addDefaultLib(tsModule.getDefaultLibFilePath(project.options));
}
function admitPathAndLibraryReferences(
  options: SupportInputOptions,
  file: ts.SourceFile,
): void {
  for (const reference of file.referencedFiles) {
    options.admission.addExplicitReference(
      options.tsModule.resolveTripleslashReference(
        reference.fileName,
        file.fileName,
      ),
      file.fileName,
    );
  }
  for (const reference of file.libReferenceDirectives)
    options.admission.addLibReference(reference.fileName);
}
function admitTypeReferences(
  options: SupportInputOptions,
  file: ts.SourceFile,
  caches: SupportResolutionCaches,
): void {
  for (const reference of file.typeReferenceDirectives) {
    admitTypeReference(
      options,
      options.tsModule.resolveTypeReferenceDirective(
        reference.fileName,
        file.fileName,
        options.project.options,
        options.host,
        undefined,
        caches.typeCache,
        reference.resolutionMode ?? file.impliedNodeFormat,
      ),
    );
  }
}
function moduleLiterals(
  options: SupportInputOptions,
  file: ts.SourceFile,
): ts.StringLiteralLike[] {
  const records = collectTypeScriptSourceFileImports({
    filePath: file.fileName,
    sourceFile: file,
    tsModule: options.tsModule,
    // Path, lib and type directives use the compiler's SourceFile lists separately.
    includeCommentImports: canExpandJsDocumentImports(file.fileName),
  }).filter(
    (record) =>
      isModuleImportRecord(record) && record.kind !== 'require-resolve',
  );
  if (records.length === 0) return [];
  const literals = findImportRecordLiterals({
    records,
    sourceFile: file,
    tsModule: options.tsModule,
  });
  return records.flatMap((record) => {
    const literal = literals.get(record);
    if (literal == null) return [];
    return requestEligibility(file, record, options.tsModule, { literal })
      .expansion
      ? [literal]
      : [];
  });
}
function resolveModules(
  options: SupportInputOptions,
  file: ts.SourceFile,
  caches: SupportResolutionCaches,
): readonly ts.ResolvedModuleWithFailedLookupLocations[] {
  const literals = moduleLiterals(options, file);
  return options.resolveModules === undefined
    ? literals.map((literal) =>
        options.tsModule.resolveModuleName(
          literal.text,
          file.fileName,
          options.project.options,
          options.host,
          caches.moduleCache,
          undefined,
          options.tsModule.getModeForUsageLocation(
            file,
            literal,
            options.project.options,
          ),
        ),
      )
    : options.resolveModules(file, literals);
}
function admitModuleTargets(
  options: SupportInputOptions,
  file: ts.SourceFile,
  caches: SupportResolutionCaches,
): void {
  for (const result of resolveModules(options, file, caches)) {
    if (result.resolvedModule !== undefined)
      options.admission.allowModuleTarget(result.resolvedModule, file.fileName);
  }
}
function expandSupportInput(
  options: SupportInputOptions,
  fileName: string,
  caches: SupportResolutionCaches,
): void {
  const { measure = runOperation, tsModule } = options;
  const text = measure('read-text', () => supportText(options, fileName));
  if (text === undefined) return;
  const languageVersion = supportLanguageTarget(options);
  const impliedNodeFormat = measure('source-format', () =>
    tsModule.getImpliedNodeFormatForFile(
      fileName as ts.Path,
      caches.packageJsonCache,
      options.host,
      options.project.options,
    ),
  );
  const file = measure('create-source-file', () =>
    tsModule.createSourceFile(
      fileName,
      text,
      { languageVersion, impliedNodeFormat },
      true,
    ),
  );
  measure('resolve-references', () => {
    admitDirectives(options, file, caches);
    if (!options.project.options.noResolve)
      admitModuleTargets(options, file, caches);
  });
}

export function createSupportDirectiveReader(
  options: SupportInputOptions,
): (file: ts.SourceFile) => void {
  const caches = createSupportResolutionCaches(options);
  seedTypeEnvironment(options, caches);
  return (file) => admitDirectives(options, file, caches);
}

function admitDirectives(
  options: SupportInputOptions,
  file: ts.SourceFile,
  caches: SupportResolutionCaches,
): void {
  if (options.project.options.noResolve) {
    admitLibraries(options, file);
  } else {
    admitPathAndLibraryReferences(options, file);
    admitTypeReferences(options, file, caches);
  }
}
function admitLibraries(
  options: SupportInputOptions,
  file: ts.SourceFile,
): void {
  if (options.project.options.noLib) return;
  for (const reference of file.libReferenceDirectives)
    options.admission.addLibReference(reference.fileName);
}

function expandPendingInputs(
  options: SupportInputOptions,
  pending: string[],
  processed: Map<string, boolean>,
  caches: SupportResolutionCaches,
): void {
  for (const fileName of pending) {
    const isSupport = options.admission.isSupportInput(fileName);
    if (processed.get(fileName) === isSupport) continue;
    processed.set(fileName, isSupport);
    expandSupportInput(options, fileName, caches);
  }
}
/**
 * A finite worklist of legally admitted inputs, without expanding root ownership.
 */
export function prepareTypeScriptSupportInputs(
  options: SupportInputOptions,
): number {
  if (options.project.admissionMode === 'root-facts') return 0;
  const caches = createSupportResolutionCaches(options);
  seedTypeEnvironment(options, caches);
  const processed = new Map<string, boolean>();
  for (
    let pending = options.admission.takePendingInputs();
    pending.length > 0;
    pending = options.admission.takePendingInputs()
  ) {
    expandPendingInputs(options, pending, processed, caches);
  }
  return processed.size;
}

function supportText(
  options: SupportInputOptions,
  fileName: string,
): string | undefined {
  return (
    options.project.virtualFiles?.get(fileName) ??
    options.host.readFile(fileName)
  );
}
function supportLanguageTarget(options: SupportInputOptions): ts.ScriptTarget {
  return options.project.options.target ?? options.tsModule.ScriptTarget.Latest;
}

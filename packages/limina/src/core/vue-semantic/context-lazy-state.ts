import type {
  VueLanguageServiceHost,
  VueProjectSemanticIdentity,
} from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';

export interface ProgramCreationMeasurement {
  durationMs: number;
  program: ts.Program;
}

export type ProgramCreationObserver = (
  measurement: ProgramCreationMeasurement,
) => void;

function requireLanguageServiceProgram(
  languageService: ts.LanguageService,
): ts.Program {
  const program = languageService.getProgram();
  if (program !== undefined) return program;
  throw new Error('Vue Language Service did not create a Program.');
}

export function createMeasuredProgram(options: {
  languageService: ts.LanguageService;
  observer: ProgramCreationObserver | undefined;
}): ts.Program {
  const startedAt = performance.now();
  const program = requireLanguageServiceProgram(options.languageService);
  options.observer?.({
    durationMs: Math.max(0, performance.now() - startedAt),
    program,
  });
  return program;
}

export type VueDirectiveSource = Pick<
  ts.SourceFile,
  'referencedFiles' | 'typeReferenceDirectives' | 'impliedNodeFormat'
>;

export interface VueSemanticSource {
  readonly file: ts.SourceFile;
  readonly directives: VueDirectiveSource;
}

interface SemanticSourceOptions {
  fileName: string;
  host: VueLanguageServiceHost;
  identity: VueProjectSemanticIdentity;
  tsModule: typeof ts;
  directiveProgram?: ts.Program;
}

function createSemanticSourceFile(
  options: SemanticSourceOptions,
): VueSemanticSource | undefined {
  const { fileName, host, identity, tsModule } = options;
  const snapshot = host.getScriptSnapshot(fileName);
  if (snapshot === undefined) return undefined;
  const text = snapshot.getText(0, snapshot.getLength());
  const languageVersion =
    identity.options.target ?? tsModule.ScriptTarget.Latest;
  const impliedNodeFormat = tsModule.getImpliedNodeFormatForFile(
    fileName,
    undefined,
    host,
    identity.options,
  );
  const scriptKind = host.getScriptKind?.(fileName);
  const parse = () =>
    tsModule.createSourceFile(
      fileName,
      text,
      { languageVersion, impliedNodeFormat },
      true,
      scriptKind,
    );
  const source = options.directiveProgram?.getSourceFile(fileName);
  if (
    source !== undefined &&
    scriptKind !== undefined &&
    !identity.profilesByFileName.has(normalizeAbsolutePath(fileName)) &&
    normalizeAbsolutePath(source.fileName) ===
      normalizeAbsolutePath(fileName) &&
    (!('redirectInfo' in source) || source.redirectInfo === undefined) &&
    'scriptSnapshot' in source &&
    source.scriptSnapshot === snapshot &&
    'scriptKind' in source &&
    source.scriptKind === scriptKind &&
    source.languageVersion === languageVersion &&
    source.impliedNodeFormat === impliedNodeFormat &&
    source.text === text
  ) {
    let file: ts.SourceFile | undefined;
    return {
      directives: {
        referencedFiles: source.referencedFiles.map((reference) => ({
          ...reference,
        })),
        typeReferenceDirectives: source.typeReferenceDirectives.map(
          (reference) => ({ ...reference }),
        ),
        impliedNodeFormat,
      },
      get file() {
        return (file ??= parse());
      },
    };
  }
  const file = parse();
  return { file, directives: file };
}

export function getCachedSemanticSourceFile(
  options: SemanticSourceOptions & {
    cache: Map<string, VueSemanticSource>;
  },
): VueSemanticSource | undefined {
  const existing = options.cache.get(options.fileName);
  if (existing !== undefined) return existing;
  const sourceFile = createSemanticSourceFile(options);
  if (sourceFile !== undefined) options.cache.set(options.fileName, sourceFile);
  return sourceFile;
}

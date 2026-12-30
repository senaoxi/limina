import type ts from 'typescript';
import {
  type CollectedImportRecord,
  createImportRecord,
  type ImportRecordKind,
} from './records';

interface CommentImportInput {
  filePath: string;
  lineOffset?: number;
  getLineStarts: () => readonly number[];
  sourceFile?: ts.SourceFile;
  sourceOffset?: number;
  sourceText: string;
  tsModule: typeof ts;
}

function collectReferenceDirectives(
  options: CommentImportInput,
): CollectedImportRecord[] {
  let referencedFiles: readonly ts.FileReference[];
  let typeReferenceDirectives: readonly ts.FileReference[];
  if (
    options.sourceFile !== undefined &&
    options.sourceFile.text === options.sourceText
  ) {
    referencedFiles = options.sourceFile.referencedFiles;
    typeReferenceDirectives = options.sourceFile.typeReferenceDirectives;
  } else {
    if (!options.sourceText.includes('///')) return [];
    const parsed = options.tsModule.preProcessFile(
      options.sourceText,
      false,
      false,
    );
    referencedFiles = parsed.referencedFiles;
    typeReferenceDirectives = parsed.typeReferenceDirectives;
  }
  if (referencedFiles.length === 0 && typeReferenceDirectives.length === 0) {
    return [];
  }
  const records: CollectedImportRecord[] = [];
  const lineOffset = options.lineOffset ?? 0;
  const sourceOffset = options.sourceOffset ?? 0;
  for (const [kind, references] of [
    ['triple-slash-path', referencedFiles],
    ['triple-slash-types', typeReferenceDirectives],
  ] as const) {
    for (const reference of references) {
      records.push(
        createImportRecord({
          filePath: options.filePath,
          kind,
          specifier: reference.fileName,
          pos: reference.pos - 1,
          end: reference.end + 1,
          lineOffset,
          sourceOffset,
          lineStarts: options.getLineStarts(),
        }),
      );
    }
  }
  return records;
}

const jsDocumentImportRE = /import\(\s*['"]([^'"]+)['"]\s*\)(?:\.\w+)?/dgu;
const jsDocumentImportTagRE =
  /@import\s+(?:\{[^}]*\}|\*\s+as\s+\w+)\s+from\s+['"]([^'"]+)['"]/dgu;
const jsxImportSourceRE = /@jsxImportSource\s+([^\s*]+)/dgu;
const environmentPragmaRE = /@(vitest|jest)-environment\s+([@\w./-]+)/dgu;
interface CommentImportOptions {
  commentStart: number;
  filePath: string;
  kind: ImportRecordKind;
  lineOffset: number;
  getLineStarts: () => readonly number[];
  records: CollectedImportRecord[];
  regex: RegExp;
  resolveSpecifier?: (match: RegExpMatchArray) => string | null;
  sourceOffset: number;
  text: string;
}

interface SyntaxKindSets {
  readonly triviaKinds: ReadonlySet<ts.SyntaxKind>;
  readonly commentKinds: ReadonlySet<ts.SyntaxKind>;
}

const syntaxKindSetsCache = new WeakMap<typeof ts.SyntaxKind, SyntaxKindSets>();

function getSyntaxKindSets(tsModule: typeof ts): SyntaxKindSets {
  const { SyntaxKind } = tsModule;
  let sets = syntaxKindSetsCache.get(SyntaxKind);
  if (sets === undefined) {
    sets = {
      triviaKinds: new Set([
        SyntaxKind.WhitespaceTrivia,
        SyntaxKind.NewLineTrivia,
        SyntaxKind.SingleLineCommentTrivia,
        SyntaxKind.MultiLineCommentTrivia,
        SyntaxKind.ShebangTrivia,
        SyntaxKind.ConflictMarkerTrivia,
      ]),
      commentKinds: new Set([
        SyntaxKind.SingleLineCommentTrivia,
        SyntaxKind.MultiLineCommentTrivia,
      ]),
    };
    syntaxKindSetsCache.set(SyntaxKind, sets);
  }
  return sets;
}

function hasPragmaSubstring(text: string): boolean {
  return (
    text.includes('import(') ||
    text.includes('@import') ||
    text.includes('@jsxImportSource') ||
    text.includes('-environment')
  );
}

function hasCommentPragmaCandidate(sourceText: string): boolean {
  if (!hasPragmaSubstring(sourceText)) return false;
  if (sourceText.includes('/*')) return true;
  // Without block comments, every comment starts with `//` and ends at the
  // line break. Skip creating a TypeScript scanner when no `//` line contains
  // a pragma substring (e.g. code-only `import(...)` with `///` directives).
  let cursor = sourceText.indexOf('//');
  while (cursor !== -1) {
    const lineEnd = sourceText.indexOf('\n', cursor + 2);
    const slice =
      lineEnd === -1
        ? sourceText.slice(cursor + 2)
        : sourceText.slice(cursor + 2, lineEnd);
    if (hasPragmaSubstring(slice)) return true;
    if (lineEnd === -1) break;
    cursor = sourceText.indexOf('//', lineEnd + 1);
  }
  return false;
}

function getMatchedSpecifier(
  options: CommentImportOptions,
  match: RegExpMatchArray,
): string | null {
  return options.resolveSpecifier === undefined
    ? (match[1] ?? null)
    : options.resolveSpecifier(match);
}

function isQuote(value: string | undefined): boolean {
  return ['"', "'", '`'].includes(value ?? '');
}

function hasStringQuotes(options: {
  after: string | undefined;
  before: string | undefined;
}): boolean {
  return isQuote(options.before) && options.before === options.after;
}

function getSpecifierOffset(
  match: RegExpMatchArray,
  specifier: string,
  captureIndex: number,
): number {
  const matchStart = match.index ?? 0;
  const captureRange = match.indices?.[captureIndex];
  return captureRange !== undefined && match[captureIndex] === specifier
    ? captureRange[0] - matchStart
    : match[0].indexOf(specifier);
}

function getTokenStart(options: {
  commentStart: number;
  match: RegExpMatchArray;
  quoted: boolean;
  specifierOffset: number;
}): number {
  const matchStart = options.match.index ?? 0;
  const innerOffset =
    options.specifierOffset === -1 ? 0 : options.specifierOffset;
  return (
    options.commentStart + matchStart + innerOffset - Number(options.quoted)
  );
}

function appendCommentMatch(options: {
  collection: CommentImportOptions;
  match: RegExpMatchArray;
  specifier: string;
}): void {
  const captureIndex =
    options.collection.resolveSpecifier === undefined ? 1 : 2;
  const offset = getSpecifierOffset(
    options.match,
    options.specifier,
    captureIndex,
  );
  const before = offset > 0 ? options.match[0][offset - 1] : undefined;
  const isQuoted = hasStringQuotes({
    after: options.match[0][offset + options.specifier.length],
    before,
  });
  const tokenStart = getTokenStart({
    commentStart: options.collection.commentStart,
    match: options.match,
    quoted: isQuoted,
    specifierOffset: offset,
  });
  options.collection.records.push(
    createImportRecord({
      end: tokenStart + options.specifier.length + (isQuoted ? 2 : 0),
      filePath: options.collection.filePath,
      kind: options.collection.kind,
      lineOffset: options.collection.lineOffset,
      lineStarts: options.collection.getLineStarts(),
      pos: tokenStart,
      sourceOffset: options.collection.sourceOffset,
      specifier: options.specifier,
    }),
  );
}

function hasSpecifier(specifier: string | null): specifier is string {
  return specifier !== null && specifier.length > 0;
}

function addCommentImportRecords(options: CommentImportOptions): void {
  options.regex.lastIndex = 0;
  for (const match of options.text.matchAll(options.regex)) {
    const specifier = getMatchedSpecifier(options, match);
    if (!hasSpecifier(specifier)) continue;
    appendCommentMatch({ collection: options, match, specifier });
  }
}

const ENVIRONMENT_PRAGMA_ALIASES = new Map<string, string | null>([
  ['jest\0jsdom', 'jest-environment-jsdom'],
  ['vitest\0edge-runtime', '@edge-runtime/vm'],
  ['jest\0node', null],
  ['vitest\0node', null],
]);

function resolveEnvironmentPragma(
  tool: string,
  environment: string,
): string | null {
  const key = `${tool}\0${environment}`;
  return ENVIRONMENT_PRAGMA_ALIASES.has(key)
    ? (ENVIRONMENT_PRAGMA_ALIASES.get(key) ?? null)
    : environment;
}

function resolvePragmaMatch(match: RegExpMatchArray): string | null {
  const tool = match[1];
  const environment = match[2];
  return tool === undefined || environment === undefined
    ? null
    : resolveEnvironmentPragma(tool, environment);
}

function addStandardCommentImports(
  common: Omit<CommentImportOptions, 'kind' | 'regex'>,
): void {
  const entries: [ImportRecordKind, RegExp][] = [
    ['jsdoc-import', jsDocumentImportRE],
    ['jsdoc-import', jsDocumentImportTagRE],
    ['jsx-import-source', jsxImportSourceRE],
  ];
  for (const [kind, regex] of entries) {
    addCommentImportRecords({ ...common, kind, regex });
  }
}

function addEnvironmentCommentImport(
  common: Omit<CommentImportOptions, 'kind' | 'regex'>,
): void {
  addCommentImportRecords({
    ...common,
    kind: 'environment-pragma',
    regex: environmentPragmaRE,
    resolveSpecifier: resolvePragmaMatch,
  });
}

function processCommentToken(
  options: CommentScanContext,
  isLeadingTrivia: boolean,
): void {
  const text = options.scanner.getTokenText();
  if (!text.includes('import(') && !text.includes('@')) return;
  const commentStart = options.scanner.getTokenPos();
  const common = {
    commentStart,
    filePath: options.filePath,
    lineOffset: options.lineOffset,
    getLineStarts: options.getLineStarts,
    records: options.records,
    sourceOffset: options.sourceOffset,
    text,
  };
  addStandardCommentImports(common);
  if (isLeadingTrivia) {
    addEnvironmentCommentImport(common);
  }
}

interface CommentScanContext {
  filePath: string;
  lineOffset: number;
  getLineStarts: () => readonly number[];
  records: CollectedImportRecord[];
  scanner: ts.Scanner;
  sourceOffset: number;
  tsModule: typeof ts;
}

function scanCommentTokens(
  context: CommentScanContext,
  lastCommentPos: number,
): void {
  const { triviaKinds, commentKinds } = getSyntaxKindSets(context.tsModule);
  let hasSeenNonTrivia = false;
  for (
    let token = context.scanner.scan();
    token !== context.tsModule.SyntaxKind.EndOfFileToken;
    token = context.scanner.scan()
  ) {
    if (commentKinds.has(token)) {
      processCommentToken(context, !hasSeenNonTrivia);
    } else if (!triviaKinds.has(token)) {
      hasSeenNonTrivia = true;
      if (context.scanner.getTokenPos() > lastCommentPos) break;
    }
  }
}

function getLineOffset(value: number | undefined): number {
  return value === undefined ? 0 : value;
}

export function collectCommentImports(
  options: CommentImportInput,
): CollectedImportRecord[] {
  const { sourceText, tsModule } = options;
  const lastCommentPos = Math.max(
    sourceText.lastIndexOf('//'),
    sourceText.lastIndexOf('/*'),
  );
  if (lastCommentPos === -1) return [];
  const records: CollectedImportRecord[] = [];
  if (hasCommentPragmaCandidate(sourceText)) {
    const scanner = tsModule.createScanner(
      tsModule.ScriptTarget.Latest,
      false,
      tsModule.LanguageVariant.Standard,
      sourceText,
    );
    scanCommentTokens(
      {
        filePath: options.filePath,
        lineOffset: getLineOffset(options.lineOffset),
        getLineStarts: options.getLineStarts,
        records,
        scanner,
        sourceOffset: getLineOffset(options.sourceOffset),
        tsModule,
      },
      lastCommentPos,
    );
  }
  const directives = collectReferenceDirectives(options);
  if (directives.length > 0) records.push(...directives);
  return records;
}

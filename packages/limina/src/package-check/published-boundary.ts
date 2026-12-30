import type { RuntimeEnvironment } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { isRelativeSpecifier } from '#utils/module-specifier';
import { type DynamicImport, type Import, init, parse } from 'es-module-lexer';
import { readdir, readFile } from 'node:fs/promises';
import path from 'pathe';
import ts from 'typescript';
import { collectRequireImports } from '../core/import-analysis/require-bindings';
import { collectSelfSpecifierMatchers } from './manifest';
import { validatePublishedSpecifier } from './published-boundary-specifier';
import type {
  PublishedPackageBoundaryTarget,
  PublishedPackageBoundaryViolation,
} from './runner-types';
import { readDistributionPackageJson } from './tarball';

const LINE_TERMINATOR_CODES = new Set([10, 13, 0x20_28, 0x20_29]);
const WHITESPACE_CODES = new Set([
  9, 10, 11, 12, 13, 32, 0xa0, 0x20_28, 0x20_29, 0xfe_ff,
]);
const UNICODE_ESCAPE_PREFIX = String.raw`\u`;

function normalizePublishedModulePath(relativeFilePath: string): string {
  return relativeFilePath.replaceAll('\\', '/');
}

function getConfiguredEnvironment(
  target: PublishedPackageBoundaryTarget,
  relativeFilePath: string,
): RuntimeEnvironment | null {
  if (typeof target.environment === 'function') {
    return target.environment(relativeFilePath);
  }
  return target.environment === undefined ? null : target.environment;
}

function getDefaultEnvironment(relativeFilePath: string): RuntimeEnvironment {
  const normalizedPath = normalizePublishedModulePath(relativeFilePath);
  const nodePrefixes = ['node/', 'plugin/'];
  return nodePrefixes.some((prefix) => normalizedPath.startsWith(prefix))
    ? 'node'
    : 'browser';
}

function classifyRuntimeEnvironment(
  target: PublishedPackageBoundaryTarget,
  relativeFilePath: string,
): RuntimeEnvironment {
  const configured = getConfiguredEnvironment(target, relativeFilePath);
  return configured === null
    ? getDefaultEnvironment(relativeFilePath)
    : configured;
}

async function collectPublishedEntryFiles(options: {
  absolutePath: string;
  isDirectory: boolean;
  name: string;
}): Promise<string[]> {
  if (options.isDirectory) {
    return collectPublishedModuleFiles(options.absolutePath);
  }
  return /\.[cm]?js$/u.test(options.name) ? [options.absolutePath] : [];
}

async function collectPublishedModuleFiles(
  directoryPath: string,
): Promise<string[]> {
  const entries = await readdir(directoryPath, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) =>
      collectPublishedEntryFiles({
        absolutePath: path.join(directoryPath, entry.name),
        isDirectory: entry.isDirectory(),
        name: entry.name,
      }),
    ),
  );
  return files.flat();
}

function getDependencyNames(
  dependencies: Record<string, string> | undefined,
): string[] {
  return dependencies === undefined ? [] : Object.keys(dependencies);
}

function collectAllowedExternalPackages(options: {
  ignoredExternalPackages: readonly string[];
  manifest: Awaited<ReturnType<typeof readDistributionPackageJson>>;
}): Set<string> {
  return new Set([
    ...getDependencyNames(options.manifest.dependencies),
    ...getDependencyNames(options.manifest.peerDependencies),
    ...getDependencyNames(options.manifest.optionalDependencies),
    ...options.ignoredExternalPackages,
  ]);
}

interface BoundaryAuditContext {
  allowedExternalPackages: Set<string>;
  importsField: Awaited<
    ReturnType<typeof readDistributionPackageJson>
  >['imports'];
  packageName: string;
  selfSpecifiers: ReturnType<typeof collectSelfSpecifierMatchers>;
  target: PublishedPackageBoundaryTarget;
}

function createImportViolation(options: {
  context: BoundaryAuditContext;
  environment: RuntimeEnvironment;
  relativeFilePath: string;
  commonJs?: boolean;
  specifier: string | undefined;
}): PublishedPackageBoundaryViolation | null {
  if (options.specifier === undefined) return null;
  const message = validatePublishedSpecifier({
    allowedExternalPackages: options.context.allowedExternalPackages,
    environment: options.environment,
    commonJs: options.commonJs,
    importsField: options.context.importsField,
    relativeFilePath: options.relativeFilePath,
    outDir: options.context.target.outDir,
    packageName: options.context.packageName,
    selfSpecifiers: options.context.selfSpecifiers,
    specifier: options.specifier,
  });
  if (message === null) return null;
  return {
    environment: options.environment,
    filePath: options.relativeFilePath,
    message,
    specifier: options.specifier,
  };
}

function getDynamicSpecifier(
  importSpecifier: DynamicImport,
): string | undefined {
  return importSpecifier.glob ? undefined : importSpecifier.specifier;
}

function getAuditableSpecifier(importSpecifier: Import): string | undefined {
  if (importSpecifier.type === 'dynamic') {
    return getDynamicSpecifier(importSpecifier);
  }
  return importSpecifier.type === 'import-meta'
    ? undefined
    : importSpecifier.specifier;
}

function codeAt(source: string, index: number): number {
  return source.codePointAt(index) ?? -1;
}

function isLineTerminatorCode(code: number): boolean {
  return LINE_TERMINATOR_CODES.has(code);
}

function isWhitespaceCode(code: number): boolean {
  return WHITESPACE_CODES.has(code);
}

function isIdentifierPartCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code === 92 ||
    code >= 128
  );
}

function skipForwardTrivia(source: string, index: number): number {
  let cursor = index;
  const length = source.length;
  while (cursor < length) {
    const code = codeAt(source, cursor);
    if (isWhitespaceCode(code)) {
      cursor += 1;
      continue;
    }
    if (code === 47 && cursor + 1 < length) {
      const next = codeAt(source, cursor + 1);
      if (next === 47) {
        cursor += 2;
        while (
          cursor < length &&
          !isLineTerminatorCode(codeAt(source, cursor))
        ) {
          cursor += 1;
        }
        continue;
      }
      if (next === 42) {
        const end = source.indexOf('*/', cursor + 2);
        if (end === -1) return length;
        cursor = end + 2;
        continue;
      }
    }
    break;
  }
  return cursor;
}

function skipEscapedIdentifierTail(source: string, index: number): number {
  let cursor = index;
  const length = source.length;
  while (cursor < length) {
    const code = codeAt(source, cursor);
    if (code === 92 && codeAt(source, cursor + 1) === 117) {
      cursor += 2;
      if (codeAt(source, cursor) === 123) {
        const closeBrace = source.indexOf('}', cursor + 1);
        if (closeBrace === -1) return length;
        cursor = closeBrace + 1;
      } else {
        cursor = Math.min(length, cursor + 4);
      }
      continue;
    }
    if (isIdentifierPartCode(code)) {
      cursor += 1;
      continue;
    }
    break;
  }
  return cursor;
}

function matchKeywordAt(
  source: string,
  index: number,
  keyword: string,
): number {
  if (!source.startsWith(keyword, index)) return -1;
  const end = index + keyword.length;
  return end < source.length && isIdentifierPartCode(codeAt(source, end))
    ? -1
    : end;
}

function hasRelativeStringAfterCall(
  source: string,
  afterIdentifier: number,
): boolean {
  let cursor = skipForwardTrivia(source, afterIdentifier);
  if (cursor >= source.length) return false;

  // Optional `.resolve` property access
  if (codeAt(source, cursor) === 46) {
    cursor = skipForwardTrivia(source, cursor + 1);
    const afterResolve = matchKeywordAt(source, cursor, 'resolve');
    if (afterResolve !== -1) {
      cursor = skipForwardTrivia(source, afterResolve);
    } else if (
      cursor < source.length &&
      isIdentifierPartCode(codeAt(source, cursor))
    ) {
      const end = skipEscapedIdentifierTail(source, cursor);
      if (!source.slice(cursor, end).includes(UNICODE_ESCAPE_PREFIX)) {
        return false;
      }
      cursor = skipForwardTrivia(source, end);
    } else {
      return false;
    }
  }

  // Must be `(` followed by trivia, opening quote (`'`, `"`, or `` ` ``), and `.` or `\`
  if (cursor >= source.length || codeAt(source, cursor) !== 40) return false;
  cursor = skipForwardTrivia(source, cursor + 1);
  if (cursor + 1 >= source.length) return false;
  const quote = codeAt(source, cursor);
  if (quote !== 39 && quote !== 34 && quote !== 96) return false;
  const firstCharacter = codeAt(source, cursor + 1);
  return firstCharacter === 46 || firstCharacter === 92;
}

function isImportMetaUrlCallAt(source: string, afterCallee: number): boolean {
  let cursor = skipForwardTrivia(source, afterCallee);
  if (cursor >= source.length || codeAt(source, cursor) !== 40) return false;

  cursor = skipForwardTrivia(source, cursor + 1);
  const afterImport = matchKeywordAt(source, cursor, 'import');
  if (afterImport === -1) return false;

  cursor = skipForwardTrivia(source, afterImport);
  if (codeAt(source, cursor) !== 46) return false;

  cursor = skipForwardTrivia(source, cursor + 1);
  const afterMeta = matchKeywordAt(source, cursor, 'meta');
  if (afterMeta === -1) return false;

  cursor = skipForwardTrivia(source, afterMeta);
  if (codeAt(source, cursor) !== 46) return false;

  cursor = skipForwardTrivia(source, cursor + 1);
  const afterUrl = matchKeywordAt(source, cursor, 'url');
  if (afterUrl !== -1) {
    cursor = skipForwardTrivia(source, afterUrl);
  } else if (
    cursor < source.length &&
    isIdentifierPartCode(codeAt(source, cursor))
  ) {
    const end = skipEscapedIdentifierTail(source, cursor);
    if (!source.slice(cursor, end).includes(UNICODE_ESCAPE_PREFIX)) {
      return false;
    }
    cursor = skipForwardTrivia(source, end);
  } else {
    return false;
  }

  return cursor < source.length && codeAt(source, cursor) === 41;
}

function stripImportStatementComments(text: string): string {
  return text.replaceAll(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu, ' ');
}

type CandidateExtractionResult =
  | { readonly kind: 'fallback' }
  | { readonly kind: 'names'; readonly names: Set<string> };

const CREATE_REQUIRE_IMPORT_SPECIFIER =
  /^(?:createRequire|["']createRequire["'])(?:\s+as\s+([\p{ID_Start}$_][\p{ID_Continue}$]*))?$/u;

function extractCreateRequireImportNames(
  source: string,
  importSpecifiers: readonly Import[],
): CandidateExtractionResult {
  const names = new Set<string>();
  for (const record of importSpecifiers) {
    if (record.type !== 'static') continue;
    if (record.specifier !== 'module' && record.specifier !== 'node:module') {
      continue;
    }
    const statement = source.slice(record.importStart, record.importEnd);
    if (!statement.includes('createRequire') && !statement.includes('\\')) {
      continue;
    }
    if (statement.includes('\\')) return { kind: 'fallback' };
    const cleaned = stripImportStatementComments(statement);
    const openBrace = cleaned.indexOf('{');
    const closeBrace = cleaned.lastIndexOf('}');
    if (openBrace === -1 || closeBrace === -1 || closeBrace <= openBrace) {
      return { kind: 'fallback' };
    }
    const entries = cleaned.slice(openBrace + 1, closeBrace).split(',');
    for (const rawEntry of entries) {
      const trimmed = rawEntry.trim();
      if (trimmed.length === 0 || !trimmed.includes('createRequire')) continue;
      const match = CREATE_REQUIRE_IMPORT_SPECIFIER.exec(trimmed);
      if (match === null) return { kind: 'fallback' };
      names.add(match[1] ?? 'createRequire');
    }
  }
  return { kind: 'names', names };
}

function hasLineCommentOnPreviousLine(source: string, index: number): boolean {
  let lineStart = index;
  while (
    lineStart > 0 &&
    !isLineTerminatorCode(codeAt(source, lineStart - 1))
  ) {
    lineStart -= 1;
  }
  return source.slice(lineStart, index + 1).includes('//');
}

function skipBackwardWhitespace(
  source: string,
  startIndex: number,
): { hasCrossedLine: boolean; index: number } {
  let cursor = startIndex;
  let hasCrossedLine = false;
  while (cursor >= 0 && isWhitespaceCode(codeAt(source, cursor))) {
    if (isLineTerminatorCode(codeAt(source, cursor))) hasCrossedLine = true;
    cursor -= 1;
  }
  return { hasCrossedLine, index: cursor };
}

function isBlockCommentEnd(source: string, index: number): boolean {
  return (
    index >= 1 &&
    codeAt(source, index) === 47 &&
    codeAt(source, index - 1) === 42
  );
}

function isPlainAssignmentOperator(
  source: string,
  equalsIndex: number,
): boolean {
  if (equalsIndex < 0 || codeAt(source, equalsIndex) !== 61) return false;
  if (equalsIndex === 0) return true;
  const before = codeAt(source, equalsIndex - 1);
  // Exclude ==, !=, <=, >=
  return before !== 61 && before !== 33 && before !== 60 && before !== 62;
}

function extractAliasBeforeCreateRequireCall(
  source: string,
  callStart: number,
):
  | { readonly kind: 'alias'; readonly name: string }
  | { readonly kind: 'fallback' }
  | null {
  const beforeCall = skipBackwardWhitespace(source, callStart - 1);
  if (beforeCall.index < 0) return null;
  if (isBlockCommentEnd(source, beforeCall.index)) {
    return { kind: 'fallback' };
  }
  if (!isPlainAssignmentOperator(source, beforeCall.index)) {
    return beforeCall.hasCrossedLine &&
      hasLineCommentOnPreviousLine(source, beforeCall.index)
      ? { kind: 'fallback' }
      : null;
  }

  const beforeEquals = skipBackwardWhitespace(source, beforeCall.index - 1);
  if (beforeEquals.index < 0) return null;
  if (isBlockCommentEnd(source, beforeEquals.index)) {
    return { kind: 'fallback' };
  }
  if (
    beforeEquals.hasCrossedLine &&
    hasLineCommentOnPreviousLine(source, beforeEquals.index)
  ) {
    return { kind: 'fallback' };
  }

  const aliasEnd = beforeEquals.index + 1;
  let cursor = beforeEquals.index;
  while (cursor >= 0 && isIdentifierPartCode(codeAt(source, cursor))) {
    cursor -= 1;
  }
  const alias = source.slice(cursor + 1, aliasEnd);
  if (alias.length === 0) return null;
  return alias.includes('\\')
    ? { kind: 'fallback' }
    : { kind: 'alias', name: alias };
}

function hasEscapedCreateRequireCall(source: string): boolean {
  let pos = 0;
  while ((pos = source.indexOf(UNICODE_ESCAPE_PREFIX, pos)) !== -1) {
    const end = skipEscapedIdentifierTail(source, pos);
    if (isImportMetaUrlCallAt(source, end)) return true;
    pos = Math.max(pos + 2, end);
  }
  return false;
}

function extractCreateRequireAliases(
  source: string,
  importedNames: ReadonlySet<string>,
): CandidateExtractionResult {
  const aliases = new Set<string>();
  if (importedNames.size === 0 || !source.includes('meta')) {
    return { kind: 'names', names: aliases };
  }
  if (
    source.includes(UNICODE_ESCAPE_PREFIX) &&
    hasEscapedCreateRequireCall(source)
  ) {
    return { kind: 'fallback' };
  }
  for (const importedName of importedNames) {
    let pos = 0;
    while ((pos = source.indexOf(importedName, pos)) !== -1) {
      const before = pos > 0 ? codeAt(source, pos - 1) : 0;
      const afterIndex = pos + importedName.length;
      const after = afterIndex < source.length ? codeAt(source, afterIndex) : 0;
      if (
        !isIdentifierPartCode(before) &&
        !isIdentifierPartCode(after) &&
        isImportMetaUrlCallAt(source, afterIndex)
      ) {
        const extracted = extractAliasBeforeCreateRequireCall(source, pos);
        if (extracted !== null) {
          if (extracted.kind === 'fallback') return { kind: 'fallback' };
          aliases.add(extracted.name);
        }
      }
      pos = afterIndex;
    }
  }
  return { kind: 'names', names: aliases };
}

function hasEscapedCalleeRelativeCall(source: string): boolean {
  let pos = 0;
  while ((pos = source.indexOf(UNICODE_ESCAPE_PREFIX, pos)) !== -1) {
    const end = skipEscapedIdentifierTail(source, pos);
    if (hasRelativeStringAfterCall(source, end)) return true;
    pos = Math.max(pos + 2, end);
  }
  return false;
}

function hasCandidateRelativeRequireCall(
  source: string,
  candidates: ReadonlySet<string>,
): boolean {
  for (const name of candidates) {
    let pos = 0;
    while ((pos = source.indexOf(name, pos)) !== -1) {
      const before = pos > 0 ? codeAt(source, pos - 1) : 0;
      const afterIndex = pos + name.length;
      const after = afterIndex < source.length ? codeAt(source, afterIndex) : 0;
      if (
        !isIdentifierPartCode(before) &&
        !isIdentifierPartCode(after) &&
        hasRelativeStringAfterCall(source, afterIndex)
      ) {
        return true;
      }
      pos = afterIndex;
    }
  }
  return (
    source.includes(UNICODE_ESCAPE_PREFIX) &&
    hasEscapedCalleeRelativeCall(source)
  );
}

/**
 * Sound necessary-condition prefilter before building a full TypeScript AST and
 * lexical scope graph via `collectRequireImports`. Returns `false` only when
 * `source` cannot contain an unshadowed `require` or `createRequire` alias call
 * (or `.resolve(...)`) with a relative string/template literal argument.
 */
function hasPotentialRelativeRequireImport(
  source: string,
  importSpecifiers: readonly Import[],
): boolean {
  const importedNames = extractCreateRequireImportNames(
    source,
    importSpecifiers,
  );
  if (importedNames.kind === 'fallback') return true;

  const aliases = extractCreateRequireAliases(source, importedNames.names);
  if (aliases.kind === 'fallback') return true;

  const candidates = new Set<string>(['require', ...aliases.names]);
  return hasCandidateRelativeRequireCall(source, candidates);
}

async function collectFileViolations(options: {
  context: BoundaryAuditContext;
  filePath: string;
}): Promise<PublishedPackageBoundaryViolation[]> {
  const relativeFilePath = path.relative(
    options.context.target.outDir,
    options.filePath,
  );
  const environment = classifyRuntimeEnvironment(
    options.context.target,
    relativeFilePath,
  );
  const source = await readFile(options.filePath, 'utf8');
  const [importSpecifiers] = parse(source);
  const requests = importSpecifiers.map((record) => ({
    specifier: getAuditableSpecifier(record),
    commonJs: false,
  }));
  if (hasPotentialRelativeRequireImport(source, importSpecifiers)) {
    const requires = collectRequireImports({
      filePath: options.filePath,
      sourceText: source,
      scriptKind: ts.ScriptKind.JS,
    });
    for (const { specifier } of requires) {
      if (isRelativeSpecifier(specifier.replaceAll('\\', '/'))) {
        requests.push({ specifier, commonJs: true });
      }
    }
  }
  return requests.flatMap((request) => {
    const violation = createImportViolation({
      context: options.context,
      environment,
      relativeFilePath,
      ...request,
    });
    return violation === null ? [] : [violation];
  });
}

function sortViolations(
  violations: PublishedPackageBoundaryViolation[],
): PublishedPackageBoundaryViolation[] {
  return violations.toSorted((left, right) => {
    return left.filePath === right.filePath
      ? compareCodeUnits(left.specifier, right.specifier)
      : compareCodeUnits(left.filePath, right.filePath);
  });
}

export async function auditPublishedPackageBoundaries(
  target: PublishedPackageBoundaryTarget,
): Promise<PublishedPackageBoundaryViolation[]> {
  const manifest = await readDistributionPackageJson({
    packageJsonPath: path.join(target.outDir, 'package.json'),
  });
  const context: BoundaryAuditContext = {
    allowedExternalPackages: collectAllowedExternalPackages({
      ignoredExternalPackages: target.ignoredExternalPackages ?? [],
      manifest,
    }),
    importsField: manifest.imports,
    packageName: manifest.name,
    selfSpecifiers: collectSelfSpecifierMatchers(
      manifest.name,
      manifest.exports,
    ),
    target,
  };
  const publishedFiles = await collectPublishedModuleFiles(target.outDir);
  await init();
  const violationGroups = await Promise.all(
    publishedFiles.map((filePath) =>
      collectFileViolations({ context, filePath }),
    ),
  );
  return sortViolations(violationGroups.flat());
}

import type ts from 'typescript';
import type { ImportRecord } from '../import-analysis/records';
import type { VueSemanticContext } from './context';
import type { VueDirectiveSource } from './context-lazy-state';

export function collectVueCompilerSource(
  context: VueSemanticContext,
  file: string,
): ImportRecord[] | undefined {
  const source = context.program.getSourceFile(file);
  return source === undefined
    ? undefined
    : [
        ...context.compilerRequests
          .collect(context.program, source)
          .map((request) => request.record),
        ...collectVueCompilerDirectives(source),
      ];
}

export function collectVueCompilerDirectives(
  source: ts.SourceFile,
): ImportRecord[] {
  return [
    ...directives(source, 'triple-slash-path', source.referencedFiles),
    ...directives(source, 'triple-slash-types', source.typeReferenceDirectives),
  ];
}

function directives(
  source: ts.SourceFile,
  kind: ImportRecord['kind'],
  references: readonly ts.FileReference[],
): ImportRecord[] {
  return references.map((reference, occurrence) => ({
    domain: 'typescript',
    kind,
    filePath: source.fileName,
    specifier: reference.fileName,
    line: source.getLineAndCharacterOfPosition(reference.pos).line + 1,
    locator: {
      sourceStart: reference.pos - 1,
      sourceEnd: reference.end + 1,
      occurrence,
    },
  }));
}

export function findVueCompilerDirective(
  source: VueDirectiveSource,
  record: ImportRecord,
): ts.FileReference | undefined {
  const references =
    record.kind === 'triple-slash-path'
      ? source.referencedFiles
      : source.typeReferenceDirectives;
  const { sourceStart, sourceEnd, occurrence } = record.locator;
  const isMatch = (entry: ts.FileReference) =>
    entry.fileName === record.specifier &&
    entry.pos - 1 === sourceStart &&
    entry.end + 1 === sourceEnd;
  const entry = references[occurrence];
  return entry !== undefined && isMatch(entry)
    ? entry
    : references.find(isMatch);
}

import type ts from 'typescript';
import type { FrameworkSemanticUnmappedGeneratedDependency } from '../framework-semantic/contracts';
import type { GeneratedSemanticDependency } from '../framework-semantic/generated-dependencies';
import { collectVolarCandidates } from '../framework-semantic/volar-backprojection';
import type { ImportRecord } from '../import-analysis/records';
import { collectVueCompilerSource } from './compiler-source';
import type { VueSemanticContext } from './context';
import type { VueServiceScriptPair } from './dependency';

export function collectVueMappedCandidates(options: {
  context: VueSemanticContext;
  directSourceRecords: ImportRecord[];
  filePath: string;
  service: VueServiceScriptPair;
  sourceFile: ts.SourceFile;
  sourceText: string;
  unmapped: FrameworkSemanticUnmappedGeneratedDependency[];
}): ReturnType<typeof collectVolarCandidates> {
  const mapper = options.context.language.maps.get(
    options.service.serviceScript.code,
    options.service.sourceScript,
  );
  const dependencies: GeneratedSemanticDependency[] = [
    ...options.context.compilerRequests.collect(
      options.context.program,
      options.sourceFile,
    ),
    ...(
      collectVueCompilerSource(options.context, options.sourceFile.fileName) ??
      []
    )
      .filter((record) =>
        ['triple-slash-path', 'triple-slash-types'].includes(record.kind),
      )
      .map((record) => ({
        record,
        literal: null,
        sourceFile: options.sourceFile,
        generatedFilePath: options.sourceFile.fileName,
      })),
  ];
  return collectVolarCandidates({
    ...options,
    dependencies,
    mapper,
    framework: 'vue',
    identityId: options.context.identity.id,
  });
}

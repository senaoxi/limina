import type { FrameworkSemanticUnmappedGeneratedDependency } from '../framework-semantic/contracts';
import {
  enumerateGeneratedSemanticDependencies,
  type GeneratedImportCollector,
} from '../framework-semantic/generated-dependencies';
import { collectVolarCandidates } from '../framework-semantic/volar-backprojection';
import type { ImportRecord } from '../import-analysis/records';
import type {
  AstroMaterializedServiceScript,
  AstroSemanticContext,
} from './context';

export function mapAstroServiceCandidates(options: {
  collectImports: GeneratedImportCollector;
  context: AstroSemanticContext;
  directSourceRecords: ImportRecord[];
  filePath: string;
  service: AstroMaterializedServiceScript;
  sourceText: string;
  getLineStarts: () => readonly number[];
  unmapped: FrameworkSemanticUnmappedGeneratedDependency[];
}): ReturnType<typeof collectVolarCandidates> {
  const mapper = options.context.language.maps.get(
    options.service.serviceScript.code,
    options.service.sourceScript,
  );
  const dependencies = [
    ...options.context.compilerRequests.collect(
      options.context.program,
      options.service.sourceFile,
    ),
    ...enumerateGeneratedSemanticDependencies({
      collectImports: options.collectImports,
      generatedFilePath: options.service.sourceFile.fileName,
      sourceFile: options.service.sourceFile,
      tsModule: options.context.toolchain.tsModule,
    }).filter((dependency) => dependency.literal === null),
  ];
  return collectVolarCandidates({
    ...options,
    dependencies,
    mapper,
    framework: 'astro',
    identityId: options.context.identity,
    sourceFile: options.service.sourceFile,
  });
}

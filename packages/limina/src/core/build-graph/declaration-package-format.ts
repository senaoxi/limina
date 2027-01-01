import type { VueProjectSemanticIdentity, VueSourceProfile } from '#checkers';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import ts from 'typescript';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { DeclarationObservationUnavailable } from '../declaration-governance/candidate';
import { observedResolutionHost } from '../typescript-semantic/observed-resolution-host';
import { withVirtualResolutionFiles } from '../typescript-semantic/virtual-resolution-host';
import { stringifyJson } from './problems';

// TypeScript normalizes cache keys. Distinct overlay keys can differ in case,
// and resolving a parent after a link can change the physical directory.
function createPackageFormatReader(
  compiler: typeof ts,
  sourceConfig: string,
  options: ts.CompilerOptions,
) {
  const cache = compiler
    .createModuleResolutionCache(
      path.dirname(sourceConfig),
      (file) => file,
      options,
    )
    .getPackageJsonInfoCache();
  return (file: string, host: ts.ModuleResolutionHost) =>
    compiler.getImpliedNodeFormatForFile(
      file,
      normalizeAbsolutePath(file) === file ? cache : undefined,
      host,
      options,
    );
}

/** Preserve the package identity of ambiguous .d.ts outputs, including nested
 * scopes. Explicit .d.mts/.d.cts formats need no package marker. */
export function declarationPackageFiles(input: {
  sourceConfig: string;
  parsed: ts.ParsedCommandLine;
  files?: ReadonlyMap<string, string>;
  compiler?: typeof ts;
  vueProfiles?: ReadonlyMap<string, VueSourceProfile>;
}): Map<string, string> {
  const { parsed } = input;
  const compiler = input.compiler ?? ts;
  const formats = new Map<string, string>();
  if (!parsed.options.emitDeclarationOnly || parsed.options.outFile)
    return formats;
  const host = withVirtualResolutionFiles(
    observedResolutionHost(compiler, input.sourceConfig),
    input.files,
  );
  const formatOptions: ts.CompilerOptions = {
    ...parsed.options,
    moduleResolution: compiler.ModuleResolutionKind.NodeNext,
  };
  const readFormat = createPackageFormatReader(
    compiler,
    input.sourceConfig,
    formatOptions,
  );
  for (const source of parsed.fileNames) {
    const isVueInput = input.vueProfiles?.has(source) === true;
    if (
      !isVueInput &&
      (!/\.(?:tsx?|jsx?)$/.test(source) || /\.d\.ts$/.test(source))
    )
      continue;
    const outputs = compiler.getOutputFileNames(
      parsed,
      source,
      !compiler.sys.useCaseSensitiveFileNames,
    );
    // Qualified Vue profiles retain the compiler's directory projection. The
    // actual CLI reference map independently checks the resulting package scope.
    const output = isVueInput
      ? outputs[0]
      : outputs.find((file) => file.endsWith('.d.ts'));
    if (output === undefined) continue;
    const format = readFormat(isVueInput ? `${source}.d.ts` : source, host);
    if (format === undefined)
      throw new DeclarationObservationUnavailable(
        `Declaration package format is unavailable: ${source}`,
      );
    const directory = normalizeAbsolutePath(path.dirname(output));
    const type = format === compiler.ModuleKind.ESNext ? 'module' : 'commonjs';
    if (formats.has(directory) && formats.get(directory) !== type)
      throw new DeclarationObservationUnavailable(
        `Conflicting declaration package formats: ${directory}`,
      );
    formats.set(directory, type);
  }
  return packageFiles(formats);
}

interface DeclarationProvider {
  sourceConfig: string;
  executionIdentity?: VueProjectSemanticIdentity;
}

function packageLookups(
  provider: DeclarationProvider,
  files: ReadonlyMap<string, string>,
) {
  const compiler = provider.executionIdentity?.toolchain.tsModule ?? ts;
  const host = withVirtualResolutionFiles(
    observedResolutionHost(compiler, provider.sourceConfig),
    files,
  );
  const options = { moduleResolution: compiler.ModuleResolutionKind.NodeNext };
  return {
    host,
    reads: new EpochInputs(),
    source: createPackageFormatReader(compiler, provider.sourceConfig, options),
    output: createPackageFormatReader(compiler, provider.sourceConfig, options),
  };
}

export function createDeclarationPackageValidator(
  files: ReadonlyMap<string, string>,
): (
  provider: DeclarationProvider,
  sourceFile: string,
  outputFile: string,
) => void {
  const providers = new Map<
    DeclarationProvider,
    ReturnType<typeof packageLookups>
  >();
  return function validateDeclarationPackageFormat(
    provider,
    sourceFile,
    outputFile,
  ) {
    if (!outputFile.endsWith('.d.ts')) return;
    let lookups = providers.get(provider);
    if (!lookups) {
      lookups = packageLookups(provider, files);
      providers.set(provider, lookups);
    }
    const sourceProbe = provider.executionIdentity?.profilesByFileName.has(
      sourceFile,
    )
      ? `${sourceFile}.d.ts`
      : sourceFile;
    let expected: ts.ResolutionMode;
    let actual: ts.ResolutionMode;
    try {
      expected = lookups.reads.collect(() =>
        lookups.source(sourceProbe, lookups.host),
      );
      actual = lookups.reads.collect(() =>
        lookups.output(
          outputFile,
          withVirtualResolutionFiles(lookups.host, undefined, [outputFile]),
        ),
      );
    } finally {
      lookups.reads.publish();
    }
    if (expected === undefined || actual !== expected)
      throw new DeclarationObservationUnavailable(
        `Compiler reference output changes package format: ${sourceFile}; output: ${outputFile}`,
      );
  };
}

function packageFiles(
  formats: ReadonlyMap<string, string>,
): Map<string, string> {
  const retained = new Map<string, string>();
  const directories = formats
    .keys()
    .toArray()
    .sort(
      (left, right) =>
        left.length - right.length || compareCodeUnits(left, right),
    );
  for (const directory of directories) {
    const ancestor = retained
      .keys()
      .filter((candidate) => directory.startsWith(`${candidate}/`))
      .toArray()
      .sort((left, right) => right.length - left.length)[0];
    if (
      ancestor === undefined ||
      retained.get(ancestor) !== formats.get(directory)
    )
      retained.set(directory, formats.get(directory)!);
  }
  return new Map(
    [...retained].map(([directory, type]) => [
      path.join(directory, 'package.json'),
      stringifyJson({ type }),
    ]),
  );
}

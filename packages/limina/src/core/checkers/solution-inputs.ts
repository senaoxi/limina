import type { CheckerName, ResolvedLiminaInputs } from '#config/runner';
import { isDefaultTsconfigPath, type JsonObject } from '#core/tsconfig/actions';
import { createExtraFileExtensions } from '../../checker/extensions';
import { parseTypeScriptCommandLine } from '../../checker/project-base';

export const discoveryExtensions: Readonly<
  Record<CheckerName, readonly string[]>
> = {
  'vue-tsc': ['.vue'],
  'svelte-check': ['.svelte'],
  astro: ['.astro'],
  tsc: [],
  tsgo: [],
};

// Only ambiguous reference-bearing entries need a compiler probe. Inherited
// include/files can still give a candidate solution direct source roots.
export function readSolutionRoleFileNames(options: {
  checkerName?: CheckerName;
  config: ResolvedLiminaInputs;
  configPath: string;
  configObject: JsonObject;
}): readonly string[] | undefined {
  const { configObject } = options;
  if (
    !isDefaultTsconfigPath(options.configPath) ||
    !Object.hasOwn(configObject, 'references') ||
    (Array.isArray(configObject.files) && configObject.files.length > 0)
  )
    return undefined;
  const extensions =
    options.checkerName === undefined
      ? []
      : [...discoveryExtensions[options.checkerName]];
  const parse = (extensions: string[]) =>
    parseTypeScriptCommandLine({
      roleOnly: true,
      extraFileExtensions: createExtraFileExtensions(extensions),
      parseOptions: {
        allowNoInputDiagnostics: true,
        configPath: options.configPath,
        projectRootDir: options.config.rootDir,
        virtualFiles: options.config.virtualFiles,
      },
    });
  const { parsed, configuredVueExtensions } = parse(extensions);
  return parsed.fileNames.length > 0 ||
    options.checkerName !== 'vue-tsc' ||
    configuredVueExtensions.length === 0
    ? parsed.fileNames
    : parse([...extensions, ...configuredVueExtensions]).parsed.fileNames;
}

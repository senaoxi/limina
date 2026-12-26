import {
  getCompilerExtensions,
  resolveVueSourceProfile,
  type VueProjectSemanticIdentity,
} from '#checkers';
import type { CheckerName } from '#config/runner';
import { toRelativePath } from '#utils/path';
import ts from 'typescript';
import type { NativeFileIdentity } from '../../domain/analysis/native-coverage';
import type { SemanticFamily } from './checker-ownership-types';
import type { FrozenSemanticProject } from './locked-semantic-project';

export function requiresGeneratedInput(
  family: SemanticFamily,
  fileName: string,
  identity: VueProjectSemanticIdentity | undefined,
): boolean {
  if (family === 'typescript') return false;
  if (family === 'vue')
    return resolveVueSourceProfile({ fileName, identity }) !== undefined;
  const name = fileName.toLowerCase();
  return (
    name.endsWith('.svelte') ||
    (family === 'astro' && (name.endsWith('.astro') || name.endsWith('.vue')))
  );
}

function unsupportedInput(file: string, compiler: typeof ts): string {
  if (file.endsWith('.json'))
    return 'JSON inputs are disabled. Enable resolveJsonModule or remove the root.';
  const isJavaScript = getCompilerExtensions({ allowJs: true }, compiler).some(
    (extension) => file.endsWith(extension),
  );
  return isJavaScript
    ? 'JavaScript inputs are disabled. Enable allowJs or remove the root.'
    : 'This Checker does not support the file extension. Move the root to a compatible source config or correct its filename.';
}

export function sourceRootProblems(input: {
  checker: CheckerName;
  frozen: FrozenSemanticProject;
  members: readonly NativeFileIdentity[];
  rootDir: string;
}): string[] {
  const { authority, project } = input.frozen;
  const vue = project.context.vueSemanticIdentity;
  const compiler = vue?.toolchain.tsModule ?? ts;
  const extensions = getCompilerExtensions(project.options, compiler);
  const virtualFiles = vue?.virtualFiles ?? project.virtualFiles;
  const physical = new Map(
    input.members.map((member) => [member.lexicalPath, member.physical]),
  );
  const problems: string[] = [];
  for (const file of project.fileNames) {
    const binding = physical.get(file);
    let reason: string;
    if (binding?.state !== 'verified' && !virtualFiles?.has(file)) {
      reason = `Root file unavailable (${binding?.reason ?? 'missing binding'}). Restore the file or correct the root path.`;
    } else {
      const name = compiler.sys.useCaseSensitiveFileNames
        ? file
        : file.toLowerCase();
      if (
        extensions.some((extension) => name.endsWith(extension)) ||
        requiresGeneratedInput(authority.family, file, vue)
      )
        continue;
      reason = unsupportedInput(name, compiler);
    }
    problems.push(
      [
        authority.family === 'typescript'
          ? 'Native TypeScript cannot compile an explicitly selected root:'
          : 'Unsupported Checker root:',
        `  config: ${toRelativePath(input.rootDir, project.configPath)}`,
        `  file: ${toRelativePath(input.rootDir, file)}`,
        `  checker: ${input.checker}`,
        `  reason: ${reason}`,
      ].join('\n'),
    );
  }
  return problems;
}

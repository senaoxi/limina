import type { ResolvedLiminaInputs } from '#config/runner';
import type { JsonObject } from '#core/tsconfig/actions';
import { readOutputDeclaration } from './generated/config-readers';

// Present only while planning an individual output build. A diagnostic marks
// an invalid declaration even when outputOptions for that project is null.
export type BuildOutputDiagnostics = Map<string, readonly string[]>;

interface OutputProblemContext {
  buildOutputDiagnostics?: BuildOutputDiagnostics;
  problems: string[];
  sourceConfigPath: string;
}

export function recordBuildOutputProblems(
  context: OutputProblemContext,
  issues: readonly string[],
): void {
  if (issues.length === 0) return;
  const { buildOutputDiagnostics, problems, sourceConfigPath } = context;
  if (buildOutputDiagnostics === undefined) {
    problems.push(...issues);
    return;
  }
  // Discovery, promotion and projection can visit the same source config.
  const previous = buildOutputDiagnostics.get(sourceConfigPath) ?? [];
  buildOutputDiagnostics.set(sourceConfigPath, [
    ...new Set([...previous, ...issues]),
  ]);
}

export function collectOutputDeclaration(
  context: OutputProblemContext & { config: ResolvedLiminaInputs },
  configObject?: JsonObject,
): ReturnType<typeof readOutputDeclaration> {
  const declaration = readOutputDeclaration(
    context.config,
    context.sourceConfigPath,
    configObject,
  );
  // Malformed liminaOptions also makes non-output metadata unreadable.
  if (declaration.diagnostics.some(({ field }) => field === 'liminaOptions')) {
    context.problems.push(...declaration.problems);
  } else {
    recordBuildOutputProblems(context, declaration.problems);
  }
  return declaration;
}

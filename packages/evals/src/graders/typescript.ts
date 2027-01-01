// The verifier must observe the submitted project with its own pinned TypeScript.
// In particular, the Vue control and external consumers cannot use Limina's graph.
export function typescriptProject(
  project: string,
  emit: 'none' | 'javascript' | 'declarations' = 'none',
): string[] {
  const options =
    emit === 'none'
      ? { noEmit: true }
      : emit === 'declarations'
        ? { declaration: true, emitDeclarationOnly: true }
        : {};
  return [
    '--input-type=commonjs',
    '-e',
    `
const ts = require(process.argv[1]);
const host = ts.createCompilerHost({});
const config = ts.getParsedCommandLineOfConfigFile(
  require('node:path').resolve(process.argv[2]),
  JSON.parse(process.argv[3]),
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      process.stdout.write(ts.formatDiagnostic(diagnostic, host));
    },
  },
);
if (!config) {
  process.exitCode = ts.ExitStatus.DiagnosticsPresent_OutputsSkipped;
} else {
  const program = ts.createProgram({
    rootNames: config.fileNames,
    options: config.options,
    projectReferences: config.projectReferences,
    configFileParsingDiagnostics: config.errors,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  const result = program.emit();
  const errors = ts.sortAndDeduplicateDiagnostics([...diagnostics, ...result.diagnostics]);
  if (errors.length) {
    process.stdout.write(ts.formatDiagnostics(errors, host));
    process.exitCode = result.emitSkipped
      ? ts.ExitStatus.DiagnosticsPresent_OutputsSkipped
      : ts.ExitStatus.DiagnosticsPresent_OutputsGenerated;
  }
}
`,
    '/opt/limina-evals/runtime/node_modules/typescript',
    project,
    JSON.stringify(options),
  ];
}

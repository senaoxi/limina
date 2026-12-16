import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runFixtureBenchmark } from '../fixture-runner';

const generatedDiagnosticsRelativePath =
  'src/compiler/diagnosticInformationMap.generated.ts';

function ensureGeneratedDiagnostics(
  fixtureRoot: string,
  isDryRun: boolean,
): void {
  const generatedPath = path.join(
    fixtureRoot,
    generatedDiagnosticsRelativePath,
  );
  if (isDryRun || existsSync(generatedPath)) return;
  execFileSync(
    process.execPath,
    [
      'scripts/processDiagnosticMessages.mjs',
      'src/compiler/diagnosticMessages.json',
    ],
    {
      cwd: fixtureRoot,
      stdio: 'inherit',
    },
  );
  assert.ok(
    existsSync(generatedPath),
    `Expected generated diagnostics file at ${generatedPath}`,
  );
}

await runFixtureBenchmark(process.env, {
  project: 'typescript',
  usage: 'typescript [--suite graph|tsc|tsgo|all]',
  prepare: ensureGeneratedDiagnostics,
  metadata: (version) => ({
    tscVersion: version('node_modules/typescript'),
    tsgoVersion: version('node_modules/@typescript/native-preview'),
  }),
});

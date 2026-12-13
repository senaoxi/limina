import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  casesFor,
  graphCases,
  leafEdit,
  runFixtureBenchmark,
} from '../fixture-runner';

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

const edits = [leafEdit('src/tsc/tsc.ts')];
const tsc = casesFor({ kind: 'check', mode: 'tsc', edits });
const tsgo = casesFor({ kind: 'check', mode: 'tsgo', edits });

await runFixtureBenchmark(process.env, {
  checkout: 'TypeScript',
  fixtureRef: 'senaoxi/TypeScript@benchmark/limina',
  usage: 'typescript [--suite graph|tsc|tsgo|all]',
  suites: {
    all: [...graphCases, ...tsc, ...tsgo],
    graph: graphCases,
    tsc,
    tsgo,
  },
  prepare: ensureGeneratedDiagnostics,
  invocation: () => ({ timeoutMs: 600_000 }),
  metadata: (version) => ({
    tscVersion: version('node_modules/typescript'),
    tsgoVersion: version('node_modules/@typescript/native-preview'),
  }),
});

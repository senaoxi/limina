import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = import.meta.dirname;
const config = path.join(root, 'tsconfig.check.json');
function fail(diagnostic: ts.Diagnostic): never {
  throw new Error(
    ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
  );
}

const project = ts.getParsedCommandLineOfConfigFile(
  config,
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: fail,
  },
);
if (!project) throw new Error(`Unable to read ${config}`);
if (project.errors.length > 0) fail(project.errors[0]);

// Dist has its own published package boundary. Reference its actual files from
// an isolated consumer so neither its manifest nor its contents are changed.
const work = path.join(root, '.smoke');
mkdirSync(work, { recursive: true });
const consumer = mkdtempSync(path.join(work, 'public-types-'));
try {
  const relative = (file: string) =>
    path.relative(consumer, file).split(path.sep).join('/');
  const references = project.fileNames.map(
    (file) => `/// <reference path="${relative(file)}" />`,
  );
  writeFileSync(path.join(consumer, 'index.ts'), references.join('\n'));
  writeFileSync(
    path.join(consumer, 'package.json'),
    '{"private":true,"type":"module"}',
  );
  writeFileSync(
    path.join(consumer, 'limina.config.mjs'),
    'export default {};\n',
  );
  writeFileSync(
    path.join(consumer, 'tsconfig.json'),
    JSON.stringify({
      extends: relative(config),
      files: ['index.ts'],
      include: [],
      liminaOptions: { outputs: {} },
    }),
  );
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'bin/limina.js'), 'build'],
    {
      cwd: consumer,
      env: { ...process.env, LIMINA_DAEMON: 'false' },
      stdio: 'inherit',
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(consumer, { recursive: true, force: true });
}

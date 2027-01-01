import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const declarations = [
  'packages/build-tools/dist/license.d.ts',
  'packages/build-tools/dist/package-plugin.d.ts',
  'packages/gates/dist/license-policy.d.ts',
  'packages/gates/dist/privacy/index.d.ts',
  'packages/gates/dist/test-support/astro-toolchain.d.mts',
  ...readdirSync('packages/gates/src/release')
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
    .map(
      (name) =>
        `packages/gates/dist/release/${path.basename(name, '.ts')}.d.ts`,
    ),
];

const hasMissingDeclaration = declarations.some(
  (file) => !statSync(file, { throwIfNoEntry: false })?.isFile(),
);
if (hasMissingDeclaration) {
  const result = spawnSync(process.execPath, ['--run', 'build:tools'], {
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareFixture } from './install.ts';
import { installedCommand, parseProject, projects } from './projects.ts';

function checkout(
  context: TestContext,
  packageManager: string,
  scripts: Record<string, string> = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), 'limina-downstream-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      packageManager,
      scripts,
      devDependencies: { limina: '0.6.0' },
    }),
  );
  return root;
}

test('a downstream check must still invoke the installed CLI with the requested checker', (context) => {
  const task = projects.typescript.suites.tsgo[0].task;
  const root = checkout(context, 'npm@8.19.4', {
    'check:tsgo': 'limina check',
  });
  assert.throws(
    () => installedCommand(root, task),
    /Unexpected downstream script: check:tsgo/u,
  );
  const valid = checkout(context, 'npm@8.19.4', {
    'check:tsgo': 'limina check --mode tsgo',
  });
  const command = installedCommand(valid, task);
  assert.deepEqual(command.slice(-2), ['run', 'check:tsgo']);
  assert.ok(command.some((argument) => argument.endsWith('npm@8.19.4')));
});

test('fixture preparation rejects floating package managers and existing installations before writing', (context) => {
  const root = checkout(context, 'pnpm@latest');
  assert.throws(() => prepareFixture(root, 'xyflow'), /pnpm@latest/u);
  mkdirSync(path.join(root, 'node_modules'));
  assert.throws(() => prepareFixture(root, 'xyflow'), /fresh fixture/u);
});

test('graph commands use each checkout’s executable and project names cannot escape the registry', (context) => {
  const root = checkout(context, 'pnpm@12.21.0');
  assert.deepEqual(installedCommand(root, { kind: 'graph' }), [
    path.join(root, 'node_modules/.bin/limina'),
    'graph',
    'prepare',
  ]);
  assert.throws(() => parseProject('constructor'), /Expected one of/u);
  assert.throws(() => parseProject('../xyflow'), /Expected one of/u);
});

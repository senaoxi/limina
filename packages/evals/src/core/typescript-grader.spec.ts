import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { typescriptProject } from '../graders/typescript.ts';
import { typescriptRepairFiles } from '../tasks/N01.ts';

function workspace(t: TestContext) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'eval-typescript-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function write(file: string, content: string) {
    const target = path.join(cwd, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  function run(...input: Parameters<typeof typescriptProject>) {
    const commandArguments = typescriptProject(...input).map((argument) =>
      argument === '/opt/limina-evals/runtime/node_modules/typescript'
        ? fileURLToPath(import.meta.resolve('typescript'))
        : argument,
    );
    const result = spawnSync(process.execPath, commandArguments, {
      cwd,
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    assert.equal(result.stderr, '');
    return result;
  }
  return { cwd, run, write };
}

test('the grader checks a named leaf with inherited options and reports the injected error without emitting', (t) => {
  const { cwd, run, write } = workspace(t);
  write('tsconfig.json', '{"files": ["unrelated.ts"]}');
  write('strict.json', '{"compilerOptions":{"strict":true,"types":[]}}');
  write(
    'api/tsconfig.lib.json',
    '{"extends":"../strict.json","files":["index.ts"]}',
  );
  write('api/index.ts', 'export const injected: number = null;\n');
  const rejected = run('api/tsconfig.lib.json');
  assert.equal(rejected.status, 2, rejected.stdout);
  assert.match(rejected.stdout, /api\/index\.ts\(1,14\): error TS2322:/u);
  write('api/index.ts', 'export const injected: number = 3;\n');
  const repaired = run('api/tsconfig.lib.json');
  assert.equal(repaired.status, 0, repaired.stdout);
  assert.equal(existsSync(path.join(cwd, 'api', 'index.js')), false);
});

test('the TypeScript-only control rebuilds the implementation and independently emits its public declaration', async (t) => {
  const { cwd, run, write } = workspace(t);
  for (const [file, content] of Object.entries(typescriptRepairFiles))
    write(file, content);
  write('dist/greet.js', 'throw new Error("stale output");\n');
  write(
    'src/greet.ts',
    'export function greet(name: string): string { return name.trim(); }\n',
  );
  const built = run('tsconfig.json', 'javascript');
  assert.equal(built.status, 0, built.stdout);
  const implementation = path.join(cwd, 'dist', 'greet.js');
  const { greet } = (await import(pathToFileURL(implementation).href)) as {
    greet: (name: string) => string;
  };
  assert.equal(greet('  Mira '), 'Mira');
  rmSync(implementation);
  const declared = run('tsconfig.json', 'declarations');
  assert.equal(declared.status, 0, declared.stdout);
  assert.equal(existsSync(implementation), false);
  assert.match(
    readFileSync(path.join(cwd, 'dist', 'greet.d.ts'), 'utf8'),
    /greet\(name: string\): string/u,
  );
});

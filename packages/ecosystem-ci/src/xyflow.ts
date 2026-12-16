import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { managerCommand } from './manager.ts';
import { installedCommand, xyflowProducer } from './projects.ts';

interface Report {
  status: string;
  run: { result: string; startedAt: string };
  issues: { code: string; checkerName?: string }[];
}

export function checkXyflow(root: string, output: string) {
  const { packageManager } = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  );
  const [program, ...arguments_] = managerCommand(packageManager, [
    '--filter',
    '@xyflow/system',
    'run',
    'test',
  ]);
  execFileSync(program, arguments_, { cwd: root, stdio: 'inherit' });

  const file = path.join(root, xyflowProducer);
  const original = readFileSync(file, 'utf8');
  const report = path.join(root, '.limina/check/last-run.json');
  const read = (): Report => JSON.parse(readFileSync(report, 'utf8'));
  const [tool, ...command] = installedCommand(root, {
    kind: 'check',
    edits: [],
  });
  function check(stage: string, expected: number) {
    const before = read().run.startedAt;
    const result = spawnSync(tool, command, { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    copyFileSync(report, path.join(output, stage + '.json'));
    assert.equal(result.status, expected, stage);
    const snapshot = read();
    assert.notEqual(
      snapshot.run.startedAt,
      before,
      'Expected a fresh check report',
    );
    assert.equal(snapshot.status, 'completed');
    return snapshot;
  }
  try {
    writeFileSync(
      file,
      original + '\nexport const invalidAssignment: number = "incompatible";\n',
    );
    const failure = check('type-error', 1);
    assert.ok(
      failure.issues.some(
        (issue) =>
          issue.checkerName === 'tsc' &&
          issue.code === 'LIMINA_CHECKER_BUILD_FAILED',
      ),
      'Expected a tsc failure after the producer edit',
    );
  } finally {
    writeFileSync(file, original);
  }
  const restored = check('recovery', 0);
  assert.equal(restored.run.result, 'passed');
  assert.deepEqual(restored.issues, []);
}

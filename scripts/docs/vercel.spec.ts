import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

it(
  'skips Vercel builds only for unchanged site inputs since the last deployment',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const { ignoreCommand } = JSON.parse(
      readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'),
    ) as { ignoreCommand: string };
    assert.ok(ignoreCommand);
    const temporary = mkdtempSync(path.join(tmpdir(), 'limina docs '));
    const cwd = realpathSync.native(temporary);
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(path.join(cwd, 'scripts/docs'), { recursive: true });
    copyFileSync(
      new URL('ignore-build.sh', import.meta.url),
      path.join(cwd, 'scripts/docs/ignore-build.sh'),
    );
    const git = (...arguments_: string[]) =>
      execFileSync('git', arguments_, { cwd, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'Docs fixture');
    git('config', 'user.email', 'docs@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    const commit = (file: string) => {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), 'fixture');
      git('add', '.');
      git('commit', '--quiet', '-m', 'add ' + file);
      return git('rev-parse', 'HEAD');
    };
    const expectExit = (previous: string, status: number) => {
      const result = spawnSync('bash', ['-c', ignoreCommand], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, VERCEL_GIT_PREVIOUS_SHA: previous },
      });
      assert.equal(result.status, status, result.stdout + result.stderr);
    };

    const initial = commit('docs/index.md');
    const deployed = commit('packages/limina/src/index.ts');
    expectExit(initial, 0);
    expectExit('', 1);
    expectExit('HEAD', 1);
    expectExit('a'.repeat(40), 1);

    const siteChange = commit('docs/.vitepress/config.ts');
    let previous = commit('.agents/docs/infrastructure.md');
    expectExit(deployed, 1);
    expectExit(siteChange, 0);
    for (const input of [
      'packages/limina/package.json',
      'packages/gates/src/privacy/check.ts',
      'pnpm-lock.yaml',
      'vercel.json',
    ]) {
      const next = commit(input);
      expectExit(previous, 1);
      previous = next;
    }

    // A force push can remove deployed pages without editing them on the new branch.
    git('checkout', '--quiet', '--detach', initial);
    commit('packages/limina/bench/fixture.ts');
    expectExit(siteChange, 1);
    expectExit(deployed, 0);
  },
);

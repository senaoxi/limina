import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { GradingDeadline, GradingDeadlineExceeded } from './deadline.ts';

test('expired phases cannot start or accept a late successful result', async () => {
  const expired = new GradingDeadline(10);
  await delay(25);
  let isInvoked = false;
  await assert.rejects(
    expired.run(async () => {
      isInvoked = true;
      return 'green';
    }),
    GradingDeadlineExceeded,
  );
  assert.equal(isInvoked, false);
  const active = new GradingDeadline(20);
  await assert.rejects(
    active.run(async () => {
      await delay(60);
      return 'green';
    }),
    GradingDeadlineExceeded,
  );
  assert.equal(active.remaining(), 0);
  assert.throws(() => active.timeout(300_000), GradingDeadlineExceeded);
});

test('an early timer callback cannot expire an active deadline', async (t) => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deadline = new GradingDeadline(20);
  now = 100.5;
  const result = deadline.run(() => new Promise<never>(() => {}));
  let isRejected = false;
  const observed = (async () => {
    try {
      await result;
    } catch {
      isRejected = true;
    }
  })();
  now = 118.9;
  t.mock.timers.tick(19);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(deadline.remaining(), 1);
  assert.equal(isRejected, false);
  now = 119.5;
  t.mock.timers.tick(1);
  await assert.rejects(result, GradingDeadlineExceeded);
  await observed;
  assert.equal(deadline.remaining(), 0);
});

test('a late result cannot pass before the timeout callback runs', async (t) => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deadline = new GradingDeadline(20);
  await assert.rejects(
    deadline.run(async () => {
      now = 121;
      return 'green';
    }),
    GradingDeadlineExceeded,
  );
});

test('grading budgets cannot exceed the frozen maximum and commands share remaining time', async () => {
  assert.throws(() => new GradingDeadline(300_001));
  assert.throws(() => new GradingDeadline(0));
  const deadline = new GradingDeadline(1000);
  const before = deadline.timeout(300_000);
  await delay(25);
  assert.ok(deadline.timeout(300_000) < before);
  assert.equal(deadline.timeout(1), 1);
});

import { afterEach, expect, it, vi } from 'vitest';
import { daemonPolicy } from '../cli/daemon-policy';
import { isSupportsInteractiveTerminal } from '../terminal-environment';

afterEach(() => vi.unstubAllEnvs());

const signals = [undefined, '0', '1', 'true', 'TRUE', 'false'];
const enabled = new Set(['1', 'true', 'TRUE']);

it.each([undefined, 'auto', 'true', 'false'])(
  'selects daemon routing independently of output for preference %s',
  (preference) => {
    vi.stubEnv('LIMINA_DAEMON', preference);
    vi.stubEnv('NODE_OPTIONS', '');
    vi.stubEnv('TERM', 'xterm-256color');
    for (const ci of signals) {
      for (const codex of signals) {
        vi.stubEnv('CI', ci);
        vi.stubEnv('CODEX_CI', codex);
        const hasCi = enabled.has(ci ?? '');
        const hasCodex = enabled.has(codex ?? '');
        const isCaptured = hasCi || hasCodex;
        const isAutomatic = preference === undefined || preference === 'auto';
        const current = daemonPolicy();
        const trial = daemonPolicy(1000);
        const expected =
          preference === 'true'
            ? { source: 'explicit' }
            : isAutomatic && !isCaptured
              ? { source: 'automatic' }
              : undefined;
        expect(current.route).toEqual(expected);
        expect(trial.route).toEqual(
          isAutomatic && hasCodex && !hasCi
            ? { source: 'codex', timeoutMs: 1000 }
            : expected,
        );
        expect(current.disabledReason !== undefined).toBe(!expected);
        expect(
          isSupportsInteractiveTerminal(process.env, { isTTY: true }),
        ).toBe(!isCaptured);
        expect(
          isSupportsInteractiveTerminal(process.env, { isTTY: false }),
        ).toBe(false);
      }
    }
  },
);

it.each([
  '--import hook',
  '--require hook',
  '-rhook',
  '--loader=hook',
  '--experimental-loader hook',
  '--inspect-brk=0',
])(
  'retains runtime protection for %s under automatic and explicit startup',
  (option) => {
    vi.stubEnv('NODE_OPTIONS', option);
    vi.stubEnv('CI', '0');
    vi.stubEnv('CODEX_CI', '1');
    for (const preference of [undefined, 'auto', 'true']) {
      vi.stubEnv('LIMINA_DAEMON', preference);
      expect(daemonPolicy(1000).disabledReason).toContain('preloads');
      expect(daemonPolicy().disabledReason).toContain('preloads');
    }
  },
);

import readline from 'node:readline';
import { afterEach, beforeEach, vi } from 'vitest';

export const ANSI_ESCAPE = String.fromCodePoint(0x1b);
export const ANSI_PATTERN = new RegExp(
  String.raw`${ANSI_ESCAPE}\[[\d:;<=>?]*[\u0020-\u002F]*[\u0040-\u007E]`,
  'gu',
);

export function stripAnsi(value: string): string {
  return value.replaceAll(ANSI_PATTERN, '');
}

export function setTerminal(options: {
  isTTY: boolean;
  rows: number | undefined;
}): void {
  Object.defineProperties(process.stdout, {
    isTTY: { configurable: true, value: options.isTTY },
    rows: { configurable: true, value: options.rows },
  });
}

export function useTestTerminal(): void {
  const values = new Map<string, string | undefined>();
  const descriptors = new Map<string, PropertyDescriptor | undefined>();

  beforeEach(() => {
    for (const key of ['isTTY', 'rows']) {
      descriptors.set(
        key,
        Object.getOwnPropertyDescriptor(process.stdout, key),
      );
    }
    for (const key of ['CI', 'CODEX_CI', 'TERM']) {
      values.set(key, process.env[key]);
      delete process.env[key];
    }
    setTerminal({ isTTY: true, rows: 24 });
  });

  afterEach(() => {
    for (const [key, value] of values) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const stdout: object = process.stdout;
    for (const [key, descriptor] of descriptors) {
      if (descriptor === undefined)
        delete (stdout as Record<string, unknown>)[key];
      else Object.defineProperty(stdout, key, descriptor);
    }
    vi.restoreAllMocks();
  });
}

export function spyOnTerminal() {
  return {
    stdoutWrite: vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true),
    cursorTo: vi.spyOn(readline, 'cursorTo').mockImplementation(() => true),
    clearScreenDown: vi
      .spyOn(readline, 'clearScreenDown')
      .mockImplementation(() => true),
  };
}

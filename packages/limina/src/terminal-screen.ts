import readline from 'node:readline';
import { isSupportsInteractiveTerminal } from './terminal-environment';
import { isIntegerNumber } from './utils/validation/is-integer';

function canClearCliScreen(): boolean {
  return isSupportsInteractiveTerminal(process.env, process.stdout);
}

function isIntegerCliScreenRows(rows: number | undefined): rows is number {
  return isIntegerNumber(rows);
}

function resolveCliScreenRows(rows: number | undefined): number | undefined {
  if (!isIntegerCliScreenRows(rows)) {
    return undefined;
  }

  return rows >= 2 ? rows : undefined;
}

function createScreenPadding(rows: number): string {
  const repeatCount = rows - 2;
  return repeatCount > 0 ? '\n'.repeat(repeatCount) : '';
}

function writeScreenPadding(rows: number): void {
  const padding = createScreenPadding(rows);
  if (padding.length > 0) {
    process.stdout.write(padding);
  }
}

export function clearCliScreen(): void {
  if (!canClearCliScreen()) {
    return;
  }

  const rows = resolveCliScreenRows(process.stdout.rows);
  if (rows === undefined) {
    return;
  }

  writeScreenPadding(rows);
  readline.cursorTo(process.stdout, 0, 1);
  readline.clearScreenDown(process.stdout);
}

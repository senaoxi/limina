import { isEnabledEnvironmentValue } from './utils/validation/enabled-environment';

export const CLI_RESERVED_TOP_ROWS = 1;

export function isCapturedTerminalEnvironment(
  environment: NodeJS.ProcessEnv,
): boolean {
  return (
    isEnabledEnvironmentValue(environment.CI) ||
    isEnabledEnvironmentValue(environment.CODEX_CI)
  );
}

export function isSupportsInteractiveTerminal(
  environment: NodeJS.ProcessEnv,
  stdout: { isTTY?: boolean },
): boolean {
  return (
    !(!stdout.isTTY || isCapturedTerminalEnvironment(environment)) &&
    String(environment.TERM).toLowerCase() !== 'dumb'
  );
}

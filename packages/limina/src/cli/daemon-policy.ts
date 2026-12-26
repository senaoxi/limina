import { nodeOptionArguments } from '../config/pnp-runtime';
import { isCapturedTerminalEnvironment } from '../terminal-environment';

export function isDaemonEnabled(): boolean {
  return daemonDisabledReason() === undefined;
}

export function daemonDisabledReason(): string | undefined {
  // Arbitrary preload code must never be launched a second time by the server.
  const preference = process.env.LIMINA_DAEMON;
  if (preference === 'false')
    return 'LIMINA_DAEMON=false disables automatic startup. Set LIMINA_DAEMON=true to enable it.';
  const injected = nodeOptionArguments(process.env.NODE_OPTIONS ?? '');
  if (!import.meta.url.endsWith('.ts')) injected.push(...process.execArgv);
  const hasPreloads =
    Boolean(process.versions.pnp) ||
    injected.some((argument) =>
      /^(?:-r|--import|--require|--inspect|--(?:experimental-)?loader)/u.test(
        argument,
      ),
    );
  if (hasPreloads)
    return 'Automatic startup requires a Node.js process without Plug’n’Play, preloads, custom loaders or debugger flags.';
  return preference !== 'true' && isCapturedTerminalEnvironment(process.env)
    ? 'CI or CODEX_CI disables automatic startup by default. Set LIMINA_DAEMON=true to enable it.'
    : undefined;
}

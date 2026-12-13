import { nodeOptionArguments } from '../config/pnp-runtime';
import { isCapturedTerminalEnvironment } from '../terminal-environment';

export function isDaemonEnabled(): boolean {
  // Arbitrary preload code must never be launched a second time by the server.
  const preference = process.env.LIMINA_DAEMON;
  if (preference === 'false') return false;
  const injected = nodeOptionArguments(process.env.NODE_OPTIONS ?? '');
  if (!import.meta.url.endsWith('.ts')) injected.push(...process.execArgv);
  const hasPreloads =
    Boolean(process.versions.pnp) ||
    injected.some((argument) =>
      /^(?:-r|--import|--require|--inspect|--(?:experimental-)?loader)/u.test(
        argument,
      ),
    );
  return (
    !hasPreloads &&
    (preference === 'true' || !isCapturedTerminalEnvironment(process.env))
  );
}

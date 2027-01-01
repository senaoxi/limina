import { nodeOptionArguments } from '../config/pnp-runtime';
import { isEnabledEnvironmentValue } from '../utils/validation/enabled-environment';

export type DaemonRoute =
  | { readonly source: 'automatic' | 'explicit' }
  | { readonly source: 'codex'; readonly timeoutMs: number };

type DaemonPolicy =
  | { readonly route: DaemonRoute; readonly disabledReason?: never }
  | { readonly route?: never; readonly disabledReason: string };

export function hasDaemonRuntimeRestrictions(): boolean {
  // Arbitrary preload code must never be launched a second time by the server.
  const injected = nodeOptionArguments(process.env.NODE_OPTIONS ?? '');
  if (!import.meta.url.endsWith('.ts')) injected.push(...process.execArgv);
  return (
    Boolean(process.versions.pnp) ||
    injected.some((argument) =>
      /^(?:-r|--import|--require|--inspect|--(?:experimental-)?loader)/u.test(
        argument,
      ),
    )
  );
}

// The optional budget is a build-time policy choice, never a command or host
// setting. Until calibrated, callers use the existing standalone Codex default.
export function daemonPolicy(codexBudgetMs?: number): DaemonPolicy {
  const preference = process.env.LIMINA_DAEMON;
  if (preference === 'false')
    return {
      disabledReason:
        'LIMINA_DAEMON=false disables automatic startup. Set LIMINA_DAEMON=true to enable it.',
    };
  if (hasDaemonRuntimeRestrictions())
    return {
      disabledReason:
        'Automatic startup requires a Node.js process without Plug’n’Play, preloads, custom loaders or debugger flags.',
    };
  if (preference === 'true') return { route: { source: 'explicit' } };
  const isCi = isEnabledEnvironmentValue(process.env.CI);
  const isCodex = isEnabledEnvironmentValue(process.env.CODEX_CI);
  if (!isCi && !isCodex) return { route: { source: 'automatic' } };
  if (
    !isCi &&
    codexBudgetMs !== undefined &&
    (preference === undefined || preference === 'auto')
  )
    return { route: { source: 'codex', timeoutMs: codexBudgetMs } };
  return {
    disabledReason:
      'CI or CODEX_CI disables automatic startup by default. Set LIMINA_DAEMON=true to enable it.',
  };
}

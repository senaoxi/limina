export function isDaemonEnabled(): boolean {
  // Arbitrary preload code must never be launched a second time by the server.
  const hasPreloads =
    Boolean(process.env.NODE_OPTIONS) ||
    Boolean(process.versions.pnp) ||
    (!import.meta.url.endsWith('.ts') &&
      process.execArgv.some((argument) =>
        /^(?:-r|--import|--require|--inspect|--(?:experimental-)?loader)/u.test(
          argument,
        ),
      ));
  return !hasPreloads && process.env.LIMINA_DAEMON === 'true';
}

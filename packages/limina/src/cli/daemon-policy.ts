export function daemonEnabled(): boolean {
  // Arbitrary preload code must never be launched a second time by the server.
  if (
    process.env.NODE_OPTIONS ||
    process.versions.pnp ||
    (!import.meta.url.endsWith('.ts') &&
      process.execArgv.some((arg) =>
        /^(-r|--import|--require|--inspect|--(?:experimental-)?loader)/u.test(
          arg,
        ),
      ))
  )
    return false;
  return process.env.LIMINA_DAEMON === 'true';
}

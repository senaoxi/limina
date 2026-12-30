import { enableCompileCache } from 'node:module';

export function enableCliCompileCache(): void {
  // Node handles explicit directories at startup. Retrying a failed one on
  // Node 22 would use the temp directory. Cached code also reduces V8 coverage precision.
  if (!process.env.NODE_COMPILE_CACHE && !process.env.NODE_V8_COVERAGE)
    enableCompileCache();
}

export function loadCliModule<T>(load: () => Promise<T>): Promise<T> {
  enableCliCompileCache();
  return load();
}

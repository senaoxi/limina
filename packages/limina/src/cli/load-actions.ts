import { enableCompileCache } from 'node:module';
import type * as CliActions from './actions';

export function enableCliCompileCache(): void {
  // Node handles explicit directories at startup. Retrying a failed one on
  // Node 22 would use the temp directory. Cached code also reduces V8 coverage precision.
  if (!process.env.NODE_COMPILE_CACHE && !process.env.NODE_V8_COVERAGE)
    enableCompileCache();
}

export function loadCliActions(): Promise<typeof CliActions> {
  enableCliCompileCache();
  return import('./actions');
}

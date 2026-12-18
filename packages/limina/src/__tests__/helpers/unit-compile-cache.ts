import path from 'node:path';
import type { TestProject } from 'vitest/node';

export default function setup(project: TestProject): void {
  // Keep workers and their checker processes isolated. Only compiled Node
  // modules are shared, and Vitest removes the directory when the project closes.
  if (
    project.globalConfig.coverage.enabled ||
    [
      'NODE_COMPILE_CACHE',
      'NODE_DISABLE_COMPILE_CACHE',
      'NODE_COMPILE_CACHE_READONLY',
      'NODE_V8_COVERAGE',
    ].some(
      (key) =>
        process.env[key] !== undefined ||
        project.config.env?.[key] !== undefined,
    )
  ) {
    return;
  }

  project.config.env = {
    ...project.config.env,
    NODE_COMPILE_CACHE: path.join(project.tmpDir, 'node-compile-cache'),
  };
}

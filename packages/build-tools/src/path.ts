import fs, { realpathSync } from 'node:fs';
import { dirname, join } from 'pathe';

export function slash(p: string): string {
  return p.replaceAll('\\', '/');
}

const WORKSPACE_ROOT_FILES = ['pnpm-workspace.yaml', 'lerna.json'];

function hasWorkspaceRootFile(direction: string): boolean {
  return WORKSPACE_ROOT_FILES.some((f) => fs.existsSync(join(direction, f)));
}

function hasWorkspacePackageJson(direction: string): boolean {
  const p = join(direction, 'package.json');
  if (!fs.existsSync(p)) return false;
  try {
    const content = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
    return Boolean(content.workspaces);
  } catch {
    return false;
  }
}

function hasWorkspaceDenoJson(direction: string): boolean {
  for (const name of ['deno.json', 'deno.jsonc']) {
    const p = join(direction, name);
    if (!fs.existsSync(p)) continue;
    try {
      const content = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
      if (content.workspace) return true;
    } catch {
      // deno.jsonc with comments — Vite intentionally skips these
    }
  }
  return false;
}

function isWorkspaceRoot(direction: string): boolean {
  return (
    hasWorkspaceRootFile(direction) ||
    hasWorkspacePackageJson(direction) ||
    hasWorkspaceDenoJson(direction)
  );
}

const workspaceRootCache: { value: string | undefined | null } = {
  value: null,
};

/**
 * Walks up from `startDir` and returns the first directory matching a workspace
 * marker. Detection list mirrors Vite's `searchForWorkspaceRoot` (searchRoot.ts):
 * pnpm-workspace.yaml, lerna.json, package.json with `workspaces`, or
 * deno.json{c} with `workspace`. A project has at most one workspace root, so
 * the result is cached in a single slot for the process lifetime.
 */
export function findMonorepoRoot(startDirectory: string): string | undefined {
  if (workspaceRootCache.value !== null) return workspaceRootCache.value;

  let direction = realpathSync(startDirectory);
  while (true) {
    if (isWorkspaceRoot(direction)) {
      workspaceRootCache.value = direction;
      return direction;
    }
    const parent = dirname(direction);
    if (parent === direction) {
      workspaceRootCache.value = undefined;
      return undefined;
    }
    direction = parent;
  }
}

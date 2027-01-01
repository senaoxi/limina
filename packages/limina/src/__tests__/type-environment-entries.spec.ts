import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { projectDeclarationClosure } from '../core/typescript-semantic/declaration-closure';
import { collectFrameworkEnvironmentEntries } from '../core/typescript-semantic/type-environment-entries';
import { createWorkspaceSourceBoundaryFromProjects } from '../core/typescript-semantic/workspace-source-boundary';

const paths = [
  {
    name: 'POSIX',
    root: '/workspace/source.d.ts',
    rootScript: '/workspace/source.d.ts',
    environment: '/workspace/node_modules/astro/env.d.ts',
    expected: '/workspace/node_modules/astro/env.d.ts',
    local: '/workspace/types/local.d.ts',
    expectedLocal: '/workspace/types/local.d.ts',
  },
  {
    name: 'Windows',
    root: 'C:/workspace/source.d.ts',
    rootScript: String.raw`C:\workspace\source.d.ts`,
    environment: String.raw`C:\workspace\node_modules\astro\env.d.ts`,
    expected: 'C:/workspace/node_modules/astro/env.d.ts',
    local: String.raw`C:\workspace\types\local.d.ts`,
    expectedLocal: 'C:/workspace/types/local.d.ts',
  },
];

const host: ts.ModuleResolutionHost = {
  fileExists: () => true,
  readFile: vi.fn<ts.ModuleResolutionHost['readFile']>(),
};

describe.each(paths)('$name framework environment paths', (files) => {
  it('keeps owned roots out of the injected environment inventory', () => {
    const entries = collectFrameworkEnvironmentEntries({
      compiler: ts,
      host,
      rootNames: [files.root],
      scriptNames: [files.rootScript, files.environment],
    });
    expect(entries).toEqual([
      {
        kind: 'framework-environment',
        fileName: files.expected,
        origin: {
          version: 1,
          compiler: ts.version,
          route: 'type-root',
          target: files.expected,
        },
      },
    ]);
  });

  it('stops external type roots without requesting excluded declarations', () => {
    const records = vi.fn<() => undefined>();
    const closure = projectDeclarationClosure({
      configPath: files.root,
      entries: collectFrameworkEnvironmentEntries({
        compiler: ts,
        host,
        rootNames: [],
        scriptNames: [files.environment],
      }),
      boundary: createWorkspaceSourceBoundaryFromProjects([]),
      records,
      fact: () => ({ target: null, referenceRequirement: null }),
    });
    expect(closure.incomplete).toEqual([]);
    expect(closure.entryStates).toEqual([
      {
        governance: false,
        expansion: false,
        stop: 'external-public-declaration',
        membership: undefined,
      },
    ]);
    expect(records).not.toHaveBeenCalled();
  });

  it('still rejects unavailable local type-root inputs', () => {
    const closure = projectDeclarationClosure({
      configPath: files.root,
      entries: collectFrameworkEnvironmentEntries({
        compiler: ts,
        host,
        rootNames: [],
        scriptNames: [files.local],
      }),
      boundary: createWorkspaceSourceBoundaryFromProjects([]),
      records: vi.fn<() => undefined>(),
      fact: () => ({ target: null, referenceRequirement: null }),
    });
    expect(closure.incomplete).toEqual([
      {
        fileName: files.expectedLocal,
        reason: 'unavailable-declaration-input',
      },
    ]);
  });
});

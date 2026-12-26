import {
  type ExecutableBuiltinTaskName,
  isSourceKnipEnabled,
  type ResolvedLiminaConfig,
} from '#config/runner';
import type { ResourceRequest } from '../execution/resources';

const repoRead = ['repository:snapshot', 'workspace:manifest'] as const;

const sourceRead = [
  'repository:snapshot',
  'preflight:generated-graph',
  'preflight:workspace-packages',
  'preflight:package-owners',
  'preflight:workspace-dependency-declarations',
] as const;

const builtinTaskResources: Record<ExecutableBuiltinTaskName, ResourceRequest> =
  {
    'checker:build': {
      read: [
        ...repoRead,
        'preflight:generated-graph',
        'workspace:generated-files',
      ],
      write: ['checker:build-cache'],
    },
    'checker:typecheck': {
      read: [
        ...repoRead,
        'preflight:generated-graph',
        'workspace:generated-files',
      ],
      write: ['checker:typecheck-cache'],
    },
    'graph:check': {
      read: [
        ...repoRead,
        'preflight:generated-graph',
        'preflight:workspace-packages',
        'preflight:importers',
      ],
    },
    'graph:prepare': {
      read: [
        ...repoRead,
        'preflight:generated-graph',
        'workspace:generated-files',
      ],
    },
    'package:check': {
      read: [...repoRead, 'package-out'],
      write: ['package-tarball'],
    },
    'proof:check': {
      read: [
        ...repoRead,
        'preflight:generated-graph',
        'preflight:graph-project-routes',
        'preflight:checker-entry-project-routes',
        'preflight:expected-source-files',
      ],
    },
    'release:check': {
      read: [...repoRead, 'package-out'],
      write: ['release-tarball'],
    },
    'source:check': {
      read: sourceRead,
      write: ['workspace:manifest', 'workspace:temporary-files'],
    },
  };

export function getBuiltinTaskResources(
  taskName: ExecutableBuiltinTaskName,
  config: ResolvedLiminaConfig,
): ResourceRequest {
  if (
    taskName === 'source:check' &&
    Object.isFrozen(config) &&
    Object.isFrozen(config.source) &&
    !isSourceKnipEnabled(config)
  ) {
    return {
      read: [
        ...sourceRead,
        'workspace:manifest',
        'workspace:generated-files',
        'checker:build-cache',
        'checker:typecheck-cache',
      ],
    };
  }
  return builtinTaskResources[taskName];
}

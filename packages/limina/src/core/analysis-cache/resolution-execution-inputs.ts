import type { AnalysisRead } from '#utils/analysis-input';
import { hasActivePathBindingReplay } from '#utils/path-binding';
import {
  readReplayStat,
  resolvePhysicalPath,
} from '#utils/physical-file-identity';
import ts from 'typescript';
import {
  AnalysisInputDriftError,
  type InputDependency,
  type InputKind,
} from './contracts';
import {
  directoryFingerprint,
  packageManifestState,
  pathBinding,
  pathBindingHash,
  PathBindingReplay,
} from './directory-fingerprint';
import type { EpochInputs } from './epoch-inputs';
import { analysisHash } from './identity';
import { inputStat, isRegularFile } from './input-state';
import type { NativeAnalysisCache } from './native-cache';
import {
  DirectoryChildrenReplay,
  hasActiveDirectoryChildrenReplay,
  readMissingChildVersion,
} from './negative-probe';
import { typePackageInventory } from './package-inputs';
import { physicalEntry } from './physical-entry';
import { resolutionExecutionInput } from './physical-probe';

function* contextDependencies(
  cache: NativeAnalysisCache,
  queryIds: Iterable<string>,
  environment: readonly InputDependency[],
): Iterable<InputDependency> {
  yield* environment;
  for (const id of queryIds)
    yield* cache.borrowedProjectRecords.queries[id].dependencies;
}

export function bindResolutionExecutionInputs(
  scope: EpochInputs,
  cache: NativeAnalysisCache,
  queryIds: Iterable<string>,
  environment: readonly InputDependency[] = [],
): void {
  const seen = new Set<string>();
  const runInBindings = (operation: () => void): void =>
    hasActivePathBindingReplay(true)
      ? operation()
      : new PathBindingReplay({ reuseLeafBindings: true }).run(operation);
  const runInDirectories = (operation: () => void): void =>
    hasActiveDirectoryChildrenReplay()
      ? operation()
      : new DirectoryChildrenReplay().run(operation);
  runInDirectories(() => {
    runInBindings(() => {
      for (const dependency of contextDependencies(
        cache,
        queryIds,
        environment,
      )) {
        if (seen.has(dependency.inputId)) continue;
        seen.add(dependency.inputId);
        const { kind, path } = cache.inputs.records[dependency.inputId];
        const receipt = executionReceipt(
          kind,
          path,
          dependency.expectedVersion,
          cache,
        );
        if (receipt === null) continue;
        const input = resolutionExecutionInput(
          dependency.inputId,
          kind,
          path,
          receipt,
        );
        scope.bindResolution(input, cache.inputs);
      }
    });
  });
}

function isFileAtPath(this: AnalysisRead): boolean {
  return readReplayStat(this.path)?.isFile() ?? false;
}

function isDirectoryAtPath(this: AnalysisRead): boolean {
  return readReplayStat(this.path)?.isDirectory() ?? false;
}

function executionReceipt(
  kind: InputKind,
  path: string,
  version: string,
  cache: NativeAnalysisCache,
): Pick<AnalysisRead, 'value' | 'read' | 'descriptor'> | null {
  switch (kind) {
    case 'config-mtime':
    case 'affecting-mtime': {
      return {
        value: cache.inputs.observedMtime(path),
        read: () => {
          const stat = inputStat(path);
          return isRegularFile(stat) ? stat.mtimeMs : undefined;
        },
      };
    }
    case 'file':
    case 'directory': {
      return {
        value: version === analysisHash(true),
        read: kind === 'file' ? isFileAtPath : isDirectoryAtPath,
      };
    }
    case 'directories': {
      const read = () => ts.sys.getDirectories(path);
      const value = read();
      if (analysisHash(value) !== version)
        throw new AnalysisInputDriftError(path);
      return { descriptor: { kind, path }, value, read };
    }
    case 'realpath': {
      return {
        value: version,
        read: () =>
          analysisHash(readReplayStat(path) ? resolvePhysicalPath(path) : null),
      };
    }
    case 'manifest': {
      return {
        value: version,
        read: () => analysisHash(packageManifestState(path)),
      };
    }
    case 'directory-identity': {
      return {
        value: version,
        read: () => analysisHash([pathBinding(path), physicalEntry(path)]),
      };
    }
    case 'type-packages': {
      return {
        value: version,
        read: () => analysisHash(typePackageInventory(path)),
      };
    }
    case 'tree': {
      return { value: version, read: () => directoryFingerprint(path) };
    }
    case 'binding': {
      return {
        value: version,
        read: () => pathBindingHash(path, analysisHash),
      };
    }
    case 'missing-child': {
      return {
        descriptor: { kind: 'missing-child', path },
        value: version,
        read: () => readMissingChildVersion(path),
      };
    }
    default: {
      return null;
    }
  }
}

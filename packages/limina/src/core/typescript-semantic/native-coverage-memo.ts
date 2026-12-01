import type {
  NativeCoverage,
  NativeFileIdentity,
  SourceConfigCoverageIndex,
} from '../../domain/analysis/native-coverage';
import {
  freezeNativeData,
  isPublishedNativeData,
} from '../../domain/analysis/native-evidence-freeze';
import { deriveCompilerCoverage } from './compiler-coverage';
import { nativeCompilerPathPolicy } from './compiler-path-key';
import { hasSameNativeFileBinding } from './native-file-identity';

type FileKey = (file: string) => string;

const cache = new WeakMap<
  SourceConfigCoverageIndex,
  WeakMap<FileKey, NativeCoverageMemo>
>();

export function nativeCoverageMemo(
  index: SourceConfigCoverageIndex,
  fileKey: FileKey,
): NativeCoverageMemo | undefined {
  if (
    !isPublishedNativeData(index) ||
    fileKey !== nativeCompilerPathPolicy().key
  )
    return undefined;

  let policies = cache.get(index);
  if (policies === undefined) {
    policies = new WeakMap();
    cache.set(index, policies);
  }
  let memo = policies.get(fileKey);
  if (memo === undefined) {
    memo = new NativeCoverageMemo(index, fileKey);
    policies.set(fileKey, memo);
  }
  return memo;
}

class NativeCoverageMemo {
  readonly #identities = new Map<string, WeakRef<NativeFileIdentity>>();
  readonly #coverage = new WeakMap<NativeFileIdentity, NativeCoverage>();
  readonly #index: SourceConfigCoverageIndex;
  readonly #fileKey: FileKey;

  constructor(index: SourceConfigCoverageIndex, fileKey: FileKey) {
    this.#index = index;
    this.#fileKey = fileKey;
  }

  // The host observes the binding in its own analysis scope before calling this.
  publish(observed: NativeFileIdentity): NativeFileIdentity {
    if (observed.physical.state === 'unavailable')
      return freezeNativeData(observed);
    const path = observed.lexicalPath;
    const previous = this.#identities.get(path)?.deref();
    if (
      previous?.physical.state === 'verified' &&
      previous.physical.inputVersion === observed.physical.inputVersion &&
      hasSameNativeFileBinding(previous, observed)
    )
      return previous;
    const file = freezeNativeData(observed);
    this.#identities.set(path, new WeakRef(file));
    return file;
  }

  get(file: NativeFileIdentity): NativeCoverage {
    const previous = this.#coverage.get(file);
    if (previous !== undefined) return previous;
    const coverage = deriveCompilerCoverage(this.#index, file, this.#fileKey);
    if (file.physical.state === 'verified') this.#coverage.set(file, coverage);
    return coverage;
  }
}

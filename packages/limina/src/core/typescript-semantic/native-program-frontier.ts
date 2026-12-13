import { normalizeAbsolutePath } from '#utils/path';
import type {
  NativeCoverage,
  NativeFileIdentity,
  SourceConfigCoverageIndex,
} from '../../domain/analysis/native-coverage';
import {
  decideNativeFrontier,
  type NativeFrontierDecision,
} from '../../domain/analysis/native-evidence';
import {
  hasDeclarationRegions,
  inDeclarationRegion,
} from '../declaration-governance/regions';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { deriveCompilerCoverage } from './compiler-coverage';
import { nativeCompilerPathPolicy } from './compiler-path-key';
import type { TypeScriptSemanticProject } from './contracts';
import { nativeCoverageMemo } from './native-coverage-memo';
import { NativeIdentityObservations } from './native-identity-observations';

export interface NativeSourceAttempt {
  readonly file: NativeFileIdentity;
  readonly coverage: NativeCoverage;
  readonly decision: NativeFrontierDecision;
}

/**
 * The host consults this before SourceFile creation. No libraries, declarations,
 * reference outputs or support importers bypass Source Config Coverage.
 */
export class NativeProgramFrontier {
  readonly #observations = new Map<string, NativeSourceAttempt>();
  readonly #attempts = new Map<string, NativeSourceAttempt>();
  readonly #coverageMemo: ReturnType<typeof nativeCoverageMemo>;
  readonly fileKey: (file: string) => string;
  readonly isProjectRoot: (file: string) => boolean;
  readonly identities: NativeIdentityObservations;
  readonly configId: string;
  readonly declarationScope?: 'regions' | 'standalone';
  readonly index: SourceConfigCoverageIndex;
  readonly validation?: TypeScriptSemanticProject['declarationContextValidation'];

  constructor(
    configId: string,
    roots: readonly string[],
    index: SourceConfigCoverageIndex,
    validation?: TypeScriptSemanticProject['declarationContextValidation'],
    fileKey: (file: string) => string = nativeCompilerPathPolicy().key,
    role?: 'type-evidence',
  ) {
    const coverageMemo = nativeCoverageMemo(index, fileKey);
    this.#coverageMemo = coverageMemo;
    this.identities = new NativeIdentityObservations(
      index.inputVersion,
      coverageMemo?.publish.bind(coverageMemo),
    );
    this.configId = configId;
    this.index = index;
    this.validation = validation;
    if (role === undefined && validation === undefined)
      this.declarationScope = hasDeclarationRegions(index)
        ? 'regions'
        : 'standalone';
    this.fileKey = fileKey;
    const rootKeys = new Set(roots.map(fileKey));
    this.isProjectRoot = (file) => rootKeys.has(fileKey(file));
  }

  inspect(fileName: string): NativeSourceAttempt {
    const path = normalizeAbsolutePath(fileName);
    const prior = this.#observations.get(path);
    if (prior !== undefined) return prior;
    const file = this.identities.read(path);
    const coverage =
      this.#coverageMemo === undefined
        ? deriveCompilerCoverage(this.index, file, this.fileKey)
        : this.#coverageMemo.get(file);
    const observation = {
      file,
      coverage,
      decision: decideNativeFrontier({
        consumerConfigId: this.validation?.sourceConfig ?? this.configId,
        root: this.isProjectRoot(file.lexicalPath),
        kind: isDeclarationFile(file.lexicalPath)
          ? 'declaration'
          : 'implementation',
        coverage,
      }),
    };
    // All load channels, including compiler-selected replacement libraries,
    // share this decision. Resolution and Coverage survive a region stop.
    if (
      this.declarationScope === 'regions' &&
      observation.decision.action === 'expand' &&
      observation.decision.basis === 'consumer-declaration' &&
      inDeclarationRegion(this.index, path) === false
    )
      observation.decision = {
        action: 'stop',
        reason: 'outside-declaration-region',
      };
    if (
      this.validation?.allowedDeclarations.some(
        (file) => this.fileKey(file) === this.fileKey(path),
      ) &&
      isDeclarationFile(path) &&
      coverage.members.length > 0 &&
      coverage.completeness === 'complete'
    )
      observation.decision = { action: 'expand', basis: 'covered-declaration' };
    this.#observations.set(path, observation);
    return observation;
  }

  allow(fileName: string): boolean {
    const attempt = this.inspect(fileName);
    this.#attempts.set(attempt.file.lexicalPath, attempt);
    return attempt.decision.action === 'expand';
  }

  get attempts(): readonly NativeSourceAttempt[] {
    return this.#attempts.values().toArray();
  }
}

import type { ResolvedLiminaInputs } from '#config/runner';
import { ancestorDirectories } from '#utils/ancestor-directories';
import {
  assertLogicalChainSafe,
  authenticateMutationAuthority,
  authorityFingerprint,
  captureTrustedBaseIdentity,
  createExplicitMutationAuthority,
  createMechanicalExactMutationAuthority,
  type MutationAuthority,
  MutationBoundaryError,
  type TrustedBaseIdentity,
} from '#utils/mutation-boundary';
import type { LogicalChainMemo } from '#utils/mutation/authority-chain';
import { mutationAuthorityBrand } from '#utils/mutation/boundary-types';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import type { LiminaCheckIssue } from '../../../../check-reporting/snapshot';
import {
  createWorkspaceIssue,
  displayWorkspacePath,
  isInsideOrEqual,
} from '../shared';
import type { WorkspaceOutputMutationAuthority } from '../types';

export interface OutputAuthorityPassContext {
  readonly logicalChainMemo: LogicalChainMemo;
  readonly selectTrustedBase: (outputRoot: string) => string | null;
  readonly trustedBaseCache: Map<string, Promise<TrustedBaseIdentity>>;
}

function createTrustedBaseSelector(
  configRoot: string,
  activatedPackageRoots: readonly string[],
): (outputRoot: string) => string | null {
  const candidates = new Set<string>([normalizeAbsolutePath(configRoot)]);
  for (const root of activatedPackageRoots) {
    candidates.add(normalizeAbsolutePath(root));
  }
  return (outputRoot) => {
    for (const ancestor of ancestorDirectories(outputRoot)) {
      if (candidates.has(ancestor)) return ancestor;
    }
    return null;
  };
}

/**
 * Strictly scoped to one `createValidatedOutputAuthorities` call. Never shared
 * across separate validation runs so trusted-base drift and logical-chain
 * changes are always detected on re-entry.
 */
export function createOutputAuthorityPassContext(
  config: ResolvedLiminaInputs,
  activatedPackageRoots: readonly string[],
): OutputAuthorityPassContext {
  return {
    logicalChainMemo: {
      verifiedAuthorities: new Set(),
      verifiedDirectories: new Map(),
    },
    selectTrustedBase: createTrustedBaseSelector(
      config.rootDir,
      activatedPackageRoots,
    ),
    trustedBaseCache: new Map(),
  };
}

function selectExplicitOutputTrustedBase(options: {
  activatedPackageRoots: readonly string[];
  configRoot: string;
  outputRoot: string;
}): string | null {
  return createTrustedBaseSelector(
    options.configRoot,
    options.activatedPackageRoots,
  )(options.outputRoot);
}

function cachedTrustedBaseIdentity(
  trustedBaseLogicalPath: string,
  cache: Map<string, Promise<TrustedBaseIdentity>>,
): Promise<TrustedBaseIdentity> {
  let pending = cache.get(trustedBaseLogicalPath);
  if (pending === undefined) {
    pending = captureTrustedBaseIdentity(trustedBaseLogicalPath);
    cache.set(trustedBaseLogicalPath, pending);
  }
  return pending;
}

async function createPassExplicitMutationAuthority(options: {
  generation: string;
  logicalMutationRoot: string;
  passContext: OutputAuthorityPassContext;
  trustedBaseLogicalPath: string;
}): Promise<MutationAuthority> {
  if (
    !isInsideOrEqual(
      options.trustedBaseLogicalPath,
      options.logicalMutationRoot,
    )
  ) {
    throw new MutationBoundaryError(
      `Exact mutation root is outside its explicit trusted base: ${options.logicalMutationRoot}.`,
    );
  }
  const trustedBaseIdentity = await cachedTrustedBaseIdentity(
    options.trustedBaseLogicalPath,
    options.passContext.trustedBaseCache,
  );
  const canonicalMutationRoot = normalizeAbsolutePath(
    path.join(
      trustedBaseIdentity.canonicalPath,
      path.relative(
        options.trustedBaseLogicalPath,
        options.logicalMutationRoot,
      ),
    ),
  );
  const authority: MutationAuthority = Object.freeze({
    [mutationAuthorityBrand]: true as const,
    canonicalMutationRoot,
    generation: options.generation,
    logicalMutationRoot: options.logicalMutationRoot,
    scope: 'directory' as const,
    trustedBaseCanonicalPath: trustedBaseIdentity.canonicalPath,
    trustedBaseIdentity,
    trustedBaseLogicalPath: options.trustedBaseLogicalPath,
  });
  authenticateMutationAuthority(authority);
  // Trusted-base identity was just captured in this single validation pass.
  // Mark it verified in the pass-local memo while still checking every output's
  // relative logical symlink chain via assertLogicalChainSafe (I10).
  options.passContext.logicalChainMemo.verifiedAuthorities.add(
    authorityFingerprint(authority),
  );
  await assertLogicalChainSafe({
    authority,
    memo: options.passContext.logicalChainMemo,
    targetKind: 'directory',
    targetPath: options.logicalMutationRoot,
  });
  return authority;
}

export async function createWorkspaceOutputMutationAuthority(options: {
  activatedPackageRoots: readonly string[];
  config: ResolvedLiminaInputs;
  declaringSourceConfig: string;
  outputRoot: string;
  passContext?: OutputAuthorityPassContext;
  workspaceGeneration: string;
}): Promise<WorkspaceOutputMutationAuthority> {
  const outputRoot = normalizeAbsolutePath(options.outputRoot);
  const trustedBase =
    options.passContext === undefined
      ? selectExplicitOutputTrustedBase({
          activatedPackageRoots: options.activatedPackageRoots,
          configRoot: options.config.rootDir,
          outputRoot,
        })
      : options.passContext.selectTrustedBase(outputRoot);
  const authority =
    trustedBase === null
      ? await createMechanicalExactMutationAuthority({
          generation: options.workspaceGeneration,
          logicalMutationRoot: outputRoot,
          scope: 'directory',
        })
      : options.passContext === undefined
        ? await createExplicitMutationAuthority({
            generation: options.workspaceGeneration,
            logicalMutationRoot: outputRoot,
            scope: 'directory',
            trustedBasePath: trustedBase,
          })
        : await createPassExplicitMutationAuthority({
            generation: options.workspaceGeneration,
            logicalMutationRoot: outputRoot,
            passContext: options.passContext,
            trustedBaseLogicalPath: trustedBase,
          });
  return Object.freeze({
    authority,
    declaringSourceConfig: normalizeAbsolutePath(options.declaringSourceConfig),
    outputRoot,
    workspaceGeneration: options.workspaceGeneration,
  });
}

export function createOutputAuthorityIssue(options: {
  config: ResolvedLiminaInputs;
  declaredAt: string;
  error: unknown;
  outputRoot: string;
}): LiminaCheckIssue {
  const reason =
    options.error instanceof MutationBoundaryError
      ? options.error.message
      : `Unable to authenticate the output mutation root: ${String(options.error)}`;
  return createWorkspaceIssue({
    code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
    config: options.config,
    evidence: [
      `declaration: ${displayWorkspacePath(options.config.rootDir, options.declaredAt)}`,
      `output root: ${displayWorkspacePath(options.config.rootDir, options.outputRoot)}`,
    ],
    filePath: options.declaredAt,
    fix: 'Choose a dedicated output path whose existing parent chain contains no symlink or junction.',
    reason,
    title: 'Workspace output root is structurally unsafe',
  });
}

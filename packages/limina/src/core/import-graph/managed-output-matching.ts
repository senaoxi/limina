import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import type {
  ManagedOutputMatch,
  ManagedOutputProjectContext,
  NormalizedManagedOutputProjectContext,
} from './managed-output-types';

const isWindows = process.platform === 'win32';
const declarationSuffixes = ['.d.mts', '.d.cts', '.d.ts'] as const;
const preferredSourceExtensionOrder = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.vue',
  '.svelte',
  '.js',
  '.jsx',
] as const;

interface PrecomputedContextExtensions {
  readonly exactSourceExtensions: readonly string[];
  readonly orderedBySuffix: ReadonlyMap<string, readonly string[]>;
}

const contextExtensionCache = new WeakMap<
  NormalizedManagedOutputProjectContext,
  PrecomputedContextExtensions
>();

export function getDeclarationSuffix(filePath: string): string | null {
  for (const suffix of declarationSuffixes) {
    if (filePath.endsWith(suffix)) {
      return suffix;
    }
  }
  return null;
}

function isDeclarationFamilyExtension(extension: string): boolean {
  return declarationSuffixes.includes(
    extension as (typeof declarationSuffixes)[number],
  );
}

function normalizeExtension(extension: string): string | null {
  const trimmed = extension.trim();

  if (trimmed.length === 0) {
    return null;
  }

  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

function getDeclarationPreferredExtensions(
  declarationSuffix: string,
): readonly string[] {
  const preferredBySuffix: Readonly<Record<string, readonly string[]>> = {
    '.d.cts': ['.cts'],
    '.d.mts': ['.mts'],
  };

  return preferredBySuffix[declarationSuffix] ?? [];
}

function shouldAppendExtension(options: {
  available: ReadonlySet<string>;
  extension: string;
  ordered: readonly string[];
}): boolean {
  return (
    options.available.has(options.extension) &&
    !options.ordered.includes(options.extension)
  );
}

function appendAvailableExtensions(options: {
  available: ReadonlySet<string>;
  candidates: Iterable<string>;
  ordered: string[];
}): void {
  for (const extension of options.candidates) {
    if (shouldAppendExtension({ ...options, extension })) {
      options.ordered.push(extension);
    }
  }
}

function createSourceExtensionOrder(
  declarationSuffix: string,
  extensionSet: ReadonlySet<string>,
): readonly string[] {
  const orderedExtensions: string[] = [];
  const candidateGroups: readonly Iterable<string>[] = [
    getDeclarationPreferredExtensions(declarationSuffix),
    preferredSourceExtensionOrder,
    extensionSet,
  ];

  for (const candidates of candidateGroups) {
    appendAvailableExtensions({
      available: extensionSet,
      candidates,
      ordered: orderedExtensions,
    });
  }

  return orderedExtensions;
}

function precomputeContextExtensions(
  extensions: readonly string[],
): PrecomputedContextExtensions {
  const extensionSet = new Set<string>();
  for (const raw of extensions) {
    const normalized = normalizeExtension(raw);
    if (normalized !== null && !isDeclarationFamilyExtension(normalized)) {
      extensionSet.add(normalized);
    }
  }
  const orderedBySuffix = new Map<string, readonly string[]>();
  for (const suffix of declarationSuffixes) {
    orderedBySuffix.set(
      suffix,
      createSourceExtensionOrder(suffix, extensionSet),
    );
  }
  return {
    exactSourceExtensions: [...extensionSet],
    orderedBySuffix,
  };
}

function getPrecomputedContextExtensions(
  context: NormalizedManagedOutputProjectContext,
): PrecomputedContextExtensions {
  let precomputed = contextExtensionCache.get(context);
  if (precomputed === undefined) {
    precomputed = precomputeContextExtensions(context.extensions);
    contextExtensionCache.set(context, precomputed);
  }
  return precomputed;
}

export function normalizeManagedOutputContext(
  context: ManagedOutputProjectContext,
): NormalizedManagedOutputProjectContext {
  const normalized: NormalizedManagedOutputProjectContext = {
    checkerName: context.checkerName,
    extensions: context.extensions
      .map(normalizeExtension)
      .filter((extension): extension is string => extension !== null),
    outputOptions: {
      outDir: normalizeAbsolutePath(context.outputOptions.outDir),
      rootDir: normalizeAbsolutePath(context.outputOptions.rootDir),
    },
    ownedFileNames: new Set(context.ownedFileNames.map(normalizeAbsolutePath)),
    sourceConfigPath: normalizeAbsolutePath(context.sourceConfigPath),
  };
  contextExtensionCache.set(
    normalized,
    precomputeContextExtensions(normalized.extensions),
  );
  return normalized;
}

function mapDeclarationPathToSourceRoot(
  outDirectory: string,
  rootDirectory: string,
  declarationFilePath: string,
): string {
  if (!isWindows && declarationFilePath.codePointAt(0) === 47) {
    if (outDirectory === '/') {
      const relativeDeclarationPath = declarationFilePath.slice(1);
      return rootDirectory === '/'
        ? `/${relativeDeclarationPath}`
        : `${rootDirectory}/${relativeDeclarationPath}`;
    }
    if (
      declarationFilePath.length > outDirectory.length &&
      declarationFilePath.codePointAt(outDirectory.length) === 47 &&
      declarationFilePath.startsWith(outDirectory)
    ) {
      const relativeDeclarationPath = declarationFilePath.slice(
        outDirectory.length + 1,
      );
      return rootDirectory === '/'
        ? `/${relativeDeclarationPath}`
        : `${rootDirectory}/${relativeDeclarationPath}`;
    }
  }
  const relativeDeclarationPath = path.relative(
    outDirectory,
    declarationFilePath,
  );
  return normalizeAbsolutePath(
    path.resolve(rootDirectory, relativeDeclarationPath),
  );
}

function isExactSourcePath(
  sourceBasePath: string,
  exactSourceExtensions: readonly string[],
): boolean {
  for (const extension of exactSourceExtensions) {
    if (sourceBasePath.endsWith(extension)) {
      return true;
    }
  }
  return false;
}

export function resolveManagedOutputContextMatchInside(
  context: NormalizedManagedOutputProjectContext,
  declarationFilePath: string,
  declarationSuffix: string,
): ManagedOutputMatch | 'ambiguous' | null {
  const mappedDeclarationPath = mapDeclarationPathToSourceRoot(
    context.outputOptions.outDir,
    context.outputOptions.rootDir,
    declarationFilePath,
  );
  const sourceBasePath = mappedDeclarationPath.slice(
    0,
    -declarationSuffix.length,
  );
  const { exactSourceExtensions, orderedBySuffix } =
    getPrecomputedContextExtensions(context);
  const owned = context.ownedFileNames;

  let matchedPath: string | undefined;
  if (
    isExactSourcePath(sourceBasePath, exactSourceExtensions) &&
    owned.has(sourceBasePath)
  ) {
    matchedPath = sourceBasePath;
  }

  const orderedExtensions = orderedBySuffix.get(declarationSuffix);
  if (orderedExtensions !== undefined) {
    for (const extension of orderedExtensions) {
      const candidate = `${sourceBasePath}${extension}`;
      if (!owned.has(candidate)) {
        continue;
      }
      if (matchedPath === undefined) {
        matchedPath = candidate;
      } else if (matchedPath !== candidate) {
        return 'ambiguous';
      }
    }
  }

  if (matchedPath === undefined) {
    return null;
  }

  return {
    checkerName: context.checkerName,
    declarationFilePath,
    mappedSourceFilePath: matchedPath,
    sourceConfigPath: context.sourceConfigPath,
  };
}

export function resolveManagedOutputContextMatch(
  context: NormalizedManagedOutputProjectContext,
  declarationFilePath: string,
  declarationSuffix: string,
): ManagedOutputMatch | 'ambiguous' | null {
  return isPathInsideDirectory(
    declarationFilePath,
    context.outputOptions.outDir,
  )
    ? resolveManagedOutputContextMatchInside(
        context,
        declarationFilePath,
        declarationSuffix,
      )
    : null;
}

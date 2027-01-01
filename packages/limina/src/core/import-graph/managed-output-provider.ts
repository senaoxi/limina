import { normalizeAbsolutePath, normalizedParentDirectory } from '#utils/path';
import { encodeData } from '../analysis-cache/data-codec';
import { analysisHash } from '../analysis-cache/identity';
import {
  getDeclarationSuffix,
  normalizeManagedOutputContext,
  resolveManagedOutputContextMatchInside,
} from './managed-output-matching';
import type {
  ManagedOutputDeclarationLookup,
  ManagedOutputDeclarationProvider,
  ManagedOutputMatch,
  ManagedOutputProjectContext,
  NormalizedManagedOutputProjectContext,
} from './managed-output-types';

export type {
  ManagedOutputDeclarationLookup,
  ManagedOutputDeclarationProvider,
  ManagedOutputProjectContext,
} from './managed-output-types';

const lookupIdentities = new WeakMap<ManagedOutputDeclarationLookup, string>();
const lookupContexts = new WeakMap<
  ManagedOutputDeclarationLookup,
  readonly NormalizedManagedOutputProjectContext[]
>();
export function managedOutputLookupIdentity(
  lookup: ManagedOutputDeclarationLookup | undefined,
): string | undefined {
  if (lookup === undefined) {
    return 'no-managed-output-lookup';
  }
  let identity = lookupIdentities.get(lookup);
  if (identity !== undefined) {
    return identity;
  }
  const normalizedContexts = lookupContexts.get(lookup);
  if (normalizedContexts === undefined) {
    return undefined;
  }
  identity = analysisHash(encodeData(normalizedContexts));
  lookupIdentities.set(lookup, identity);
  lookupContexts.delete(lookup);
  return identity;
}

function indexContextsByOutDirectory(
  contexts: readonly NormalizedManagedOutputProjectContext[],
): Map<string, NormalizedManagedOutputProjectContext[]> {
  const contextsByOutDirectory = new Map<
    string,
    NormalizedManagedOutputProjectContext[]
  >();
  for (const context of contexts) {
    const outDirectory = context.outputOptions.outDir;
    const bucket = contextsByOutDirectory.get(outDirectory);
    if (bucket === undefined) {
      contextsByOutDirectory.set(outDirectory, [context]);
    } else {
      bucket.push(context);
    }
  }
  return contextsByOutDirectory;
}

function sortCheckerNames(
  checkerNames: readonly string[],
  preferredCheckerName?: string,
): string[] {
  if (checkerNames.length <= 1) {
    return [...checkerNames];
  }
  return [...checkerNames].sort((left, right) => {
    if (left === preferredCheckerName) {
      return -1;
    }

    return right === preferredCheckerName ? 1 : left.localeCompare(right);
  });
}

function collectContextMatches(options: {
  contextsByOutDirectory: ReadonlyMap<
    string,
    readonly NormalizedManagedOutputProjectContext[]
  >;
  declarationFilePath: string;
  declarationSuffix: string;
}): ManagedOutputMatch[] | null {
  let matchedSourceConfigPath: string | undefined;
  let matchedSourceFilePath: string | undefined;
  let matches: ManagedOutputMatch[] | undefined;

  let currentDirectory = options.declarationFilePath;
  while (true) {
    const bucket = options.contextsByOutDirectory.get(currentDirectory);
    if (bucket !== undefined) {
      for (const context of bucket) {
        const match = resolveManagedOutputContextMatchInside(
          context,
          options.declarationFilePath,
          options.declarationSuffix,
        );
        if (match === 'ambiguous') {
          return null;
        }
        if (match === null) {
          continue;
        }
        if (matches === undefined) {
          matchedSourceConfigPath = match.sourceConfigPath;
          matchedSourceFilePath = match.mappedSourceFilePath;
          matches = [match];
        } else if (
          match.sourceConfigPath === matchedSourceConfigPath &&
          match.mappedSourceFilePath === matchedSourceFilePath
        ) {
          matches.push(match);
        } else {
          return null;
        }
      }
    }
    const parentDirectory = normalizedParentDirectory(currentDirectory);
    if (parentDirectory === currentDirectory) {
      break;
    }
    currentDirectory = parentDirectory;
  }

  return matches ?? null;
}

function resolveManagedOutputDeclaration(options: {
  contextsByOutDirectory: ReadonlyMap<
    string,
    readonly NormalizedManagedOutputProjectContext[]
  >;
  declarationFilePath: string;
  preferredCheckerName: string | undefined;
}): ManagedOutputDeclarationProvider | null {
  if (options.contextsByOutDirectory.size === 0) {
    return null;
  }

  const normalizedDeclarationFilePath = normalizeAbsolutePath(
    options.declarationFilePath,
  );
  const declarationSuffix = getDeclarationSuffix(normalizedDeclarationFilePath);

  if (declarationSuffix === null) {
    return null;
  }

  const matches = collectContextMatches({
    contextsByOutDirectory: options.contextsByOutDirectory,
    declarationFilePath: normalizedDeclarationFilePath,
    declarationSuffix,
  });

  if (matches === null || matches.length === 0) {
    return null;
  }

  const firstMatch = matches[0]!;
  return {
    checkerNames: sortCheckerNames(
      matches.map((match) => match.checkerName),
      options.preferredCheckerName,
    ),
    declarationFilePath: normalizedDeclarationFilePath,
    mappedSourceFilePath: firstMatch.mappedSourceFilePath,
    reason: 'owned-source',
    sourceConfigPath: firstMatch.sourceConfigPath,
  };
}

export function createManagedOutputDeclarationLookup(
  contexts: readonly ManagedOutputProjectContext[],
): ManagedOutputDeclarationLookup {
  const normalizedContexts = contexts.map(normalizeManagedOutputContext);
  const contextsByOutDirectory =
    indexContextsByOutDirectory(normalizedContexts);

  const lookup: ManagedOutputDeclarationLookup = {
    resolve(
      declarationFilePath: string,
      preferredCheckerName?: string,
    ): ManagedOutputDeclarationProvider | null {
      return resolveManagedOutputDeclaration({
        contextsByOutDirectory,
        declarationFilePath,
        preferredCheckerName,
      });
    },
  };
  lookupContexts.set(lookup, normalizedContexts);
  return lookup;
}

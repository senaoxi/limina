import { isDefaultTsconfigPath } from 'limina/internal/core/build-graph/generated/config-readers';
import {
  createLiminaTsconfigSchemaPath,
  type JsonObject,
  resolveReferencePath,
} from 'limina/internal/core/tsconfig/actions';
import { normalizeAbsolutePath } from 'limina/internal/utils/path';
import { isPlainRecord } from 'limina/internal/utils/values';
import { existsSync, readdirSync } from 'node:fs';
import path from 'pathe';
import { normalizeDeclarations } from './declarations';
import { type MigrationPlanningState, planningView } from './planning-state';
import { relativeConfigPath } from './transform';
import type { MigrationTarget } from './types';

type ReferenceEdge = Record<string, unknown> & { path: string };

function isReferenceEdge(value: unknown): value is ReferenceEdge {
  return (
    isPlainRecord(value) &&
    typeof value.path === 'string' &&
    value.path.trim() !== ''
  );
}

export function isInsideOrSameDirectory(
  parentDirectory: string,
  childDirectory: string,
): boolean {
  const relative = path.relative(parentDirectory, childDirectory);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

function collectDirectoryEntryNames(
  directory: string,
  state: MigrationPlanningState,
): Set<string> {
  const used = new Set<string>();
  try {
    for (const entry of readdirSync(directory)) used.add(entry.toLowerCase());
  } catch {
    // Directory readability is validated separately during transaction preparation.
  }
  for (const existing of [
    ...state.objects.keys(),
    ...state.createdConfigs.keys(),
    ...state.failedInputs.keys(),
  ]) {
    if (path.dirname(existing) === directory) {
      used.add(path.basename(existing).toLowerCase());
    }
  }
  return used;
}

function allocateSplitSourcePath(
  configPath: string,
  state: MigrationPlanningState,
): string {
  const directory = path.dirname(configPath);
  const usedNames = collectDirectoryEntryNames(directory, state);
  let index = 0;
  while (true) {
    const fileName =
      index === 0 ? 'tsconfig.source.json' : `tsconfig.source${index}.json`;
    const candidate = normalizeAbsolutePath(path.join(directory, fileName));
    if (!usedNames.has(fileName.toLowerCase()) && !existsSync(candidate)) {
      return candidate;
    }
    index += 1;
  }
}

function partitionMixedReferences(options: {
  configPath: string;
  rawReferences: unknown;
  state: MigrationPlanningState;
}): {
  externalEdges: ReferenceEdge[];
  membershipEdges: ReferenceEdge[];
  membershipTargets: string[];
} {
  const rawList = Array.isArray(options.rawReferences)
    ? options.rawReferences
    : [];
  const baseDirectory = path.dirname(options.configPath);
  const membershipEdges: ReferenceEdge[] = [];
  const membershipTargets: string[] = [];
  const externalEdges: ReferenceEdge[] = [];
  const seenMembershipTargets = new Set<string>();

  for (const item of rawList) {
    if (!isReferenceEdge(item)) continue;
    const resolvedPath = resolveReferencePath(options.configPath, item.path);
    const isRetainedDownwardMember =
      resolvedPath !== options.configPath &&
      options.state.objects.has(resolvedPath) &&
      isInsideOrSameDirectory(baseDirectory, path.dirname(resolvedPath));
    if (isRetainedDownwardMember) {
      if (!seenMembershipTargets.has(resolvedPath)) {
        seenMembershipTargets.add(resolvedPath);
        membershipEdges.push(structuredClone(item));
        membershipTargets.push(resolvedPath);
      }
      continue;
    }
    externalEdges.push(structuredClone(item));
  }

  return { externalEdges, membershipEdges, membershipTargets };
}

function buildSplitSourceTarget(options: {
  externalEdges: ReferenceEdge[];
  originalTarget: MigrationTarget;
  splitPath: string;
}): MigrationTarget {
  const splitConfigObject = structuredClone(
    options.originalTarget.configObject,
  );
  if (options.externalEdges.length > 0) {
    splitConfigObject.references = options.externalEdges;
  } else {
    delete splitConfigObject.references;
  }
  return {
    configObject: splitConfigObject,
    configPath: options.splitPath,
    effectiveConfig: options.originalTarget.effectiveConfig,
    isLiminaSolution: false,
    isTypeScriptSolution: false,
    originalBytes: Buffer.alloc(0),
    originalContent: '',
  };
}

function splitMixedEntry(
  state: MigrationPlanningState,
  configPath: string,
  splitSolutions: Set<string>,
): void {
  if (
    !isDefaultTsconfigPath(configPath) ||
    state.blockedTargets.has(configPath)
  )
    return;
  const target = state.targets.get(configPath);
  if (!target || target.isTypeScriptSolution) return;
  const { externalEdges, membershipEdges, membershipTargets } =
    partitionMixedReferences({
      configPath,
      rawReferences: target.configObject.references,
      state,
    });
  if (membershipEdges.length === 0) return;

  const splitPath = allocateSplitSourcePath(configPath, state);
  const splitObject = structuredClone(state.objects.get(configPath)!);
  splitObject.$schema = createLiminaTsconfigSchemaPath(
    state.config.rootDir,
    splitPath,
  );
  const solutionObject: JsonObject = {
    $schema: createLiminaTsconfigSchemaPath(state.config.rootDir, configPath),
    files: [],
    references: [
      { path: relativeConfigPath(configPath, splitPath) },
      ...membershipEdges,
    ],
  };

  state.targets.set(
    splitPath,
    buildSplitSourceTarget({
      externalEdges,
      originalTarget: target,
      splitPath,
    }),
  );
  state.objects.set(splitPath, splitObject);
  state.createdConfigs.set(splitPath, { fromConfigPath: configPath });

  state.targets.set(configPath, {
    ...target,
    isLiminaSolution: true,
    isTypeScriptSolution: true,
  });
  state.objects.set(configPath, solutionObject);
  state.records.push({
    configPath,
    kind: 'split-mixed-source',
    original: target.configObject,
    message:
      'Split mixed default tsconfig.json into pure solution and source leaf.',
    details: {
      membershipTargets,
      sourceConfigPath: splitPath,
    },
  });
  splitSolutions.add(configPath);
}

function renormalizeSourceDeclarations(state: MigrationPlanningState): void {
  const view = planningView(state);
  const validTargets = new Set(
    state.objects
      .keys()
      .filter((file) => !state.targets.get(file)!.isTypeScriptSolution),
  );
  for (const file of validTargets) {
    const object = state.objects.get(file)!;
    if (object.liminaOptions === undefined) continue;
    normalizeDeclarations({
      config: view,
      configPath: file,
      object,
      validTargets,
      records: state.records,
    });
  }
}

export function splitMixedSources(state: MigrationPlanningState): Set<string> {
  const splitSolutions = new Set<string>();
  const candidates = state.objects
    .keys()
    .toArray()
    .sort((left, right) => Number(left > right) - Number(left < right));
  for (const file of candidates) {
    splitMixedEntry(state, file, splitSolutions);
  }
  if (splitSolutions.size === 0) return splitSolutions;
  state.paths = [
    ...new Set([...state.paths, ...state.createdConfigs.keys()]),
  ].sort((left, right) => Number(left > right) - Number(left < right));
  renormalizeSourceDeclarations(state);
  return splitSolutions;
}

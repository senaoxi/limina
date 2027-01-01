import { createHash } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import type {
  PrepareResponse,
  SerializedPreparedGraph,
} from './compute-snapshot';
import type { Message, MessageServerTiming } from './protocol';

type GraphHeader = Omit<
  SerializedPreparedGraph,
  'executionInputData' | 'generatedFiles'
>;
type SnapshotHeader = Omit<PrepareResponse, 'graph'> & {
  readonly graph: GraphHeader;
};

interface IndexedPreparation {
  readonly kind: 'prepared' | 'consumer-prepared';
  readonly id: string;
  readonly response: SnapshotHeader;
  readonly indexed: Buffer;
  readonly digest: string;
  readonly serverTiming?: MessageServerTiming;
}

function checksum(
  kind: IndexedPreparation['kind'],
  id: string,
  { snapshotId, generation, graph }: SnapshotHeader,
  indexed: Buffer,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        kind,
        id,
        snapshotId,
        generation,
        graph.purpose,
        graph.artifactPlan.desiredRevision,
      ]),
    )
    .update(indexed)
    .digest('hex');
}

function findSharedPrefixLength(lists: Iterable<readonly string[]>): number {
  let prefix: readonly string[] | undefined;
  let prefixLength = 0;
  let count = 0;
  for (const list of lists) {
    count++;
    if (prefix === undefined) {
      prefix = list;
      prefixLength = list.length;
      continue;
    }
    if (list === prefix) continue;
    const limit = Math.min(prefixLength, list.length);
    let matched = 0;
    while (matched < limit && prefix[matched] === list[matched]) {
      matched++;
    }
    prefixLength = matched;
    if (prefixLength === 0) return 0;
  }
  return count >= 2 ? prefixLength : 0;
}

function indexSlice(
  list: readonly string[],
  start: number,
  index: (path: string) => number,
): number[] {
  const length = list.length - start;
  if (length <= 0) return [];
  const result: number[] = Array.from({ length });
  for (let offset = 0; offset < length; offset += 1) {
    result[offset] = index(list[start + offset]!);
  }
  return result;
}

// V8 shares objects within a frame, but sends each repeated string in full.
function indexFields({
  executionInputData,
  generatedFiles,
  artifactPlan,
}: Pick<
  SerializedPreparedGraph,
  'executionInputData' | 'generatedFiles' | 'artifactPlan'
>) {
  const paths: string[] = [];
  const ids = new Map<string, number>();
  const indexedLists = new WeakMap<readonly string[], number[]>();
  const index = (path: string) => {
    let id = ids.get(path);
    if (id === undefined) {
      id = paths.length;
      ids.set(path, id);
      paths.push(path);
    }
    return id;
  };
  const indexList = (list: readonly string[]): number[] => {
    let encoded = indexedLists.get(list);
    if (encoded === undefined) {
      encoded = list.map(index);
      indexedLists.set(list, encoded);
    }
    return encoded;
  };
  const {
    byGeneratedConfig,
    bySourceConfig,
    frameworkBySourceConfig,
    vueBySourceConfig,
    ...rest
  } = executionInputData;
  const generated = [...byGeneratedConfig].map(
    ([config, entry]) =>
      [
        config,
        {
          paths: indexList(entry.paths),
          stagedFiles: indexList(entry.stagedFiles),
          vuePaths: indexList(entry.vuePaths),
        },
      ] as const,
  );
  const sourcePrefixLength = findSharedPrefixLength(bySourceConfig.values());
  const firstSourceList = bySourceConfig.values().next().value;
  const sourcePrefix =
    firstSourceList !== undefined && sourcePrefixLength > 0
      ? indexSlice(firstSourceList.slice(0, sourcePrefixLength), 0, index)
      : [];
  const source = [...bySourceConfig].map(
    ([config, list]) =>
      [
        config,
        sourcePrefixLength > 0
          ? indexSlice(list, sourcePrefixLength, index)
          : indexList(list),
      ] as const,
  );
  const frameworkPrefixLength = findSharedPrefixLength(
    frameworkBySourceConfig.values(),
  );
  const firstFrameworkList = frameworkBySourceConfig.values().next().value;
  const frameworkPrefix =
    firstFrameworkList !== undefined && frameworkPrefixLength > 0
      ? indexSlice(firstFrameworkList.slice(0, frameworkPrefixLength), 0, index)
      : [];
  const framework = [...frameworkBySourceConfig].map(
    ([config, list]) =>
      [
        config,
        frameworkPrefixLength > 0
          ? indexSlice(list, frameworkPrefixLength, index)
          : indexList(list),
      ] as const,
  );
  const vue = [...vueBySourceConfig].map(
    ([config, entry]) =>
      [config, { ...entry, inputPaths: indexList(entry.inputPaths) }] as const,
  );
  if (artifactPlan.changes.length === 0)
    return {
      paths,
      generated,
      sourcePrefix,
      source,
      frameworkPrefix,
      framework,
      vue,
      rest,
      files: generatedFiles,
    };
  // Match V8's native Map view. Iterating the virtual overlay would read
  // lazy manifests that already travel in the artifact plan.
  const files = new Map<string, string | number>(
    Map.prototype.entries.call(generatedFiles),
  );
  for (const [position, change] of artifactPlan.changes.entries()) {
    if (change.status === 'delete') continue;
    const { path, content } = change.artifact;
    if (typeof content === 'string' && files.get(path) === content)
      files.set(path, position);
  }
  return {
    paths,
    generated,
    sourcePrefix,
    source,
    frameworkPrefix,
    framework,
    vue,
    rest,
    files,
  };
}

export function projectSnapshot(
  message: Message,
): Message | IndexedPreparation {
  if (
    (message.kind !== 'prepared' && message.kind !== 'consumer-prepared') ||
    !('graph' in message.response) ||
    !message.response.graph
  )
    return message;
  const snapshot = message.response.graph;
  let references = 0;
  if (snapshot.generatedFiles.size < 256) {
    const {
      byGeneratedConfig,
      bySourceConfig,
      frameworkBySourceConfig,
      vueBySourceConfig,
    } = snapshot.executionInputData;
    for (const entry of byGeneratedConfig.values())
      references +=
        entry.paths.length + entry.stagedFiles.length + entry.vuePaths.length;
    for (const list of bySourceConfig.values()) references += list.length;
    for (const list of frameworkBySourceConfig.values())
      references += list.length;
    for (const entry of vueBySourceConfig.values())
      references += entry.inputPaths.length;
    if (references < 1024) return message;
  }
  const { executionInputData, generatedFiles, ...graph } = snapshot;
  const fields = indexFields({
    executionInputData,
    generatedFiles,
    artifactPlan: graph.artifactPlan,
  });
  if (references > 0 && fields.paths.length * 2 > references) return message;
  const response = { ...message.response, graph };
  const indexed = serialize(fields);
  return {
    kind: message.kind,
    id: message.id,
    response,
    indexed,
    digest: checksum(message.kind, message.id, response, indexed),
    ...(message.serverTiming !== undefined && {
      serverTiming: message.serverTiming,
    }),
  };
}

export function restoreSnapshot(
  message: Message | IndexedPreparation,
): Message {
  if (!('indexed' in message)) {
    if (
      (message.kind === 'prepared' || message.kind === 'consumer-prepared') &&
      'graph' in message.response &&
      message.response.graph &&
      (!message.response.graph.executionInputData ||
        !(message.response.graph.generatedFiles instanceof Map))
    ) {
      throw new Error('Missing daemon snapshot projection.');
    }
    return message;
  }
  const { kind, id, response, indexed, digest } = message;
  const { graph } = response;
  if (
    (kind !== 'prepared' && kind !== 'consumer-prepared') ||
    (graph.purpose !== 'complete' &&
      !(kind === 'prepared' && graph.purpose === 'producer-build')) ||
    !Buffer.isBuffer(indexed) ||
    checksum(kind, id, response, indexed) !== digest
  ) {
    throw new Error('Invalid daemon snapshot projection.');
  }
  const {
    paths,
    generated,
    sourcePrefix,
    source,
    frameworkPrefix,
    framework,
    vue,
    rest,
    files,
  } = deserialize(indexed) as ReturnType<typeof indexFields>;
  if (
    !Array.isArray(paths) ||
    !Array.isArray(generated) ||
    !Array.isArray(sourcePrefix) ||
    !Array.isArray(source) ||
    !Array.isArray(frameworkPrefix) ||
    !Array.isArray(framework) ||
    !Array.isArray(vue) ||
    !(files instanceof Map)
  ) {
    throw new TypeError('Invalid daemon snapshot tables.');
  }
  const lookup = (index: number) => {
    const path = paths[index];
    if (
      typeof path !== 'string' ||
      index < 0 ||
      index >= paths.length ||
      !Number.isSafeInteger(index) ||
      path.length === 0
    ) {
      throw new Error('Invalid daemon snapshot path reference.');
    }
    return path;
  };
  const decodedLists = new WeakMap<readonly number[], string[]>();
  const restoreList = (indices: readonly number[]): string[] => {
    const cached = decodedLists.get(indices);
    if (cached !== undefined) {
      return cached.slice();
    }
    const restored = indices.map(lookup);
    decodedLists.set(indices, restored);
    return restored.slice();
  };
  const restoredSourcePrefix =
    sourcePrefix.length > 0 ? sourcePrefix.map(lookup) : undefined;
  const restoredFrameworkPrefix =
    frameworkPrefix.length > 0 ? frameworkPrefix.map(lookup) : undefined;
  const restoreWithPrefix = (
    prefix: readonly string[] | undefined,
    tail: readonly number[],
  ): string[] => {
    if (prefix === undefined) return restoreList(tail);
    return tail.length === 0
      ? prefix.slice()
      : [...prefix, ...tail.map(lookup)];
  };
  const executionInputData = {
    ...rest,
    byGeneratedConfig: new Map(
      generated.map(
        ([config, entry]) =>
          [
            config,
            {
              paths: restoreList(entry.paths),
              stagedFiles: restoreList(entry.stagedFiles),
              vuePaths: restoreList(entry.vuePaths),
            },
          ] as const,
      ),
    ),
    bySourceConfig: new Map(
      source.map(
        ([config, list]) =>
          [config, restoreWithPrefix(restoredSourcePrefix, list)] as const,
      ),
    ),
    frameworkBySourceConfig: new Map(
      framework.map(
        ([config, list]) =>
          [config, restoreWithPrefix(restoredFrameworkPrefix, list)] as const,
      ),
    ),
    vueBySourceConfig: new Map(
      vue.map(
        ([config, entry]) =>
          [
            config,
            { ...entry, inputPaths: restoreList(entry.inputPaths) },
          ] as const,
      ),
    ),
  };
  const generatedFiles = new Map<string, string>();
  for (const [path, value] of files) {
    if (typeof value === 'string') {
      generatedFiles.set(path, value);
      continue;
    }
    const change = graph.artifactPlan.changes[value];
    if (
      !change ||
      change.status === 'delete' ||
      !Number.isSafeInteger(value) ||
      change.artifact.path !== path ||
      typeof change.artifact.content !== 'string'
    ) {
      throw new Error('Invalid daemon snapshot artifact reference.');
    }
    generatedFiles.set(path, change.artifact.content);
  }
  return {
    kind,
    id,
    response: {
      ...response,
      graph: { ...graph, executionInputData, generatedFiles },
    },
    ...(message.serverTiming !== undefined && {
      serverTiming: message.serverTiming,
    }),
  };
}

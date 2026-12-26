import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';

export {
  collectSourceKnipWorkspaceConfigs,
  formatSourceKnipWorkspaceField,
  type SourceKnipWorkspaceConfigRecord,
} from './workspace-config';

export type KnipGeneratedGraphSlice = Pick<
  GeneratedTsconfigGraphResult,
  'generatedFiles' | 'generatedKnipConfigs' | 'generatedKnipDiagnostics'
>;

interface VirtualKnipConfig {
  readonly compilerOptions?: unknown;
  readonly extends?: unknown;
  readonly references?: readonly { readonly path?: unknown }[];
}

interface ResolvedKnipConfig {
  readonly compilerOptions: unknown;
  readonly extended: string | undefined;
  readonly references: readonly string[];
}

export type KnipConfigReader = (file: string) => ResolvedKnipConfig | null;

export function createKnipConfigReader(
  generatedFiles: ReadonlyMap<string, string>,
): KnipConfigReader {
  const parsed = new Map<string, ResolvedKnipConfig>();
  return (file) => {
    const cached = parsed.get(file);
    if (cached) return cached;
    const content = generatedFiles.get(file);
    if (content === undefined) return null;
    const config = JSON.parse(content) as VirtualKnipConfig;
    const directory = path.dirname(file);
    const resolve = (value: string) =>
      normalizeAbsolutePath(path.resolve(directory, value));
    const extended =
      typeof config.extends === 'string' ? resolve(config.extends) : undefined;
    const references: string[] = [];
    if (config.references !== undefined) {
      for (const reference of config.references) {
        if (typeof reference.path === 'string')
          references.push(resolve(reference.path));
      }
    }
    const result = {
      compilerOptions: config.compilerOptions,
      extended,
      references,
    };
    parsed.set(file, result);
    return result;
  };
}

export function collectKnipConfigClosure(
  references: readonly string[],
  readConfig: KnipConfigReader,
): string[] {
  const seen = new Set<string>();
  const pending = references.map(normalizeAbsolutePath);
  let cursor = 0;
  while (cursor < pending.length) {
    const file = pending[cursor++];
    if (seen.has(file)) continue;
    seen.add(file);
    const config = readConfig(file);
    if (!config) continue;
    if (config.extended !== undefined) pending.push(config.extended);
    for (const reference of config.references) pending.push(reference);
  }
  return [...seen].sort(compareCodeUnits);
}

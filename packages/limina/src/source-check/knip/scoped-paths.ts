import { toRelativePath } from '#utils/path';
import { isPlainRecord } from '#utils/values';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'pathe';
import { hashGovernanceInput } from '../../governance/digests';
import type { KnipConfig } from './types';
import type { OwnerSourceModuleSet } from './unused/types';

// Knip folds path mappings of all solution references into a single table.
// Keep a private spelling per project and key in Knip's compiler only. A
// missing key in another project must not inherit this project's mapping.
// Knip still decides which files are reachable and how to resolve each alias.
const compiler = String.raw`
const scopes = new Map(input.scopes);
function compile(code, file) {
  const aliases = scopes.get(file.replaceAll('\\', '/'));
  if (!aliases) return code;
  for (const {fileName,pos} of ts.preProcessFile(code,true,true).importedFiles.reverse()) {
    if (fileName.startsWith('.') || fileName.startsWith('/')) continue;
    const match = aliases.find(([key])=>{
      const star = key.indexOf('*');
      return star<0 ? fileName===key : fileName.startsWith(key.slice(0,star)) && fileName.endsWith(key.slice(star+1));
    });
    if (match) code = code.slice(0,pos+1)+match[1]+code.slice(pos+1);
  }
  return code;
}
export default {
  ...input.config, compilers: {
    ...input.config.compilers,
    ...Object.fromEntries(input.extensions.map(ext=>[ext,compile])),
  }
};
`;

export function renderKnipConfig(
  config: KnipConfig,
  workspace: string,
  directory: string,
  modules: readonly OwnerSourceModuleSet[],
): { file: string; text: string; scoped?: boolean } {
  const projects = modules.flatMap((set) => set.projects);
  const tables = new Set(
    projects.map((project) => JSON.stringify(project.paths)),
  );
  const fields = config.workspaces?.[workspace];
  if (!fields || tables.size <= 1)
    return { file: 'knip.json', text: JSON.stringify(config) };
  const paths = { ...(isPlainRecord(fields.paths) && fields.paths) };
  const namespace = hashGovernanceInput([directory, [...tables]]).slice(0, 12);
  const scopes: [string, [string, string][]][] = [];
  const extensions = new Set<string>();
  const implementations = new Set(modules.flatMap((set) => set.files));
  for (const [index, project] of projects.entries()) {
    const aliases: [string, string][] = [];
    for (const [key, targets] of Object.entries(project.paths)) {
      if (Object.hasOwn(paths, key)) continue;
      const prefix = `@limina/knip-${namespace}/${index}/${aliases.length}/`;
      aliases.push([key, prefix]);
      paths[prefix + key] = targets.map((file) =>
        toRelativePath(directory, file),
      );
    }
    // TypeScript prefers the exact key, then the longest prefix before '*'.
    const priority = (key: string) =>
      key.includes('*') ? key.indexOf('*') : Infinity;
    aliases.sort(([a], [b]) => priority(b) - priority(a));
    if (aliases.length === 0) continue;
    for (const file of project.members) {
      if (!implementations.has(file)) continue;
      scopes.push([file, aliases]);
      extensions.add(path.extname(file));
    }
  }
  const input = JSON.stringify({
    config: {
      ...config,
      workspaces: { ...config.workspaces, [workspace]: { ...fields, paths } },
    },
    scopes,
    extensions: [...extensions],
  });
  const ts = pathToFileURL(
    createRequire(import.meta.url).resolve('typescript'),
  ).href;
  return {
    file: 'knip.mjs',
    scoped: true,
    text: `import ts from ${JSON.stringify(ts)};\nconst input = JSON.parse(${JSON.stringify(input)});\n${compiler}`,
  };
}

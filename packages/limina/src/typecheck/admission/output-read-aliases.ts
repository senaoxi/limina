import { isInsideNodeModules } from '#utils/path';
import { PathBindingReplay, pathLinkBindings } from '#utils/path-binding';
import { canonicalProjectedPathSync } from '#utils/physical-file-identity';
import path from 'pathe';
import { AnalysisInputDriftError } from '../../core/analysis-cache/contracts';

interface OutputReadAlias {
  readonly logical: string;
  readonly physical: string;
  readonly links: string;
}

// A workspace export can be probed through node_modules before its declaration
// exists. Only match exact projected files through existing directory links.
// No alias is ever passed to the compiler or granted mutation authority.
export function captureOutputReadAliases(
  inputs: ReadonlySet<string>,
  outputs: ReadonlySet<string>,
): OutputReadAlias[] {
  if (outputs.size === 0) return [];
  const aliases: OutputReadAlias[] = [];
  const names = new Set([...outputs].map((file) => path.basename(file)));
  new PathBindingReplay().run(() => {
    for (const logical of inputs) {
      if (!isInsideNodeModules(logical) || !names.has(path.basename(logical)))
        continue;
      const links = pathLinkBindings(logical);
      if (links.length === 0 || links[0][0] === logical) continue;
      const physical = canonicalProjectedPathSync(logical);
      if (physical !== logical && outputs.has(physical))
        aliases.push({ logical, physical, links: JSON.stringify(links) });
    }
  });
  return aliases;
}

export function includeStableReadAliases(
  outputs: Set<string>,
  aliases: readonly OutputReadAlias[],
): void {
  for (const { logical, physical, links } of aliases) {
    if (!outputs.has(physical)) continue;
    if (
      canonicalProjectedPathSync(logical) !== physical ||
      JSON.stringify(pathLinkBindings(logical)) !== links
    )
      throw new AnalysisInputDriftError(logical);
    outputs.add(logical);
  }
}

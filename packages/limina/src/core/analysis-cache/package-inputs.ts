import { compareCodeUnits } from '#utils/collections';
import { readReplayStat } from '#utils/physical-file-identity';
import { readdirSync } from 'node:fs';
import path from 'pathe';
import { packageManifestState, pathBinding } from './directory-fingerprint';

import { physicalEntry } from './physical-entry';

/**
TypeScript enumerates immediate type packages. Their declaration trees are trusted until --force.
*/
export function typePackageInventory(
  root: string,
  observe?: (file: string, shouldCheckContents: boolean) => void,
): unknown {
  observe?.(root, true);
  const directory = readReplayStat(root);
  const packages = directory?.isDirectory()
    ? readdirSync(root)
        .sort(compareCodeUnits)
        .flatMap((name) => {
          if (name.startsWith('.')) return [];
          const member = path.join(root, name);
          observe?.(member, false);
          if (!readReplayStat(member)?.isDirectory()) return [];
          const manifest = path.join(member, 'package.json');
          observe?.(manifest, true);
          return [
            [
              name,
              pathBinding(member),
              physicalEntry(member),
              packageManifestState(manifest),
            ],
          ];
        })
    : [];
  return [pathBinding(root), physicalEntry(root), packages];
}

export function packageLocation(file: string): string | undefined {
  const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)(?:\/|$)/.exec(file);
  return match?.[1];
}

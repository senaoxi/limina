import type { PackageOwner } from '#core/workspace/actions';
import type { PackageOwnerIdentity } from '../../../core/workspace/owner-identity';

export interface KnipSourceProject {
  configPath: string;
  configClosure: string[];
  checkers: string[];
  members: string[];
  paths: Record<string, string[]>;
  outDir?: string;
  rootDir?: string;
}

export interface OwnerSourceModuleSet {
  projects: KnipSourceProject[];
  files: string[];
  owner: PackageOwner;
  ownerIdentity: PackageOwnerIdentity;
}

export interface UnusedModuleConfig {
  entryPatternsByOwnerIdentity: Map<PackageOwnerIdentity, string[]>;
  ignoredKeys: Set<string>;
}

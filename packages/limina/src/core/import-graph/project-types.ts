import type {
  AstroConfigClosureEntry,
  AstroSemanticProject,
  CheckerProjectParseContext,
  VueProjectSemanticIdentity,
} from '#checkers';
import type ts from 'typescript';
import type { LockedSemanticAuthority } from '../build-graph/checker-ownership-types';
import type { SvelteSemanticProject } from '../svelte-semantic/types';

export interface ProjectInfo {
  executionConfigPath?: string;
  virtualFiles?: ReadonlyMap<string, string>;
  analysisGeneration: number;
  astroSemanticProject?: AstroSemanticProject;
  checkerPresets: CheckerProjectParseContext['checkerPresets'];
  configClosure: AstroConfigClosureEntry[];
  configPath: string;
  extensions: string[];
  fileNames: string[];
  ownedFileNames: string[];
  options: ts.CompilerOptions;
  references: Set<string>;
  resolverConfigPath: string;
  resolverProjectReferences: readonly ts.ProjectReference[];
  semanticAuthority?: LockedSemanticAuthority;
  svelteSemanticProject?: SvelteSemanticProject;
  vueSemanticIdentity?: VueProjectSemanticIdentity;
}

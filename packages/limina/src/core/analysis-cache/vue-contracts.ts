import type { VueProjectSemanticIdentity } from '#checkers';
import type { CheckerRequestInventory } from '../../domain/analysis/declaration-governance';
import type { NativeCoverage } from '../../domain/analysis/native-coverage';
import type {
  FrameworkSemanticDependencyPreparation,
  FrameworkSemanticEvidence,
} from '../framework-semantic/contracts';
import type {
  ImportRecord,
  ImportRecordKind,
} from '../import-analysis/records';
import type { TypeEvidence } from '../type-evidence/cache';
import type { DeclarationEntry } from '../typescript-semantic/declaration-closure';
import type { VueDependencyObservation } from '../vue-semantic/dependency-observation';
import type { InputDependency } from './contracts';
import type { DataNode } from './data-codec';
import type { TypeEnvironmentRecord } from './type-environment';
import type { VUE_ANALYSIS_ADAPTER } from './vue-identity';

export interface VueQueryResults {
  'request-inventory': CheckerRequestInventory;
  'compiler-source': ImportRecord[];
  'type-environment-entries': DeclarationEntry[];
  'support-inputs': { filePath: string; records: ImportRecord[] }[];
  'dependency-observation': VueDependencyObservation;
  preparation: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >;
  'runtime-preparation': VueQueryResults['preparation'];
  'runtime-source-syntax':
    | {
        mode: 'compiler-source';
        overrides?: [number, ImportRecordKind, number][];
      }
    | { mode: 'explicit'; records: ImportRecord[] };
  'runtime-resolution': {
    resolutionMode: 'default' | 'import' | 'require';
    target: Omit<FrameworkSemanticEvidence, 'identityId'>['target'];
  };
  resolution: Omit<FrameworkSemanticEvidence, 'identityId'>;
  evidence: Exclude<TypeEvidence, { kind: 'unsupported-checker' }>;
}
export type VueQueryKind = keyof VueQueryResults;
export const VUE_QUERY_KINDS: readonly VueQueryKind[] = [
  'request-inventory',
  'compiler-source',
  'preparation',
  'runtime-preparation',
  'runtime-source-syntax',
  'runtime-resolution',
  'resolution',
  'evidence',
  'dependency-observation',
  'support-inputs',
  'type-environment-entries',
];

export interface VueQuery<K extends VueQueryKind> {
  identity: VueProjectSemanticIdentity;
  kind: K;
  request: unknown;
  fromModuleReceipt?: () => VueQueryResults[K] | undefined;
  collect: () => VueQueryResults[K] | undefined;
}
export interface VueQueryRecord {
  kind: VueQueryKind;
  data: DataNode;
}
export interface VueModuleRecord {
  members: string[];
  dependencies: InputDependency[];
  result: DataNode;
  targetOwners: string[] | null;
}
export interface VueDeclarationCoverageReceipt {
  allowed: boolean;
  state: NativeCoverage['state'];
  completeness: NativeCoverage['completeness'];
  members: string[];
}
export interface VueContextRecord {
  adapter: typeof VUE_ANALYSIS_ADAPTER;
  project: { configPath: string; sourceConfigPath?: string };
  identity: DataNode;
  dependencies: InputDependency[];
  environment: TypeEnvironmentRecord;
  members: string[];
  generated: Record<string, string>;
  declarationCoverage: Record<string, VueDeclarationCoverageReceipt>;
  queries: Record<string, VueQueryRecord>;
  queryIds: string[];
  moduleResolutions: Record<string, VueModuleRecord>;
  moduleContextId: string;
  complete: boolean;
}

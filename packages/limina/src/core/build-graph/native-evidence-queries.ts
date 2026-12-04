import type ts from 'typescript';
import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { freezeNativeData } from '../../domain/analysis/native-evidence-freeze';
import { nativeDeclarationObservations } from '../declaration-governance/evidence';
import type { CandidateBuildPlan } from './analysis-admission';
import { expandOwnership } from './checker-ownership-pages';
import type { EvidencePurpose } from './evidence-reader';
import { assessRelations } from './native-compilation-assessment';
import { moduleRequests, plainModules } from './native-module-requests';
import {
  declarationInputs,
  incrementalInputs,
  unresolvedRequests,
} from './native-request-selection';

type Bound<Operation> = Operation extends (
  snapshot: NativeEvidenceSnapshot,
  ...parameters: infer Inputs
) => infer Result
  ? (...parameters: Inputs) => Result
  : never;

interface NativePageQueries {
  failureDetails(): readonly string[];
  readonly ownership: Bound<typeof expandOwnership>;
  readonly declarations: Bound<typeof nativeDeclarationObservations>;
  readonly assess: Bound<typeof assessRelations>;
  hasObligations(configs: ReadonlySet<string>): boolean;
  hasObservedPartition(): boolean;
  inactiveRequests(ids: ReadonlySet<string>): readonly string[];
  inactiveObligations(ids: ReadonlySet<string>): readonly string[];
  readonly moduleRequests: Bound<typeof moduleRequests>;
  readonly plainModules: Bound<typeof plainModules>;
  readonly declarationInputs: Bound<typeof declarationInputs>;
  readonly incrementalInputs: Bound<typeof incrementalInputs>;
  readonly unresolvedRequests: Bound<typeof unresolvedRequests>;
}

export function nativePageQueries(
  read: (purpose: EvidencePurpose) => NativeEvidenceSnapshot,
): NativePageQueries {
  return Object.freeze({
    failureDetails() {
      return Object.freeze(
        read('source').failures.map((failure) => failure.detail),
      );
    },
    ownership(...arguments_: Parameters<NativePageQueries['ownership']>) {
      const rows = expandOwnership(read('source'), ...arguments_);
      Object.freeze(rows);
      return rows;
    },
    declarations() {
      return freezeNativeData(nativeDeclarationObservations(read('source')));
    },
    assess(
      candidate: CandidateBuildPlan,
      result: Parameters<typeof assessRelations>[2],
    ) {
      assessRelations(read('candidate'), candidate, result);
    },
    hasObligations(configs: ReadonlySet<string>) {
      return read('execution').obligations.some((row) =>
        configs.has(row.consumerConfigId),
      );
    },
    hasObservedPartition() {
      return read('source').completeness.some((row) => row.state !== 'gap');
    },
    inactiveRequests(ids: ReadonlySet<string>) {
      return Object.freeze(
        read('candidate')
          .requests.filter((row) => ids.has(row.id))
          .map((row) => row.id),
      );
    },
    inactiveObligations(ids: ReadonlySet<string>) {
      return inactiveObligationIds(read('source'), ids);
    },
    moduleRequests(context: string, inactive: ReadonlySet<string>) {
      return moduleRequests(read('projection'), context, inactive);
    },
    plainModules(
      roots: ReadonlySet<string>,
      options: ts.CompilerOptions,
      inactive: ReadonlySet<string>,
    ) {
      return plainModules(read('projection'), roots, options, inactive);
    },
    declarationInputs(seeds: ReadonlySet<string>) {
      return declarationInputs(read('projection'), seeds);
    },
    incrementalInputs(context: string) {
      return incrementalInputs(read('execution'), context);
    },
    unresolvedRequests(contexts: ReadonlyMap<string, NativeEvidenceContext>) {
      return unresolvedRequests(read('execution'), contexts);
    },
  });
}

export function inactiveObligationIds(
  snapshot: NativeEvidenceSnapshot,
  inactive: ReadonlySet<string>,
): readonly string[] {
  const ids: string[] = [];
  for (const row of snapshot.obligations)
    if (
      row.requestIds.length > 0 &&
      row.requestIds.every((id) => inactive.has(id))
    )
      ids.push(row.id);
  return Object.freeze(ids);
}

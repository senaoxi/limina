import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';
import type { CompilationInputs } from './compilation-prerequisite';
import { assessRelations } from './native-compilation-assessment';
import { inactiveObligationIds } from './native-evidence-queries';
import { unresolvedRequests } from './native-request-selection';

// The synchronous graph pass needs the requests of possible obligations.
// None of the Program's traversal, relation or completeness tables survive here.
function compilationInputs(
  snapshot: NativeEvidenceSnapshot,
): CompilationInputs {
  const obligations = snapshot.obligations.filter(
    (row) => summarizeCompilationObligation(row) !== 'not-required',
  );
  const ids = new Set(obligations.flatMap((row) => row.requestIds));
  const resolutions = snapshot.resolutions.filter((row) =>
    ids.has(row.requestId),
  );
  const paths = new Set(
    resolutions.map(
      (row) => row.target && compilerFileKey(row.target.lexicalPath),
    ),
  );
  return {
    contexts: snapshot.contexts,
    obligations,
    requests: snapshot.requests.filter((row) => ids.has(row.id)),
    resolutions,
    coverage: snapshot.coverage.filter((row) =>
      paths.has(compilerFileKey(row.target.lexicalPath)),
    ),
  };
}

export class NativeAnalysisIndex {
  readonly #compilation: CompilationInputs;
  readonly #consumers: ReadonlySet<string>;
  readonly #missing: Parameters<typeof unresolvedRequests>[0];
  readonly #failures: readonly string[];
  readonly #observed: boolean;

  constructor(snapshot: NativeEvidenceSnapshot) {
    this.#compilation = compilationInputs(snapshot);
    this.#consumers = new Set(
      snapshot.obligations.map((row) => row.consumerConfigId),
    );
    const missing = new Set(
      snapshot.resolutions
        .filter((row) => row.state === 'unresolved')
        .map((row) => row.requestId),
    );
    this.#missing = {
      requests: snapshot.requests.filter((row) => missing.has(row.id)),
      resolutions: snapshot.resolutions.filter((row) =>
        missing.has(row.requestId),
      ),
    };
    this.#failures = Object.freeze(snapshot.failures.map((row) => row.detail));
    this.#observed = snapshot.completeness.some((row) => row.state !== 'gap');
  }

  failureDetails(): readonly string[] {
    return this.#failures;
  }

  hasObservedPartition(): boolean {
    return this.#observed;
  }

  assess(
    candidate: Parameters<typeof assessRelations>[1],
    result: Parameters<typeof assessRelations>[2],
  ): void {
    assessRelations(this.#compilation, candidate, result);
  }

  inactiveObligations(ids: ReadonlySet<string>): readonly string[] {
    return inactiveObligationIds(this.#compilation, ids);
  }

  hasObligations(configs: ReadonlySet<string>): boolean {
    return this.#consumers.values().some((config) => configs.has(config));
  }

  unresolvedRequests(
    contexts: Parameters<typeof unresolvedRequests>[1],
  ): ReturnType<typeof unresolvedRequests> {
    return unresolvedRequests(this.#missing, contexts);
  }
}

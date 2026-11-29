declare const identifierBrand: unique symbol;

export type Identifier<Name extends string> = string & {
  readonly [identifierBrand]: Name;
};

export type AnalysisGeneration = Identifier<'AnalysisGeneration'>;
export type AnalysisRunId = Identifier<'AnalysisRunId'>;
export type CheckAttemptId = Identifier<'CheckAttemptId'>;
export type GovernanceIssueId = Identifier<'GovernanceIssueId'>;
export type MaterializationRevision = Identifier<'MaterializationRevision'>;
export type RepoSnapshotToken = Identifier<'RepositorySnapshotToken'>;
export type RuleId = Identifier<'RuleId'>;

export function identifier<Name extends string>(
  value: string,
): Identifier<Name> {
  if (value.length === 0) {
    throw new Error('Stable identifiers must not be empty.');
  }

  return value as Identifier<Name>;
}

export type IssueSeverity = 'error' | 'info' | 'warning';

export interface RuleOptionProblem {
  readonly message: string;
  readonly path: readonly (number | string)[];
}

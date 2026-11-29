import type { RuleOptionProblem } from './contracts';

export class ConfigError extends Error {
  static {
    // Keep the constructor name consistent with the name on thrown errors.
    Object.defineProperty(this, 'name', { value: 'ConfigurationError' });
  }

  override readonly name = 'ConfigurationError';
  readonly problems: readonly RuleOptionProblem[];

  constructor(message: string, problems: readonly RuleOptionProblem[] = []) {
    super(message);
    this.problems = problems;
  }
}

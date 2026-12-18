export interface SourceRuleDependencyDeny {
  readonly dep: string;
  readonly kind: 'node-builtin' | 'package' | 'package-import';
  readonly matchAllNodeBuiltins: boolean;
  readonly normalizedName: string;
  readonly reason: string;
  readonly ruleId: string;
}

export interface NormalizedSourceRule {
  readonly deny: readonly SourceRuleDependencyDeny[];
  readonly fromPatterns: readonly string[];
  readonly fromSources: ReadonlySet<string>;
  readonly id: string;
  readonly index: number;
}

export interface NormalizedSourceRules {
  readonly dtsToSource: ReadonlyMap<string, string>;
  readonly rules: readonly NormalizedSourceRule[];
}

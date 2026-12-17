export interface GraphRuleReference {
  kind?: 'denied' | 'not-allowed';
  path: string;
  pattern: string;
  reason: string;
  ruleId: string;
}

export type GraphRuleReferenceDeny = GraphRuleReference;
export type GraphRuleReferenceAllow = GraphRuleReference;

export interface NormalizedGraphRule {
  readonly allowPatterns: readonly string[] | undefined;
  readonly allowRefs: ReadonlyMap<string, GraphRuleReferenceAllow> | undefined;
  readonly denyRefs: ReadonlyMap<string, GraphRuleReferenceDeny>;
  readonly fromPatterns: readonly string[];
  readonly fromSources: ReadonlySet<string>;
  readonly id: string;
  readonly index: number;
}

export interface NormalizedGraphRules {
  readonly dtsToSource: ReadonlyMap<string, string>;
  readonly rules: readonly NormalizedGraphRule[];
}

export interface GraphRuleReferenceEntry {
  path: string;
  reason: string;
}

export type GraphRuleReferenceDenyEntry = GraphRuleReferenceEntry;
export type GraphRuleReferenceAllowEntry = GraphRuleReferenceEntry;

export interface GraphRuleDenyConfig {
  refs?: GraphRuleReferenceDenyEntry[];
}

export interface GraphRuleAllowConfig {
  refs?: GraphRuleReferenceAllowEntry[];
}

export interface GraphRule {
  from: string | string[];
  allow?: GraphRuleAllowConfig;
  deny?: GraphRuleDenyConfig;
}

export interface GraphConfig {
  rules: GraphRule[];
}

export interface ProofAllowlistEntry {
  file: string;
  reason: string;
}

export interface ProofConfig {
  allowlist: ProofAllowlistEntry[];
}

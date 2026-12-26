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

export type ProofAllowlistEntry = { reason: string } & (
  | { file: string; glob?: never }
  | { glob: string; file?: never }
);

interface ProofOptions {
  /**
  Apply only to files missing Checker coverage.
  */
  allowlist?: ProofAllowlistEntry[];
  /**
  One associated entry must be an ancestor of every direct member, including JS.
  */
  requireAncestorEntry?: boolean;
}

export type ProofConfig = ProofOptions &
  ({ allowlist: ProofAllowlistEntry[] } | { requireAncestorEntry: boolean });

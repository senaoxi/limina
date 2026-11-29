import type { GovernanceIssueId, RuleId } from '../shared/identifiers';
import type { IssueSeverity } from './contracts';

export interface GovernanceIssueLocation {
  readonly column?: number;
  readonly fileId?: string;
  readonly line?: number;
  readonly path?: string;
  readonly projectId?: string;
}

export interface GovernanceIssueEvidence {
  readonly kind: string;
  readonly location?: GovernanceIssueLocation;
  readonly value: string;
}

export interface GovernanceIssueOrigin {
  readonly kind: 'built-in';
  readonly suite: 'architecture' | 'package-output' | 'release';
}

export interface GovernanceIssue {
  readonly category: string;
  readonly documentation: string;
  readonly evidence: readonly GovernanceIssueEvidence[];
  readonly id: GovernanceIssueId;
  readonly location?: GovernanceIssueLocation;
  readonly message: string;
  readonly messageId: string;
  readonly origin: GovernanceIssueOrigin;
  readonly ruleId: RuleId;
  readonly severity: IssueSeverity;
  readonly title: string;
}

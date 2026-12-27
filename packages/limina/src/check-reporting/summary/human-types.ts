import type {
  CheckIssueInventoryPresentationOptions,
  InventoryQueryContext,
} from '../inventory-presentation';
import type {
  CheckIssueInventoryFilters,
  CheckIssueSnapshot,
  LiminaCheckIssue,
  LiminaCheckRunSummary,
} from '../snapshot';

export type StandaloneCheckDomain = 'graph' | 'source' | 'proof';

export type CheckRunSummaryHumanOptions = {
  color: boolean;
  commandDurationMs?: number;
  daemonBacked?: boolean;
  issues: readonly LiminaCheckIssue[];
  rootDir?: string;
  run: LiminaCheckRunSummary;
  verbose?: boolean;
} & (
  | { standalone?: undefined; queryContext?: InventoryQueryContext }
  | {
      standalone: {
        domain: StandaloneCheckDomain;
        matchedIssues?: readonly LiminaCheckIssue[];
      };
      queryContext?: never;
    }
);

export interface CheckIssueSnapshotSummaryHumanOptions {
  color: boolean;
  filteredIssueCount?: number;
  filters?: CheckIssueInventoryFilters;
  issues: readonly LiminaCheckIssue[];
  presentation: CheckIssueInventoryPresentationOptions;
  queryContext: InventoryQueryContext;
  rootDir?: string;
  snapshot: CheckIssueSnapshot;
  totalIssueCount?: number;
}

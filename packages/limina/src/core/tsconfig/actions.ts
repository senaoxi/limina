import { compareCodeUnits } from '#utils/collections';
import { toRelativePath } from '#utils/path';

export type * from './action-types';
export {
  collectGraphProjectRoutes,
  projectCheckerEntryProjectRoutes,
  projectGraphProjectRoutes,
} from './checker-route-projection';
export { collectCheckerRouteSnapshot } from './checker-route-snapshot';
export * from './config-paths';
export { collectGraphProjectRouteFromRoot } from './graph-route-traversal';
export * from './reference-paths';
export * from './solution-role';
export {
  collectSourceGraphProjectExtensions,
  projectSourceGraphProjectExtensions,
} from './source-extension-projection';
export {
  collectUserTsconfigGraph,
  type CollectUserTsconfigGraphOptions,
  type UserTsconfigGraph,
  type UserTsconfigNode,
  type UserTsconfigReferenceEdge,
  type UserTsconfigRole,
} from './user-graph';
export {
  assertUserTsconfigGraphValid,
  validateUserTsconfigGraph,
  type UserTsconfigValidationResult,
  type UserTsconfigViolation,
} from './user-graph-validation';

export function formatReferences(
  rootDirectory: string,
  references: Set<string>,
): string {
  return references.size === 0
    ? '(none)'
    : [...references]
        .sort(compareCodeUnits)
        .map((value) => toRelativePath(rootDirectory, value))
        .join(', ');
}

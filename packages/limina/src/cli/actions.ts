import { withCheckFileDigests } from '#utils/file-digest';
import { withRawSourceConfigCache } from '#utils/source-config-text';
import { runConfiguredCheck as runCheck } from './check-run';
import { runGraphAction as runGraph } from './register/graph';

export { runInit } from '../commands/init';
export { runBuildAction } from './register/build';
export { runCheckerAction } from './register/checker';
export { runPackageAction, runReleaseAction } from './register/package';
export { runProofAction } from './register/proof';
export { runSourceAction } from './register/source';

export const runConfiguredCheck: typeof runCheck = (options) =>
  withCheckFileDigests(() => withRawSourceConfigCache(() => runCheck(options)));

export const runGraphAction: typeof runGraph = (action, flags) =>
  withRawSourceConfigCache(() => runGraph(action, flags));

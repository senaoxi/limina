import { withCheckFileDigests } from '#utils/file-digest';
import { withRawSourceConfigCache } from '#utils/source-config-text';
import { runConfiguredCheck as runCheck } from './check-run';
import { runCheckerAction as runChecker } from './register/checker';
import { runGraphAction as runGraph } from './register/graph';

export { runBuildAction } from './register/build';
export { runProofAction } from './register/proof';
export { runSourceAction } from './register/source';

export const runConfiguredCheck: typeof runCheck = (options) =>
  withCheckFileDigests(() => withRawSourceConfigCache(() => runCheck(options)));

export const runCheckerAction: typeof runChecker = (
  action,
  configPath,
  flags,
) =>
  withCheckFileDigests(() =>
    withRawSourceConfigCache(() => runChecker(action, configPath, flags)),
  );

export const runGraphAction: typeof runGraph = (action, flags) =>
  withRawSourceConfigCache(() => runGraph(action, flags));

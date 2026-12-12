import { withCheckFileDigests } from '#utils/file-digest';
import { runConfiguredCheck as runCheck } from './check-run';

export { runInit } from '../commands/init';
export { runBuildAction } from './register/build';
export { runCheckerAction } from './register/checker';
export { runGraphAction } from './register/graph';
export { runPackageAction, runReleaseAction } from './register/package';
export { runProofAction } from './register/proof';
export { runSourceAction } from './register/source';

export const runConfiguredCheck: typeof runCheck = (options) =>
  withCheckFileDigests(() => runCheck(options));

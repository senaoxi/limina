import { isRunProofCheck } from '../../commands/proof';
import { runStandaloneCommand } from '../standalone';
import type { ProofFlags } from '../types';

export async function runProofAction(
  action: string,
  flags: ProofFlags,
): Promise<void> {
  if (action !== 'check')
    throw new Error(`Unknown proof action "${action}". Expected check.`);
  await runStandaloneCommand({
    domain: 'proof',
    task: 'proof:check',
    title: 'Proof check',
    flags,
    run: isRunProofCheck,
  });
}

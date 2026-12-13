import { deserialize, serialize } from 'node:v8';
import {
  bindObservedConfig,
  type ConfigModuleEvidence,
  getConfigInputs,
  getConfigModuleEvidence,
} from './input-observation';
import {
  captureInvocationData,
  invocationDataVersion,
} from './invocation-data';
import type { ResolvedLiminaConfig } from './root-types';

interface Transfer {
  data: ResolvedLiminaConfig;
  inputs: ReadonlyMap<string, string | null>;
  evidence: ConfigModuleEvidence;
  version: string;
}

export function transferConfig(
  config: ResolvedLiminaConfig,
): Buffer | undefined {
  const version = invocationDataVersion(config);
  const inputs = getConfigInputs(config);
  const evidence = getConfigModuleEvidence(config);
  if (version === undefined || !inputs || !evidence) return undefined;
  // V8 carries Maps, Sets, Buffers and undefined. Non-enumerable fields, opaque
  // configuration or other lossy shapes must execute in their original realm.
  const data = deserialize(serialize(config)) as ResolvedLiminaConfig;
  if (invocationDataVersion(data) !== version) return undefined;
  return serialize({ data, inputs, evidence, version } satisfies Transfer);
}

export function receiveConfig(payload: Buffer): ResolvedLiminaConfig {
  const { data, inputs, evidence, version } = deserialize(payload) as Transfer;
  if (typeof version !== 'string' || invocationDataVersion(data) !== version)
    throw new Error('Invalid configuration transfer.');
  return bindObservedConfig(captureInvocationData(data), inputs, evidence);
}

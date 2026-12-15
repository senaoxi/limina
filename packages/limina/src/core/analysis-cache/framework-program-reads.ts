import { residentAnalysis } from '#utils/resident-analysis';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import { observeWork } from '../analysis-profile';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { nativeHostContract } from '../typescript-semantic/compiler-path-key';
import {
  areVirtualResolutionInputsCurrent,
  type VirtualResolutionInputs,
} from '../typescript-semantic/virtual-resolution-host';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  decodeEvidencePage,
} from './compressed-evidence-page';
import type { DiscoveryRecord } from './contracts';
import { EpochInputReplay, EpochInputs } from './epoch-inputs';
import { serializeEvidence } from './evidence-encoding';
import { analysisHash } from './identity';
import type { NativeAnalysisCache } from './native-cache';

interface ProgramInput {
  cache?: NativeAnalysisCache;
  configPath: string;
  rootNames: string[];
  options: ts.CompilerOptions;
  host: ts.CompilerHost;
  virtualFiles?: ReadonlyMap<string, string>;
  overlayReads?: VirtualResolutionInputs;
}

const { fileExists, directoryExists, realpath, getDirectories } = ts.sys;

function programIdentity(input: ProgramInput): string {
  const { options, host, rootNames, virtualFiles } = input;
  const config = options.configFile as ts.TsConfigSourceFile | undefined;
  return analysisHash([
    input.cache?.configVersion,
    ts.version,
    nativeHostContract(ts, host),
    host.getDefaultLibFileName(options),
    effectiveCompilerOptions(options),
    config?.fileName,
    config?.text,
    rootNames,
    Boolean(virtualFiles?.size),
  ]);
}

interface ProgramReads {
  identity: string;
  page: CompressedEvidencePage;
}

interface ProgramEvidence {
  records: DiscoveryRecord[];
  overlayReads?: VirtualResolutionInputs;
}

function didReplayReads(
  page: CompressedEvidencePage,
  virtualFiles: ProgramInput['virtualFiles'],
): boolean {
  const inputs = new EpochInputs();
  try {
    const { records, overlayReads } = decodeEvidencePage<ProgramEvidence>(page);
    if (
      virtualFiles?.size &&
      (!overlayReads ||
        !areVirtualResolutionInputsCurrent(overlayReads, virtualFiles))
    )
      return false;
    if (
      !inputs.validateSynchronous(
        records,
        new EpochInputReplay({ strictConfigContents: true }),
      )
    )
      return false;
  } catch {
    return false;
  }
  // Only publish a complete, current set. Conflicts with earlier reads in
  // the enclosing epoch are input drift and must not be swallowed as a miss.
  inputs.publish();
  return true;
}

export function collectFrameworkProgramReads(
  input: ProgramInput,
  createProgram: () => void,
): void {
  const resident = residentAnalysis();
  const { cache, host } = input;
  if (
    !resident ||
    !cache?.allowResidentReuse ||
    cache.configVersion === undefined ||
    input.options.traceResolution ||
    ts.sys.fileExists !== fileExists ||
    ts.sys.directoryExists !== directoryExists ||
    ts.sys.realpath !== realpath ||
    ts.sys.getDirectories !== getDirectories
  ) {
    createProgram();
    return;
  }
  const key = `framework-program:${analysisHash([cache.identity, input.configPath, input.virtualFiles?.get(input.configPath)])}`;
  const identity = programIdentity(input);
  const prior = resident.get<ProgramReads>(key);
  if (
    prior?.identity === identity &&
    observeWork(currentProfile(), 'framework-execution-input-replay', () =>
      didReplayReads(prior.page, input.virtualFiles),
    )
  )
    return;

  let isComplete = true;
  trackCompilerHostReads(host, () => {
    isComplete = false;
  });
  const { overlayReads } = input;
  const inputs = new EpochInputs();
  inputs.collect(createProgram);
  if (!isComplete || !inputs.hasReads) return;
  const records = inputs.snapshot();
  if (!records) return;
  try {
    // No spool here. The request owns its spool, and only the detached
    // compressed observations may outlive it. Keep no host or Program.
    const page = compressEvidenceBytes(
      serializeEvidence({ records, overlayReads } satisfies ProgramEvidence),
      undefined,
    );
    resident.retain(
      key,
      { identity, page },
      page.bytes.byteLength + 256,
      [],
      'index',
    );
  } catch {
    // The full compiler run already contributed its reads to this request.
  }
}

export function trackCompilerHostReads(
  host: ts.CompilerHost,
  onUntracked: () => void,
): void {
  // Unlike getDirectories, these host methods have no physical read
  // descriptor. Avoid making a candidate if the compiler consulted either.
  const readDirectory = host.readDirectory?.bind(host);
  if (readDirectory)
    host.readDirectory = (...query) => {
      onUntracked();
      return readDirectory(...query);
    };
  const environment = host.getEnvironmentVariable?.bind(host);
  if (environment)
    host.getEnvironmentVariable = (name) => {
      onUntracked();
      return environment(name);
    };
}

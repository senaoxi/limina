import ts from 'typescript';
import {
  nativeFingerprint,
  observeNativeFileIdentity,
} from '../../core/typescript-semantic/native-file-identity';
import type {
  SourceConfigCoverageIndex,
  SourceConfigEnumeration,
  SourceConfigUniverse,
} from '../../domain/analysis/native-coverage';
import { freezeNativeData } from '../../domain/analysis/native-evidence-freeze';

/**
 * U is supplied by activated entry selection and solution traversal, before
 * parsing. A successful parse cannot add an owner; a failure cannot remove one.
 * Extends and generated output configs are therefore never discovered here.
 */
export function collectSourceConfigCoverage(options: {
  universe: SourceConfigUniverse;
  parse(configId: string): ts.ParsedCommandLine | undefined;
}): SourceConfigCoverageIndex {
  const { universe } = options;
  return freezeNativeData({
    universe,
    inputVersion: universe.inputVersion,
    configurations: universe.sourceConfigIds.map((configId) =>
      enumerateSourceConfig(configId, options),
    ),
  });
}

function enumerateSourceConfig(
  configId: string,
  options: Parameters<typeof collectSourceConfigCoverage>[0],
): SourceConfigEnumeration {
  const inputVersion = options.universe.inputVersion;
  const parsed = options.parse(configId);
  if (hasParseFailure(parsed))
    return {
      configId,
      inputVersion,
      state: 'failed',
      failureId: nativeFingerprint([
        configId,
        parsed?.errors.map((error) => [error.code, error.messageText]),
      ]),
      // A config can include files outside its directory. No directory-based
      // exclusion proof is invented when parsing failed.
      impact: { kind: 'unbounded' },
    };
  const members = parsed!.fileNames.map((file) =>
    observeNativeFileIdentity(file, inputVersion),
  );
  return {
    configId,
    inputVersion,
    state: 'enumerated',
    complete: true,
    evidenceId: nativeFingerprint([configId, inputVersion, members]),
    members,
  };
}

function hasParseFailure(parsed: ts.ParsedCommandLine | undefined): boolean {
  return parsed === undefined || parsed.errors.length > 0;
}

// The fixture explicitly selects U before parsing. Consumer roots and successful
// resolutions never supply members; the real configs do.
export function readFixtureSourceCoverage(
  sourceConfigIds: readonly string[],
): SourceConfigCoverageIndex {
  return collectSourceConfigCoverage({
    universe: {
      id: 'fixture-selected-source-configs',
      revision: 'fixture',
      scopeFingerprint: JSON.stringify(sourceConfigIds),
      inputVersion: 'fixture',
      selectionEvidenceId: 'explicit-fixture-entry-selection',
      sourceConfigIds,
      discovery: 'closed',
    },
    parse: (config) =>
      ts.getParsedCommandLineOfConfigFile(
        config,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: () => {},
        },
      ),
  });
}

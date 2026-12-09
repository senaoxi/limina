import type { ResolvedLiminaConfig } from '#config/runner';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { readProofConfig } from './config-reader';
import {
  collectReferenceEntries,
  type ConfigReferenceEntry,
  createProofDiagnosticFinding,
  getProofPackageIdentity,
} from './finding-utilities';
import type { ProofFinding } from './findings';

function addInvalidReferenceFinding(options: {
  config: ResolvedLiminaConfig;
  configPath: string;
  entry: ConfigReferenceEntry;
  findings: ProofFinding[];
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  const reason =
    'tsconfig.json is the default IDE/typecheck entry and must reference only source configs inside the activated workspace regions.';
  const detailLines = [
    'Default tsconfig.json references a config outside activated workspace regions:',
    `  config: ${toRelativePath(options.config.rootDir, options.configPath)}`,
    `  field: references[${options.entry.index}].path`,
    `  reference: ${options.entry.configuredPath}`,
    `  resolved: ${toRelativePath(options.config.rootDir, options.entry.resolvedPath)}`,
    `  reason: ${reason}`,
  ];

  options.findings.push(
    createProofDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
      detailLines,
      facts: {
        configPath: options.configPath,
        configuredPath: options.entry.configuredPath,
        kind: 'reference-target',
        referenceIndex: options.entry.index,
        resolvedPath: options.entry.resolvedPath,
      },
      filePath: options.configPath,
      locations: [
        { filePath: options.configPath, label: 'default tsconfig' },
        { filePath: options.entry.resolvedPath, label: 'referenced config' },
      ],
      packageIdentity: getProofPackageIdentity(
        options.workspaceLookup,
        options.configPath,
      ),
      reason,
      title:
        'Default tsconfig.json references a config outside activated workspace regions',
    }),
  );
}

function validateDefaultTsconfig(options: {
  config: ResolvedLiminaConfig;
  configPath: string;
  findings: ProofFinding[];
  solutionConfigPaths: ReadonlySet<string>;
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  if (!options.solutionConfigPaths.has(options.configPath)) {
    return;
  }
  const configObject = readProofConfig(options.config, options.configPath);

  const invalidReferences = collectReferenceEntries(
    options.configPath,
    configObject.references,
  ).filter(
    (entry) => !options.workspaceLookup.isSourceConfigPath(entry.resolvedPath),
  );

  for (const entry of invalidReferences) {
    addInvalidReferenceFinding({ ...options, entry });
  }
}

export function addDefaultTsconfigShapeFindings(options: {
  config: ResolvedLiminaConfig;
  findings: ProofFinding[];
  solutionConfigPaths: ReadonlySet<string>;
  tsconfigPaths: string[];
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  for (const configPath of options.tsconfigPaths) {
    validateDefaultTsconfig({
      config: options.config,
      configPath,
      findings: options.findings,
      solutionConfigPaths: options.solutionConfigPaths,
      workspaceLookup: options.workspaceLookup,
    });
  }
}

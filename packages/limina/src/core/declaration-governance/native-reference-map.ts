import { normalizeAbsolutePath } from '#utils/path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { vueCompilerPathPolicy } from '../../checker/vue-semantic-identity';
import type { CheckerAuthority } from '../../domain/analysis/declaration-governance';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import {
  type DeclarationCandidateInput,
  type DeclarationCandidateObservation,
  DeclarationObservationUnavailable,
} from './candidate';

const requireFromLimina = createRequire(import.meta.url);

type CandidateProject = NonNullable<
  DeclarationCandidateInput['referenceProjects']
>[number];
type Mapping = DeclarationCandidateObservation['mappings'][number];

export interface CandidateReferenceMap {
  authority: CheckerAuthority;
  compilerVersion: string;
  assertOrderingQualified(file: string): void;
  lookup(file: string): Mapping | undefined;
}

interface Registration {
  project: CandidateProject;
  member: string;
  count: number;
}

function referenceMapVersion(version: string) {
  if (['5.9.3', '6.0.2', '6.0.3'].includes(version)) return 'ordered';
  if (/^5\.[4-8]\.\d+$/.test(version)) return 'unique-only';
  return /^5\.9\.[012](?:$|-)/.test(version)
    ? 'implementation-only'
    : undefined;
}

/** Simulate registration over the exact staged reference order. The compiler
 * uses lexical Host keys and registers each visited project only once. */
export function createNativeCandidateReferenceMap(
  input: DeclarationCandidateInput,
): CandidateReferenceMap | undefined {
  const vue = input.executionIdentity;
  const compiler = vue?.toolchain.tsModule ?? ts;
  const version = referenceMapVersion(compiler.version);
  const projects = input.referenceProjects ?? [];
  if (
    version === undefined ||
    ((input.parsed.projectReferences?.length ?? 0) > 0 &&
      projects.length === 0) ||
    projects.some((project) =>
      vue === undefined
        ? !['tsc', 'tsgo'].includes(project.preset ?? project.checker)
        : project.executionIdentity?.toolchain !== vue.toolchain &&
          (project.executionIdentity?.toolchain.tsModule !== compiler ||
            nativeFingerprint(project.executionIdentity.toolchain.paths) !==
              nativeFingerprint(vue.toolchain.paths)),
    )
  )
    return undefined;

  const key =
    vue === undefined ? compilerFileKey : vueCompilerPathPolicy(vue).key;
  const byConfig = new Map(
    projects.map((project) => [key(project.generatedConfig), project]),
  );
  if (byConfig.size !== projects.length)
    throw new DeclarationObservationUnavailable(
      `Generated reference configuration keys are ambiguous: ${input.generatedConfig}`,
    );
  const visited = new Set([key(input.generatedConfig)]);
  const registrations = new Map<string, Registration>();
  const visit = (references: readonly ts.ProjectReference[] = []): void => {
    for (const reference of references) {
      const config = key(compiler.resolveProjectReferencePath(reference));
      if (visited.has(config)) continue;
      const project = byConfig.get(config);
      if (project === undefined)
        throw new DeclarationObservationUnavailable(
          `Unbound declaration context reference: ${reference.path}`,
        );
      visited.add(config);
      for (const member of project.parsed.fileNames) {
        const memberKey = key(member);
        const previous = registrations.get(memberKey);
        registrations.set(memberKey, {
          project,
          member,
          count:
            previous === undefined
              ? 1
              : previous.count + Number(previous.project !== project),
        });
      }
      visit(project.parsed.projectReferences);
    }
  };
  visit(input.parsed.projectReferences);

  const assertOrderingQualified = (file: string): void => {
    if (version === 'ordered') return;
    const registration = registrations.get(key(file));
    if (registration === undefined) return;
    const isDeclaration = isDeclarationFile(registration.member);
    if (
      (version === 'unique-only' && registration.count > 1) ||
      (version === 'implementation-only' && isDeclaration)
    )
      throw new DeclarationObservationUnavailable(
        `Checker cannot qualify reference input mapping: ${file}; TypeScript ${compiler.version} in ${input.generatedConfig} cannot prove ${isDeclaration ? 'declaration' : 'implementation'} ownership.`,
      );
  };
  return {
    authority:
      vue === undefined
        ? {
            checker: input.checker,
            adapter: 'typescript-reference-map-v1',
            executionEntry: requireFromLimina.resolve('typescript/bin/tsc'),
            toolchain: nativeFingerprint([
              requireFromLimina.resolve('typescript'),
              compiler.version,
            ]),
          }
        : {
            checker: input.checker,
            adapter: 'vue-reference-map-v1',
            executionEntry: createRequire(vue.toolchain.paths.vueTsc).resolve(
              'vue-tsc/bin/vue-tsc.js',
            ),
            toolchain: nativeFingerprint([
              vue.toolchain.paths,
              vue.toolchain.versions,
            ]),
          },
    compilerVersion: compiler.version,
    assertOrderingQualified,
    lookup(file): Mapping | undefined {
      if (!/\.(?:tsx?|[cm]ts|jsx?|[cm]js|json)$/i.test(file)) return undefined;
      assertOrderingQualified(file);
      const registration = registrations.get(key(file));
      const isDeclaration = isDeclarationFile(registration?.member ?? file);
      if (vue !== undefined && !isDeclaration) return undefined;
      if (registration === undefined || isDeclaration || /\.json$/i.test(file))
        return {
          file,
          referenceConfig: registration?.project.generatedConfig ?? null,
          declarationOutput: null,
          qualified: true,
        };
      const { project, member } = registration;
      const options = project.parsed.options;
      if (
        !options.composite ||
        options.noEmit ||
        options.declaration === false ||
        options.outFile
      )
        return undefined;
      const output = compiler
        .getOutputFileNames(
          project.parsed,
          member,
          !compiler.sys.useCaseSensitiveFileNames,
        )
        .find((name) => isDeclarationFile(name));
      if (output === undefined) return undefined;
      return {
        file,
        referenceConfig: project.generatedConfig,
        declarationOutput: normalizeAbsolutePath(output),
        qualified: true,
      };
    },
  };
}

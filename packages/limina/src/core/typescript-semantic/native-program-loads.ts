import { isInsideNodeModules, normalizeAbsolutePath } from '#utils/path';
import { readPhysicalFileBinding } from '#utils/physical-file-identity';
import path from 'node:path';
import type ts from 'typescript';
import { observePathRead } from '../analysis-cache/physical-probe';
import { inDeclarationRegion } from '../declaration-governance/regions';
import type { ProjectReferenceRedirect } from '../dependency-semantics';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import type { TypeScriptSemanticProject } from './contracts';
import { nativeFingerprint } from './native-file-identity';
import type { NativeHostFailures } from './native-host-failures';
import {
  nativeLibraryFileName,
  nativeLibraryFileNames,
} from './native-library-api';
import {
  nativeFailure,
  NativeObservationError,
  nativeObservationFailureKind,
  observationErrorDetail,
} from './native-observation-failure';
import {
  type NativePathReceipt,
  physicalTarget,
  selectNativePath,
} from './native-path-selection';
import type { NativeProgramFrontier } from './native-program-frontier';
import type { NativeProgramRequests } from './native-program-requests';
import {
  type NativeReferenceObservation,
  observeNativeReference,
} from './reference-redirect';

/** A load grant is rooted in real input or a compiler request from an admitted
 * source. Coverage alone never authorizes a speculative path fallback. */
export class NativeProgramLoads {
  readonly #grants = new Map<string, string>();
  readonly #candidates = new Set<string>();
  readonly #redirects = new Map<string, NativeReferenceObservation>();
  readonly #skipBuiltInLibraries: boolean;
  readonly #skipExternalDeclarations: boolean;
  readonly #defaultLibraryDirectory: string;
  readonly #defaultLibraryDirectoryKey: string;
  #referenceProgram: ts.Program | undefined;
  #revision = 0;
  readonly paths: Map<string, NativePathReceipt> = new Map();
  readonly project: TypeScriptSemanticProject;
  readonly compiler: typeof ts;
  readonly frontier: NativeProgramFrontier;
  readonly failures: NativeHostFailures;

  constructor(input: {
    project: TypeScriptSemanticProject;
    observationRootNames: readonly string[];
    compiler: typeof ts;
    frontier: NativeProgramFrontier;
    failures: NativeHostFailures;
    skipBuiltInLibraries?: boolean;
    skipExternalDeclarations?: boolean;
  }) {
    const { project, observationRootNames, compiler, frontier, failures } =
      input;
    this.project = project;
    this.compiler = compiler;
    this.frontier = frontier;
    this.failures = failures;
    this.#skipBuiltInLibraries = input.skipBuiltInLibraries === true;
    this.#skipExternalDeclarations = input.skipExternalDeclarations === true;
    this.#defaultLibraryDirectory = normalizeAbsolutePath(
      path.dirname(compiler.getDefaultLibFilePath(project.options)),
    );
    this.#defaultLibraryDirectoryKey = frontier.fileKey(
      this.#defaultLibraryDirectory,
    );
    for (const root of observationRootNames)
      this.#grants.set(frontier.fileKey(root), root);
    if (observationRootNames.length === 0 || project.options.noLib) return;
    const libraries = project.options.lib;
    if (libraries === undefined) {
      this.grantLibrary(compiler.getDefaultLibFilePath(project.options));
    } else if (
      Array.isArray(libraries) &&
      libraries.length > 0 &&
      this.usesBuiltInLibraries()
    ) {
      // TS 6 loads these configured names without a resolver callback. All
      // grants still pass the frontier and the Program records actual targets.
      const builtIn = new Set(nativeLibraryFileNames(compiler));
      const directory = this.defaultLibraryDirectory();
      for (const file of libraries)
        if (builtIn.has(file)) this.grantLibrary(path.join(directory, file));
    }
  }

  private usesBuiltInLibraries(): boolean {
    return (
      /^6\.0\./.test(this.compiler.version) &&
      this.project.options.libReplacement !== true
    );
  }

  private defaultLibraryDirectory(): string {
    return this.#defaultLibraryDirectory;
  }

  private isSkippedBuiltInLibrary(
    file: string,
    isExternalLibrary?: boolean,
  ): boolean {
    if (
      isExternalLibrary === true ||
      !this.#skipBuiltInLibraries ||
      this.project.options.libReplacement === true
    )
      return false;
    const target = normalizeAbsolutePath(file);
    if (
      this.frontier.fileKey(path.dirname(target)) !==
        this.#defaultLibraryDirectoryKey ||
      !/^lib\.[^/]+\.d\.ts$/u.test(path.basename(target))
    )
      return false;
    // Always consult Source Config Coverage before exempting a bundled library.
    const attempt = this.frontier.inspect(target);
    return (
      !this.frontier.isProjectRoot(attempt.file.lexicalPath) &&
      attempt.coverage.members.length === 0 &&
      attempt.coverage.completeness === 'complete'
    );
  }

  private isSkippedExternalDeclaration(file: string): boolean {
    if (!this.#skipExternalDeclarations) return false;
    const target = normalizeAbsolutePath(file);
    if (!isDeclarationFile(target)) return false;
    const attempt = this.frontier.inspect(target);
    if (
      this.frontier.isProjectRoot(attempt.file.lexicalPath) ||
      attempt.coverage.members.length > 0 ||
      attempt.coverage.completeness !== 'complete'
    )
      return false;
    const local = inDeclarationRegion(this.frontier.index, target);
    if (local !== undefined) return !local;
    // Standalone observations can lack workspace authority. Retain their
    // narrower installed-declaration proof in that case.
    if (!isInsideNodeModules(target)) return false;
    const binding = observePathRead(target, 'file-binding', () =>
      readPhysicalFileBinding(target),
    );
    return (
      binding.state === 'verified' && isInsideNodeModules(binding.canonicalPath)
    );
  }

  private redirect(file: string): ProjectReferenceRedirect | undefined | null {
    if (!hasProjectReferences(this.project)) return undefined;
    const candidate = normalizeAbsolutePath(file);
    this.#candidates.add(candidate);
    const observation = this.#redirects.get(candidate);
    if (observation !== undefined || this.#referenceProgram === undefined)
      return selectionRedirect(observation);
    const observed = this.observeRedirect(this.#referenceProgram, candidate);
    this.#redirects.set(candidate, observed);
    return selectionRedirect(observed);
  }

  private hasLateGrant(program: ts.Program, previousRevision: number): boolean {
    return (
      this.#revision !== previousRevision &&
      this.#grants
        .values()
        .some((file) => program.getSourceFile(file) === undefined)
    );
  }
  private completeRedirects(program: ts.Program): boolean {
    let hasPendingReferences = false;
    // Rebind to the current pass, including already known candidates. The map
    // used to grant a load must agree with the Program we eventually publish.
    for (const candidate of this.#candidates) {
      const previous = this.#redirects.get(candidate);
      const current = this.observeRedirect(program, candidate);
      if (previous === undefined) {
        hasPendingReferences = true;
      } else if (nativeFingerprint(previous) !== nativeFingerprint(current)) {
        throw new NativeObservationError(
          'input-drift',
          `Compiler reference observation changed during bounded collection: ${candidate}`,
        );
      }
      this.#redirects.set(candidate, current);
    }
    return hasPendingReferences;
  }

  private observeRedirect(
    program: ts.Program,
    candidate: string,
  ): NativeReferenceObservation {
    try {
      return observeNativeReference(program, candidate, this.compiler);
    } catch (error) {
      const failure = nativeFailure({
        contextId: this.failures.contextId,
        kind: nativeObservationFailureKind(error),
        detail: observationErrorDetail(error),
      });
      if (this.failures.failures.every((prior) => prior.id !== failure.id))
        this.failures.failures.push(failure);
      return { state: 'unavailable', reason: 'reference-map-execution-failed' };
    }
  }

  private grantRedirect(
    file: string,
    redirect: ProjectReferenceRedirect | undefined | null,
  ): void {
    if (redirect !== null) this.grant(physicalTarget(file, redirect));
  }

  private canGrant(target: string): boolean {
    return (
      this.frontier.inspect(target).decision.action === 'expand' &&
      !this.#grants.has(this.frontier.fileKey(target))
    );
  }

  private grantAdmitted(file: string | undefined): void {
    if (file === undefined) return;
    const target = normalizeAbsolutePath(file);
    if (!this.canGrant(target)) return;
    this.#grants.set(this.frontier.fileKey(target), target);
    this.#revision++;
  }

  get references(): ReadonlyMap<string, NativeReferenceObservation> {
    return this.#redirects;
  }

  /** Final inventory also includes requests that never invoked a resolver
   * callback. Observe their targets before freezing, without load authority. */
  observeTargets(program: ts.Program, targets: readonly string[]): void {
    for (const target of targets) {
      const candidate = normalizeAbsolutePath(target);
      if (!this.#redirects.has(candidate))
        this.#redirects.set(
          candidate,
          this.observeRedirect(program, candidate),
        );
    }
  }
  get revision(): number {
    return this.#revision;
  }

  allow(file: string): boolean {
    return (
      this.frontier.allow(file) && this.#grants.has(this.frontier.fileKey(file))
    );
  }

  grant(file: string | undefined): void {
    if (file === undefined || this.isSkippedExternalDeclaration(file)) return;
    this.grantAdmitted(file);
  }

  grantLibrary(file: string | undefined, isExternalLibrary?: boolean): void {
    if (
      file === undefined ||
      this.isSkippedBuiltInLibrary(file, isExternalLibrary)
    )
      return;
    this.grantAdmitted(file);
  }

  resolved(file: string | undefined): void {
    if (file === undefined || this.isSkippedExternalDeclaration(file)) return;
    const redirect = this.redirect(file);
    this.grantRedirect(file, redirect);
  }

  source(
    source: ts.SourceFile,
    host: ts.CompilerHost,
    requests: NativeProgramRequests,
  ): void {
    // TS 6 skips resolveLibrary when libReplacement is disabled. These
    // compiler-inventoried directives use the compiler's fixed default-lib
    // location; grant them before loading instead of rebuilding once per layer.
    if (!this.project.options.noLib && this.usesBuiltInLibraries()) {
      for (const reference of source.libReferenceDirectives) {
        const name = nativeLibraryFileName(this.compiler, reference);
        if (name === undefined) continue;
        const target = path.join(this.defaultLibraryDirectory(), name);
        requests.record({
          source,
          position: reference.pos,
          channel: 'library',
          name: reference.fileName,
          target,
        });
        this.grantLibrary(target);
      }
    }
    for (const reference of source.referencedFiles) {
      const receipt = selectNativePath({
        compiler: this.compiler,
        host,
        options: this.project.options,
        source,
        reference,
        redirect: (candidate) => this.redirect(candidate),
      });
      const requestId = requests.record({
        source,
        position: reference.pos,
        channel: 'path-directive',
        name: reference.fileName,
        target: receipt.target,
        unavailable: isPathUnavailable(receipt),
        pathSelection: receipt.selection,
        redirects: pathRedirects(receipt),
      });
      this.paths.set(requestId, receipt);
      this.grant(receipt.target);
    }
  }

  finishPass(program: ts.Program, previousRevision: number): boolean {
    this.#referenceProgram = undefined;
    const hasPendingReferences = this.completeRedirects(program);
    this.frontier.identities.assertStable();
    const shouldRepeat =
      hasPendingReferences || this.hasLateGrant(program, previousRevision);
    // The completed Program has the full reference map, even for targets this
    // pass could not load. The next pass can query it while granting inputs.
    if (shouldRepeat && hasProjectReferences(this.project))
      this.#referenceProgram = program;
    return shouldRepeat;
  }
}

function hasProjectReferences(project: TypeScriptSemanticProject): boolean {
  return (project.projectReferences?.length ?? 0) > 0;
}
function isPathUnavailable(receipt: NativePathReceipt): boolean {
  return ['unavailable', 'disabled'].includes(receipt.selection.state);
}
function pathRedirects(receipt: NativePathReceipt): string[] {
  return receipt.redirect === undefined
    ? []
    : [receipt.redirect.referenceConfig];
}

function selectionRedirect(
  observation: NativeReferenceObservation | undefined,
): ProjectReferenceRedirect | undefined | null {
  return observation?.state === 'observed' ? observation.redirect : null;
}

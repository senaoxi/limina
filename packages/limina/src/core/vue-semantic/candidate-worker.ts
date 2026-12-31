import { observePluginResolutions } from './candidate-plugin-modules';

// Shared worker helpers for single-job and pooled NDJSON modes.
const sharedWorkerBody = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const crypto = require('node:crypto');
const normalize = file => path.resolve(file).replaceAll('\\', '/');
const read = fs.readFileSync;
const exists = fs.existsSync;
const stat = fs.statSync;
const readdir = fs.readdirSync;
const realpath = fs.realpathSync;
const open = fs.openSync;
const digestBytes = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function fileStamp(file) {
  try {
    const value = stat(file, { bigint: true });
    if (!value.isFile() || value.ino === 0n || value.ctimeNs <= 0n || value.ctimeNs % 1000000n === 0n) return undefined;
    return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
  } catch { return undefined; }
}
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const optionsData = value => Object.fromEntries(Object.entries(value).filter(([key, value]) => key !== 'configFile' && value !== undefined));
const isDeclaration = file => /\.d\.[cm]?ts$/i.test(file);

function createSourceAdmission(input, key, rootNames, coverage) {
  const roots = new Set(rootNames.map(key));
  const declarations = new Set([...input.declarations, ...(input.admissibleDeclarations ?? [])].map(key));
  const currentIdentity = member => {
    if (member.physical.state !== 'verified' || member.physical.inputVersion !== coverage.inputVersion) return false;
    try {
      const actual = stat(member.lexicalPath, { bigint: true });
      return actual.dev + ':' + actual.ino === member.physical.canonicalId;
    } catch { return false; }
  };
  const enumerations = coverage.universe.sourceConfigIds.map(id => coverage.configurations.filter(config => config.configId === id && config.inputVersion === coverage.inputVersion));
  const complete = coverage.universe.discovery === 'closed' && coverage.universe.inputVersion === coverage.inputVersion &&
    new Set(coverage.universe.sourceConfigIds).size === coverage.universe.sourceConfigIds.length &&
    enumerations.every(entries => entries.length === 1 && entries[0].state === 'enumerated' && entries[0].complete && entries[0].members.every(currentIdentity));
  const members = enumerations.flatMap(entries => entries.length === 1 && entries[0].state === 'enumerated' ? entries[0].members : []);
  const memberKeys = new Map();
  for (const member of members) {
    const names = memberKeys.get(key(member.lexicalPath)) ?? [];
    names.push(member);
    memberKeys.set(key(member.lexicalPath), names);
  }
  return {
    allow: file => {
      if (!isDeclaration(file)) return roots.has(key(file));
      const matched = memberKeys.get(key(file)) ?? [];
      let physical;
      try { const actual = stat(file, { bigint: true }); physical = actual.dev + ':' + actual.ino; }
      catch { return false; }
      if (matched.some(member => !currentIdentity(member) || member.physical.canonicalId !== physical)) return false;
      if (roots.has(key(file))) return enumerations.some(entries => entries.length === 1 && entries[0].state === 'enumerated' && entries[0].configId === input.sourceConfig && entries[0].members.some(member => key(member.lexicalPath) === key(file) && currentIdentity(member)));
      if (!complete) return false;
      return matched.length === 0 || declarations.has(key(file));
    },
    hasGovernedMember: file => {
      const matched = memberKeys.get(key(file)) ?? [];
      if (matched.length === 0) return false;
      let physical;
      try { const actual = stat(file, { bigint: true }); physical = actual.dev + ':' + actual.ino; }
      catch { return false; }
      return matched.some(member => currentIdentity(member) && member.physical.canonicalId === physical);
    },
  };
}

function createProgramObserver(getJob, getPluginResolutions, original, sharedSourceFiles, recordReadFn) {
  return (ts, createProgram, plugins) => original(ts, (...args) => {
    const job = getJob();
    if (!job) return createProgram(...args);
    const { input, reads, checks, overlayReads, programWork, stop } = job;
    const options = args[0];
    if (!options || !options.host || !Array.isArray(options.rootNames)) throw new Error('Unsupported vue-tsc Program creation.');
    const host = options.host;
    const key = file => ts.toPath(file, host.getCurrentDirectory(), host.getCanonicalFileName);
    const configs = new Set(input.configs.map(key));
    const admission = input.coverage === undefined
      ? undefined
      : createSourceAdmission(input, key, options.rootNames, input.coverage);
    const canLoadSource = admission?.allow;
    const callbacks = new Map();
    const effective = new Map();
    // runTsc exposes private compiler bindings through an eval-backed Proxy.
    // Unlike the library API, probing an absent old-version binding can throw.
    let defaultTypeMode;
    try { defaultTypeMode = ts.getDefaultResolutionModeForFileWorker; }
    catch (error) { if (!(error instanceof ReferenceError)) throw error; }
    const typeMode = (reference, source, options) => ts.getModeForFileReference(reference, source && (typeof defaultTypeMode === 'function' ? defaultTypeMode(source, options) : source.impliedNodeFormat));
    const requestKey = (file, position, channel, name, mode) => JSON.stringify([normalize(file), position, channel, name, mode ?? null]);
    const moduleResolver = host.resolveModuleNameLiterals;
    if (typeof moduleResolver !== 'function') throw new Error('Missing Volar literal resolver.');
    host.resolveModuleNameLiterals = (...args) => {
      const results = moduleResolver.apply(host, args);
      const [literals, file, redirect, settings, source] = args;
      const environment = redirect?.commandLine.options ?? settings;
      effective.set(source, environment);
      literals.forEach((literal, index) => {
        const mode = ts.getModeForUsageLocation(source, literal, environment);
        callbacks.set(requestKey(file, literal.pos, literal.pos < 0 ? 'implicit' : 'module', literal.text, mode), {
          result: results[index], redirects: redirect ? [normalize(redirect.sourceFile.fileName)] : [], environment,
        });
      });
      return results;
    };
    // Volar does not replace TypeScript's type-directive resolver. When no host
    // resolver exists, preserve the compiler's default algorithm and mode-aware
    // cache while observing the real request/redirect supplied by this Program.
    const typeCache = ts.createTypeReferenceDirectiveResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName);
    if (!host.resolveTypeReferenceDirectiveReferences && host.resolveTypeReferenceDirectives)
      throw new Error('Unqualified legacy type-directive resolver.');
    const typeResolver = host.resolveTypeReferenceDirectiveReferences ?? ((references, file, redirect, settings, source) =>
      references.map(reference => ts.resolveTypeReferenceDirective(
        typeof reference === 'string' ? reference : reference.fileName,
        file, settings, host, redirect, typeCache,
        typeMode(reference, source, redirect?.commandLine.options ?? settings),
      )));
    if (typeof typeResolver === 'function') host.resolveTypeReferenceDirectiveReferences = (...args) => {
      const results = typeResolver.apply(host, args);
      const [references, file, redirect, settings, source] = args;
      const environment = redirect?.commandLine.options ?? settings;
      if (source) effective.set(source, environment);
      references.forEach((reference, index) => {
        const name = typeof reference === 'string' ? reference : reference.fileName;
        const position = typeof reference === 'string' ? -1 : reference.pos;
        const mode = typeMode(reference, source, environment);
        callbacks.set(requestKey(file, position, 'type-directive', name, mode), {
          result: results[index], redirects: redirect ? [normalize(redirect.sourceFile.fileName)] : [], environment,
        });
      });
      return results;
    };
    const getSource = host.getSourceFile;
    const compilerOpts = options.options ?? {};
    const canShareImmutableDts =
      sharedSourceFiles !== undefined &&
      recordReadFn !== undefined &&
      compilerOpts.libReplacement !== true;
    const immutableOptionKey = canShareImmutableDts
      ? JSON.stringify([
          ts.version,
          host.useCaseSensitiveFileNames?.() ?? null,
          compilerOpts.target ?? null,
          compilerOpts.module ?? null,
          compilerOpts.moduleDetection ?? null,
          compilerOpts.jsx ?? null,
          compilerOpts.experimentalDecorators ?? null,
          compilerOpts.allowJs ?? null,
          compilerOpts.checkJs ?? null,
          compilerOpts.strict ?? null,
          compilerOpts.alwaysStrict ?? null,
          compilerOpts.strictNullChecks ?? null,
          compilerOpts.useDefineForClassFields ?? null,
        ])
      : '';
    host.getSourceFile = (file, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
      // JSON configuration reads construct the real Reference Map. They are
      // metadata, not source-loading grants. Libraries remain a separate purpose.
      const name = normalize(file);
      const isConfig = configs.has(key(name));
      if (!isConfig && !canLoadSource?.(name)) return undefined;
      let isExternalImmutableDts = false;
      if (
        canShareImmutableDts &&
        !isConfig &&
        !shouldCreateNewSourceFile &&
        path.isAbsolute(file) &&
        isDeclaration(name) &&
        !job.files.has(name) &&
        name.includes('/node_modules/') &&
        !admission?.hasGovernedMember(name)
      ) {
        try {
          isExternalImmutableDts = normalize(realpath(name)).includes('/node_modules/');
        } catch {
          isExternalImmutableDts = false;
        }
      }
      if (isExternalImmutableDts) {
        const stamp = fileStamp(name);
        if (stamp !== undefined) {
          const targetKey =
            typeof languageVersionOrOptions === 'object' && languageVersionOrOptions !== null
              ? JSON.stringify([
                  languageVersionOrOptions.languageVersion,
                  languageVersionOrOptions.impliedNodeFormat ?? null,
                  languageVersionOrOptions.jsDocParsingMode ?? null,
                  Boolean(languageVersionOrOptions.setExternalModuleIndicator),
                ])
              : String(languageVersionOrOptions);
          const cacheKey = file + '\0' + name + '\0' + targetKey + '\0' + immutableOptionKey;
          const cached = sharedSourceFiles.get(cacheKey);
          if (cached !== undefined && cached.stamp === stamp) {
            sharedSourceFiles.delete(cacheKey);
            sharedSourceFiles.set(cacheKey, cached);
            recordReadFn(job, name, cached.digest);
            return cached.sourceFile;
          }
          const sourceFile = getSource.call(
            host,
            file,
            languageVersionOrOptions,
            onError,
            shouldCreateNewSourceFile,
          );
          const digest = job.reads.get(name);
          if (
            sourceFile !== undefined &&
            sourceFile.fileName === file &&
            sourceFile.redirectInfo === undefined &&
            digest !== undefined &&
            fileStamp(name) === stamp
          ) {
            if (sharedSourceFiles.has(cacheKey)) sharedSourceFiles.delete(cacheKey);
            while (sharedSourceFiles.size >= 512) {
              const oldest = sharedSourceFiles.keys().next().value;
              if (oldest === undefined) break;
              sharedSourceFiles.delete(oldest);
            }
            sharedSourceFiles.set(cacheKey, { stamp, digest, sourceFile });
          }
          return sourceFile;
        }
      }
      return getSource.call(host, file, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    };
    host.writeFile = () => { throw new Error('Candidate observation attempted to write an artifact.'); };
    let program;
    if (!programWork) {
      program = createProgram(...args);
    } else {
      programWork.attempts++;
      const start = performance.now();
      try {
        program = createProgram(...args);
        programWork.created++;
      } catch (error) {
        programWork.failed++;
        throw error;
      } finally {
        programWork.elapsedUs += Math.round((performance.now() - start) * 1000);
      }
    }
    const sources = program.getSourceFiles();
    const requests = [];
    const readReference = file => {
      if (typeof program.getRedirectFromSourceFile === 'function') return program.getRedirectFromSourceFile(file);
      if (typeof program.getResolvedProjectReferenceToRedirect !== 'function' || typeof program.getProjectReferenceRedirect !== 'function')
        throw new Error('Unsupported compiler Reference Map.');
      const reference = program.getResolvedProjectReferenceToRedirect(file);
      return reference ? { resolvedRef: reference, outputDts: program.getProjectReferenceRedirect(file) } : undefined;
    };
    const selectPath = (source, reference) => {
      const settings = program.getCompilerOptions();
      if (settings.noResolve) return {};
      const file = ts.resolveTripleslashReference(reference.fileName, source.fileName);
      const supported = ts.getSupportedExtensions(settings);
      const candidates = settings.allowNonTsExtensions ? [file] : ts.hasExtension(file)
        ? [...supported.flat(), ...(settings.resolveJsonModule ? ['.json'] : [])].some(extension => file.endsWith(extension)) ? [file] : []
        : supported[0].map(extension => file + extension);
      for (const candidate of candidates) {
        const redirect = readReference(candidate);
        const output = redirect?.outputDts;
        const physical = output ?? candidate;
        const redirected = output && !isDeclaration(candidate) ? {
          referencedPathInput: normalize(candidate),
          redirects: [normalize(redirect.resolvedRef.sourceFile.fileName)],
        } : {};
        if (host.fileExists(physical)) return { raw: true, target: { resolvedFileName: physical }, ...redirected };
        if (candidates.length === 1) return { raw: true, ...redirected };
      }
      return { raw: true };
    };
    function requestInputEffect(source, channel, raw, target, environment, occurrence) {
      if (channel === 'library') {
        if (!occurrence.libraryReplacement) return 'none';
        return isDeclaration(target.resolvedFileName) ? 'declaration' : 'unavailable';
      }
      const file = occurrence.referencedPathInput ?? target?.resolvedFileName;
      if (!file) return raw === undefined ? 'unavailable' : 'none';
      if (occurrence.literal && (
        occurrence.augmentation || environment.noResolve ||
        ts.getResolutionDiagnostic(environment, target, source) ||
        ((occurrence.literal.flags & 16777216) !== 0 && !ts.isInJSFile(occurrence.literal))
      )) return 'none';
      if (isDeclaration(file)) return 'declaration';
      const governedTarget = admission?.hasGovernedMember(file) === true || readReference(file) !== undefined;
      if (!governedTarget && (target?.isExternalLibraryImport || program.isSourceFileFromExternalLibrary(source))) return 'none';
      if (file.endsWith('.json')) return 'json-membership';
      const javascript = /\.(?:jsx?|[cm]js)$/i.test(file);
      if (javascript && program.getCompilerOptions().noEmitForJsFiles) return 'none';
      if (occurrence.literal && !ts.resolutionExtensionIsTSOrJson(target.extension)) {
        const reference = !/^5\.4\./.test(ts.version) && readReference(file);
        if (!reference && !ts.getAllowJSCompilerOption(environment)) return 'none';
      }
      return 'implementation-reference';
    }
    for (const source of sources) {
      if (!isDeclaration(source.fileName)) continue;
      // Older compilers expose no per-file options accessor and intentionally
      // never call the type resolver under noResolve. For a declaration without
      // module requests, the actual Reference Map supplies its context while the
      // Program's noResolve is the independent suppression authority. Do not use
      // this path to fill a missing module-resolution observation.
      const suppressedContext = program.getCompilerOptions().noResolve &&
        !(source.imports?.length) && !source.moduleAugmentations?.some(ts.isStringLiteral)
        ? readReference(source.fileName)?.resolvedRef.commandLine.options ?? program.getCompilerOptions()
        : undefined;
      const settings = program.getCompilerOptionsForFile?.(source) ?? effective.get(source) ?? suppressedContext;
      if (!settings && ((source.imports?.length ?? 0) || source.moduleAugmentations?.some(ts.isStringLiteral) || source.typeReferenceDirectives.length)) throw new Error('Unavailable effective declaration options: ' + source.fileName);
      const add = (position, channel, specifier, mode, raw, target, receipt, occurrence = {}) => {
        const environment = receipt?.environment ?? settings;
        const suppressed = raw === undefined && ((['type-directive', 'path-directive'].includes(channel) && program.getCompilerOptions().noResolve) || (channel === 'library' && program.getCompilerOptions().noLib));
        const resolutionState = target ? 'resolved' : occurrence.ambient ? 'ambient' : suppressed ? 'suppressed' : raw === undefined ? 'unavailable' : 'unresolved';
        requests.push({
          file: normalize(source.fileName), position, channel, specifier,
          mode: mode === undefined ? null : String(mode), target: target?.resolvedFileName ? normalize(target.resolvedFileName) : null,
          resolutionState,
          redirects: receipt?.redirects ?? [],
          environment: optionsData(environment),
          externalLibrary: target?.isExternalLibraryImport ?? null,
          referencedPathInput: occurrence.referencedPathInput,
          inputEffect: resolutionState === 'ambient' || suppressed ? 'none' : requestInputEffect(source, channel, raw, target, environment, occurrence),
        });
      };
      const imports = source.imports ?? [];
      const modules = [...imports, ...(source.moduleAugmentations ?? []).filter(ts.isStringLiteral)];
      for (const [index, literal] of modules.entries()) {
        const mode = ts.getModeForUsageLocation(source, literal, settings);
        const callbackChannel = literal.pos < 0 ? 'implicit' : 'module';
        const augmentation = index >= imports.length;
        const receipt = callbacks.get(requestKey(source.fileName, literal.pos, callbackChannel, literal.text, mode));
        const raw = receipt?.result ?? program.getResolvedModule?.(source, literal.text, mode);
        add(literal.pos, augmentation ? 'augmentation' : callbackChannel, literal.text, mode, raw, raw?.resolvedModule, receipt, {
          literal, augmentation, ambient: source.ambientModuleNames?.includes(literal.text),
        });
      }
      for (const reference of source.typeReferenceDirectives) {
        const mode = typeMode(reference, source, settings);
        const receipt = callbacks.get(requestKey(source.fileName, reference.pos, 'type-directive', reference.fileName, mode));
        const raw = receipt?.result ?? program.getResolvedTypeReferenceDirective?.(source, reference.fileName, mode);
        add(reference.pos, 'type-directive', reference.fileName, mode, raw, raw?.resolvedTypeReferenceDirective, receipt);
      }
      for (const reference of source.referencedFiles) {
        const resolved = selectPath(source, reference);
        add(reference.pos, 'path-directive', reference.fileName, undefined, resolved.raw, resolved.target, {
          environment: program.getCompilerOptions(), redirects: resolved.redirects,
        }, { referencedPathInput: resolved.referencedPathInput });
      }
      for (const reference of source.libReferenceDirectives) {
        const name = ts.libMap?.get(reference.fileName.toLowerCase());
        const library = name && program.resolvedLibReferences?.get(name);
        const environment = program.getCompilerOptions();
        const directory = host.getDefaultLibLocation?.() ?? path.dirname(host.getDefaultLibFileName(environment));
        const libraryReplacement = library && key(library.actual) !== key(path.join(directory, name));
        add(reference.pos, 'library', reference.fileName, undefined, library, library && {
          ...library.resolution?.resolvedModule, resolvedFileName: library.actual,
        }, { environment }, { libraryReplacement });
      }
    }
    job.observation = {
      pluginResolutions: getPluginResolutions(),
      reads: [...reads],
      checks: [...checks.values()],
      compilerVersion: ts.version,
      sources: sources.map(source => ({ file: normalize(source.fileName), defaultLibrary: !!source.hasNoDefaultLib })),
      mappings: [...new Set([...input.declarations, ...(input.referenceInputs ?? []), ...requests.flatMap(request => {
        const target = request.referencedPathInput ?? request.target;
        return target ? [target] : [];
      })])].map(file => {
        const reference = readReference(file);
        return { file, referenceConfig: reference ? normalize(reference.resolvedRef.sourceFile.fileName) : null,
          declarationOutput: reference?.outputDts ? normalize(reference.outputDts) : null,
          qualified: !isDeclaration(file) || !/^5\.9\.[012](?:$|-)/.test(ts.version) };
      }),
      requests,
      overlayReads: input.trackOverlay ? [...overlayReads] : undefined,
      contextId: hash(['typescript.toPath-v1', host.getCurrentDirectory(), host.getCanonicalFileName('Aa/BB.ts'), host.getCanonicalFileName('aa/bb.ts'), input.generatedConfig, optionsData(program.getCompilerOptions()), input.files, input.declarations]),
    };
    throw stop;
  }, (...args) => {
    const job = getJob();
    const host = args[1].host;
    if (job) {
      const { checks } = job;
      for (const [method, kind] of [['fileExists', 'file'], ['directoryExists', 'directory'], ['realpath', 'realpath'], ['getDirectories', 'directories']]) {
        const originalMethod = host[method];
        if (typeof originalMethod !== 'function') continue;
        host[method] = file => {
          const value = originalMethod.call(host, file);
          const entry = { kind, file: normalize(file), value };
          const key = kind + ':' + entry.file;
          const previous = checks.get(key);
          if (previous && JSON.stringify(previous.value) !== JSON.stringify(value)) throw new Error('Candidate input changed: ' + entry.file);
          checks.set(key, entry);
          return value;
        };
      }
    }
    return plugins(...args);
  });
}

function createJobState(input, sampleStat) {
  const files = new Map(input.files.map(([file, text]) => [normalize(file), text]));
  const directories = new Set();
  for (const file of files.keys()) {
    let dir = path.dirname(file);
    while (!directories.has(dir)) {
      directories.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return {
    input,
    buildInfoFile: input.buildInfoFile && normalize(input.buildInfoFile),
    files,
    directories,
    overlayReads: new Set(),
    reads: new Map(),
    checks: new Map(),
    programWork: input.profile === true
      ? { attempts: 0, created: 0, failed: 0, elapsedUs: 0 }
      : undefined,
    observation: undefined,
    log: '',
    stop: {},
    sample: sampleStat,
  };
}

function installJobFileSystem(getJob) {
  const failWrite = () => { throw new Error('Candidate observation attempted to write an artifact.'); };
  function recordRead(job, file, digest) {
    const name = normalize(file);
    const before = job.reads.get(name);
    if (before !== undefined && before !== digest) throw new Error('Candidate input changed: ' + name);
    job.reads.set(name, digest);
  }
  const jobReadFileSync = (file, options) => {
    const job = getJob();
    if (!job) return read(file, options);
    // Always construct a fresh candidate. Incremental state is an output that
    // the subsequent build may replace, not evidence for the Reference Map.
    if (typeof file === 'string' && normalize(file) === job.buildInfoFile) {
      const error = new Error('Candidate observation does not reuse build info.');
      error.code = 'ENOENT';
      throw error;
    }
    const text = typeof file === 'string' ? job.files.get(normalize(file)) : undefined;
    if (text !== undefined) { job.overlayReads.add(normalize(file)); return options ? text : Buffer.from(text); }
    if (typeof file !== 'string') return read(file, options);
    if (typeof options === 'string' && Buffer.isEncoding(options)) {
      const bytes = read(file);
      recordRead(job, file, digestBytes(bytes));
      return bytes.toString(options);
    }
    const stamp = options && typeof options === 'object' ? fileStamp(file) : undefined;
    const value = read(file, options);
    if (Buffer.isBuffer(value)) recordRead(job, file, digestBytes(value));
    else if (typeof value === 'string') {
      const bytes = read(file);
      if (stamp === undefined || stamp !== fileStamp(file) || bytes.toString(options.encoding) !== value)
        throw new Error('Cannot qualify encoded candidate input: ' + normalize(file));
      recordRead(job, file, digestBytes(bytes));
    }
    return value;
  };
  fs.readFileSync = jobReadFileSync;
  fs.existsSync = file => {
    const job = getJob();
    if (!job) return exists(file);
    return typeof file === 'string' && (job.files.has(normalize(file)) || job.directories.has(normalize(file))) || exists(file);
  };
  fs.statSync = (file, options) => {
    const job = getJob();
    if (!job) return stat(file, options);
    const name = typeof file === 'string' ? normalize(file) : '';
    if (!job.files.has(name) && !job.directories.has(name)) return stat(file, options);
    if (job.files.has(name)) job.overlayReads.add(name);
    return Object.assign(Object.create(job.sample), {
      size: job.files.has(name) ? Buffer.byteLength(job.files.get(name)) : 0,
      isFile: () => job.files.has(name), isDirectory: () => job.directories.has(name),
    });
  };
  fs.readdirSync = (file, options) => {
    const job = getJob();
    if (!job) return readdir(file, options);
    const name = normalize(file);
    if (!job.directories.has(name)) return readdir(file, options);
    const values = exists(name) ? readdir(file, options) : [];
    const names = new Set(values.map(value => typeof value === 'string' ? value : value.name));
    for (const item of [...job.files.keys(), ...job.directories]) {
      if (path.dirname(item) !== name || names.has(path.basename(item))) continue;
      const child = path.basename(item);
      names.add(child);
      values.push(options && options.withFileTypes ? {
        name: child, parentPath: name,
        isFile: () => job.files.has(item), isDirectory: () => job.directories.has(item),
        isSymbolicLink: () => false,
      } : child);
    }
    return values;
  };
  const jobRealpathSync = (file, options) => {
    const job = getJob();
    if (!job) return realpath(file, options);
    return exists(file) ? realpath(file, options) : normalize(file);
  };
  jobRealpathSync.native = jobRealpathSync;
  fs.realpathSync = jobRealpathSync;
  const origWriteFileSync = fs.writeFileSync;
  const origMkdirSync = fs.mkdirSync;
  const origUnlinkSync = fs.unlinkSync;
  fs.writeFileSync = (...args) => { if (getJob()) failWrite(); return origWriteFileSync(...args); };
  fs.openSync = (file, flags, ...rest) => {
    if (getJob() && flags !== 'r' && flags !== fs.constants.O_RDONLY) failWrite();
    return open(file, flags, ...rest);
  };
  fs.mkdirSync = (...args) => { if (getJob()) failWrite(); return origMkdirSync(...args); };
  fs.unlinkSync = (...args) => { if (getJob()) failWrite(); return origUnlinkSync(...args); };
  return { jobReadFileSync, recordRead };
}
`;

// Keep argv bounded and retain the original plain Node compiler realm. Source
// comes only from this module over the private parent/child pipe, never a file
// loader or a caller-provided script.
export const vueCandidateWorkerBootstrap: string = `
const job = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
require('node:vm').compileFunction(job.source, ['require', 'input'])(require, job.request);
`;

export const vueCandidatePoolBootstrap: string = `
const protocol = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
protocol.once('line', source => {
  require('node:vm').compileFunction(JSON.parse(source), ['require', 'protocol'])(require, protocol);
});
`;

export function vueCandidateWorkerRequest(payload: string): string {
  return `{"source":${JSON.stringify(vueCandidateWorker)},"request":${payload}}`;
}

/** Runs in an isolated Node process. Keep the worker self-contained: vue-tsc
 * patches the compiler module loader and must never patch Limina's runtime. */
export const vueCandidateWorker: string = `
${sharedWorkerBody}
const fromVue = createRequire(input.vueTsc);
const activeJob = createJobState(input, stat(process.cwd()));
const output = process.stdout.write.bind(process.stdout);
const outputProgramWork = activeJob.programWork && process.stderr.write.bind(process.stderr);
const { recordRead: recordJobRead } = installJobFileSystem(() => activeJob);
function recordRead(file, digest) { recordJobRead(activeJob, file, digest); }
${observePluginResolutions}
process.stdout.write = text => { activeJob.log += String(text); return true; };
process.stderr.write = process.stdout.write;
process.exit = code => { throw new Error('vue-tsc exited before observation: ' + code + ': ' + activeJob.log); };
const proxy = fromVue('@volar/typescript/lib/node/proxyCreateProgram');
const original = proxy.proxyCreateProgram;
if (typeof original !== 'function') throw new Error('Unsupported Volar Program proxy.');
proxy.proxyCreateProgram = createProgramObserver(() => activeJob, pluginResolutions, original);
process.argv = [process.execPath, fromVue.resolve('vue-tsc/bin/vue-tsc.js'), '-p', input.generatedConfig, '--pretty', 'false'];
try { fromVue(process.argv[1]); }
catch (error) { if (error !== activeJob.stop) { output(JSON.stringify({ error: String(error?.stack ?? error), log: activeJob.log })); process.exitCode = 1; } }
outputProgramWork?.(JSON.stringify(activeJob.programWork));
if (activeJob.observation) output(JSON.stringify(activeJob.observation));
`;

/** Long-lived NDJSON worker for plugin-free Vue candidate jobs. Reuses Node
 * boot, vue-tsc, @vue/language-core and @volar/typescript across jobs while
 * resetting per-job filesystem overlays, reads, checks, cwd and telemetry. */
export const vueCandidatePoolWorker: string = String.raw`
${sharedWorkerBody}
const vueTscPath = process.argv[1];
const baseCwd = process.cwd();
const protocolOut = process.stdout.write.bind(process.stdout);
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realExit = process.exit.bind(process);
const fromVue = createRequire(vueTscPath);
const vueTscBinPath = fromVue.resolve('vue-tsc/bin/vue-tsc.js');
const proxy = fromVue('@volar/typescript/lib/node/proxyCreateProgram');
const originalProxy = proxy.proxyCreateProgram;
if (typeof originalProxy !== 'function') throw new Error('Unsupported Volar Program proxy.');
let activeJob = null;
const { jobReadFileSync, recordRead } = installJobFileSystem(() => activeJob);
const sharedSourceFiles = new Map();
proxy.proxyCreateProgram = createProgramObserver(
  () => activeJob,
  () => [],
  originalProxy,
  sharedSourceFiles,
  recordRead,
);

// Cache compiled patched _tsc.js runners per (tscPath, extensions) so warm
// worker jobs avoid re-reading, regex-patching and V8-compiling 6MB+ of _tsc.js
// while still recording exact tsc.js/_tsc.js read digests into job.reads.
const compiledRunners = new Map();
let runTscModule = null;
let runTscModulePath = null;
let proxyApiModulePath = null;
try {
  runTscModulePath = fromVue.resolve('@volar/typescript/lib/quickstart/runTsc');
  proxyApiModulePath = fromVue.resolve('@volar/typescript/lib/node/proxyCreateProgram');
  runTscModule = fromVue(runTscModulePath);
} catch {
  runTscModule = null;
}
if (
  runTscModule &&
  typeof runTscModule.runTsc === 'function' &&
  typeof runTscModule.transformTscContent === 'function'
) {
  const origRunTsc = runTscModule.runTsc;
  const EXEC_MARKER = 'executeCommandLine(sys, noop, sys.args);';
  let activeGetLanguagePlugins = () => [];
  const delegatedGetLanguagePlugins = (...args) =>
    activeGetLanguagePlugins(...args);
  runTscModule.runTsc = (tscPath, options, _getLanguagePlugins, typescriptObject) => {
    const extraSupportedExtensions = Array.isArray(options)
      ? options
      : options.extraSupportedExtensions;
    const extraExtensionsToRemove = Array.isArray(options)
      ? []
      : options.extraExtensionsToRemove;
    const runnerKey = JSON.stringify([
      normalize(tscPath),
      extraSupportedExtensions,
      extraExtensionsToRemove,
      typescriptObject ?? null,
    ]);
    const tscStamp = fileStamp(tscPath);
    const cached = tscStamp !== undefined ? compiledRunners.get(runnerKey) : undefined;
    if (
      cached !== undefined &&
      cached.tscStamp === tscStamp &&
      (cached.shimPath === null || fileStamp(cached.shimPath) === cached.shimStamp)
    ) {
      if (activeJob) {
        recordRead(activeJob, tscPath, cached.tscDigest);
        if (cached.shimPath !== null) {
          recordRead(activeJob, cached.shimPath, cached.shimDigest);
        }
      }
      activeGetLanguagePlugins = _getLanguagePlugins;
      runTscModule.getLanguagePlugins = delegatedGetLanguagePlugins;
      return cached.execute(process.argv.slice(2));
    }
    let compiledExecute = null;
    let compiledRecord = null;
    try {
      const tscBytes = read(tscPath);
      const tscDigest = digestBytes(tscBytes);
      let tscText = tscBytes.toString('utf8');
      let resolvedTscPath = tscPath;
      let shimPath = null;
      let shimStamp = null;
      let shimDigest = null;
      let patched;
      try {
        patched = runTscModule.transformTscContent(
          tscText,
          proxyApiModulePath,
          extraSupportedExtensions,
          extraExtensionsToRemove,
          runTscModulePath,
          typescriptObject,
        );
      } catch {
        const requireRegex = /module\.exports\s*=\s*require\((?:"|')(?<path>\.\/\w+\.js)(?:"|')\)/;
        const requirePath = requireRegex.exec(tscText)?.groups?.path;
        if (!requirePath) throw new Error('Shim path not found');
        shimPath = path.join(path.dirname(tscPath), requirePath);
        shimStamp = fileStamp(shimPath);
        const shimBytes = read(shimPath);
        shimDigest = digestBytes(shimBytes);
        tscText = shimBytes.toString('utf8');
        resolvedTscPath = shimPath;
        patched = runTscModule.transformTscContent(
          tscText,
          proxyApiModulePath,
          extraSupportedExtensions,
          extraExtensionsToRemove,
          runTscModulePath,
          typescriptObject,
        );
      }
      const markerIndex = patched.lastIndexOf(EXEC_MARKER);
      if (
        markerIndex !== -1 &&
        tscStamp !== undefined &&
        (shimPath === null || shimStamp !== undefined)
      ) {
        const reusableSource =
          patched.slice(0, markerIndex) +
          'module.exports = { execute: (args) => { sys.getCurrentDirectory = () => process.cwd(); return executeCommandLine(sys, noop, args); } };' +
          patched.slice(markerIndex + EXEC_MARKER.length);
        const runnerModule = { exports: {} };
        const runnerRequire = createRequire(resolvedTscPath);
        const runnerFn = new Function(
          'exports',
          'require',
          'module',
          '__filename',
          '__dirname',
          reusableSource,
        );
        runTscModule.getLanguagePlugins = delegatedGetLanguagePlugins;
        runnerFn(
          runnerModule.exports,
          runnerRequire,
          runnerModule,
          resolvedTscPath,
          path.dirname(resolvedTscPath),
        );
        if (typeof runnerModule.exports.execute === 'function') {
          compiledExecute = runnerModule.exports.execute;
          compiledRecord = {
            tscStamp,
            tscDigest,
            shimPath,
            shimStamp,
            shimDigest,
            execute: compiledExecute,
          };
        }
      }
    } catch {
      // Fall back to standard runTsc on any unsupported TS/Volar shape.
      compiledExecute = null;
      compiledRecord = null;
    }
    if (compiledExecute !== null && compiledRecord !== null) {
      while (compiledRunners.size >= 8) {
        const oldest = compiledRunners.keys().next().value;
        if (oldest === undefined) break;
        compiledRunners.delete(oldest);
      }
      compiledRunners.set(runnerKey, compiledRecord);
      if (activeJob) {
        recordRead(activeJob, tscPath, compiledRecord.tscDigest);
        if (compiledRecord.shimPath !== null && compiledRecord.shimDigest !== null) {
          recordRead(activeJob, compiledRecord.shimPath, compiledRecord.shimDigest);
        }
      }
      activeGetLanguagePlugins = _getLanguagePlugins;
      runTscModule.getLanguagePlugins = delegatedGetLanguagePlugins;
      return compiledExecute(process.argv.slice(2));
    }
    return origRunTsc(tscPath, options, _getLanguagePlugins, typescriptObject);
  };
}

function runJob(cwd, input) {
  const prevStdout = process.stdout.write;
  const prevStderr = process.stderr.write;
  const prevExit = process.exit;
  let status = 0;
  let stdoutText = '';
  let stderrText = '';
  try {
    process.chdir(cwd);
    const job = createJobState(input, stat(cwd));
    activeJob = job;
    process.stdout.write = text => { job.log += String(text); return true; };
    process.stderr.write = process.stdout.write;
    process.exit = code => { throw new Error('vue-tsc exited before observation: ' + code + ': ' + job.log); };
    process.argv = [process.execPath, vueTscBinPath, '-p', input.generatedConfig, '--pretty', 'false'];
    process.exitCode = 0;
    delete fromVue.cache[vueTscBinPath];
    try {
      fromVue(vueTscBinPath);
    } catch (error) {
      if (error !== job.stop) {
        stdoutText = JSON.stringify({ error: String(error?.stack ?? error), log: job.log });
        status = 1;
      }
    }
    if (job.programWork) stderrText = JSON.stringify(job.programWork);
    if (job.observation) stdoutText = JSON.stringify(job.observation);
  } catch (error) {
    stdoutText = JSON.stringify({ error: String(error?.stack ?? error), log: activeJob?.log ?? '' });
    status = 1;
  } finally {
    activeJob = null;
    fs.readFileSync = jobReadFileSync;
    process.stdout.write = prevStdout;
    process.stderr.write = prevStderr;
    process.exit = prevExit;
    process.exitCode = 0;
    try { process.chdir(baseCwd); } catch {}
  }
  return { status, stdout: stdoutText, stderr: stderrText };
}

const rl = protocol;
rl.on('line', line => {
  if (!line) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch (error) {
    realStderrWrite('Invalid NDJSON job message: ' + String(error) + '\n');
    realExit(1);
    return;
  }
  const result = runJob(message.cwd, message.request);
  protocolOut(JSON.stringify({ id: message.id, ...result }) + '\n');
});
rl.on('close', () => {
  realExit(0);
});
`;

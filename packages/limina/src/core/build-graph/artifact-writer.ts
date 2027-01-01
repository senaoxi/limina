import { isPathInsideDirectory } from '#utils/path';
import { readFile } from 'node:fs/promises';
import type { BoundArtifactByteSource } from '../../domain/artifacts/content';
import type {
  ArtifactKind,
  ArtifactPlan,
  GeneratedArtifact,
} from '../../domain/artifacts/plan';
import {
  bindVirtualFileSources,
  copyVirtualFiles,
  hasVirtualFileOverlay,
  type VirtualFileSource,
} from '../../domain/artifacts/virtual-files';
import { reserveEvidenceBytes } from '../../utils/evidence-budget';
import { artifactDigest, readArtifactBytes } from './artifact-file-bytes';
import { generatedManifestPath } from './generated/paths';
import { stringifyJson } from './problems';
import type { GeneratedGraphWriteContext } from './types';

function getGeneratedArtifactKind(filePath: string): ArtifactKind {
  if (
    filePath.endsWith(generatedManifestPath) ||
    filePath.endsWith('/generated-artifacts/manifest.json') ||
    filePath.endsWith('/producer-manifest.json') ||
    filePath.endsWith('/build-manifest.json')
  ) {
    return 'generated-manifest';
  }
  return filePath.includes('/knip/') ? 'tool-config' : 'generated-config';
}

function createGeneratedArtifact(
  filePath: string,
  content: string,
): GeneratedArtifact {
  return {
    content,
    kind: getGeneratedArtifactKind(filePath),
    origin: { domain: 'declaration-build' },
    path: filePath,
  };
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function readExistingContent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}

async function getArtifactWriteStatus(options: {
  content: string;
  filePath: string;
}): Promise<'create' | 'unchanged' | 'update'> {
  const previousContent = await readExistingContent(options.filePath);
  if (previousContent === options.content) {
    return 'unchanged';
  }
  return previousContent === null ? 'create' : 'update';
}

export async function writeGeneratedJson(options: {
  context: GeneratedGraphWriteContext;
  filePath: string;
  value: unknown;
}): Promise<void> {
  return writeGeneratedContent({
    ...options,
    content: stringifyJson(options.value),
  });
}

export function recordGeneratedContent(options: {
  context: GeneratedGraphWriteContext;
  filePath: string;
  content: string;
  status: 'create' | 'unchanged' | 'update';
}): void {
  const { context, filePath, content, status } = options;
  const artifact = createGeneratedArtifact(filePath, content);
  context.expectedFiles.add(filePath);
  context.files.set(filePath, content);
  context.changes.push({ artifact, status });
  if (status !== 'unchanged') {
    context.changed = true;
  }
}

export async function writeGeneratedContent(options: {
  context: GeneratedGraphWriteContext;
  filePath: string;
  content: string;
}): Promise<void> {
  const { content, context, filePath } = options;
  // Native evidence still sees the workspace's virtual declaration projects.
  // Only the requested output closure belongs to this materialization.
  if (
    context.outputRoot !== undefined &&
    !isPathInsideDirectory(filePath, context.outputRoot)
  ) {
    context.files.set(filePath, content);
    return;
  }
  const status = await getArtifactWriteStatus({
    content,
    filePath: options.filePath,
  });
  recordGeneratedContent({
    context: options.context,
    filePath: options.filePath,
    content,
    status,
  });
}

function readGeneratedByteSource(source: BoundArtifactByteSource): string {
  const reservation = reserveEvidenceBytes('decode', 0);
  try {
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    let content = '';
    const read = function* () {
      for (const chunk of source.chunks()) {
        const units =
          typeof chunk === 'string' ? chunk.length : chunk.byteLength;
        reservation.resize((content.length + units + 3) * 4);
        content +=
          typeof chunk === 'string'
            ? chunk
            : decoder.decode(chunk, { stream: true });
        yield chunk;
      }
    };
    source.verify(read());
    return content + decoder.decode();
  } finally {
    reservation.release();
  }
}

interface GeneratedFileSource extends VirtualFileSource {
  readonly bytes: BoundArtifactByteSource;
}

const stagedFileSources = new WeakMap<GeneratedArtifact, GeneratedFileSource>();

export function stageGeneratedByteSource(options: {
  context: GeneratedGraphWriteContext;
  filePath: string;
  source: BoundArtifactByteSource;
  digest: string;
}): void {
  const { context, filePath, source, digest } = options;
  let status: 'create' | 'unchanged' | 'update';
  try {
    status =
      artifactDigest(readArtifactBytes(filePath)) === digest
        ? 'unchanged'
        : 'update';
  } catch (error) {
    if (isMissingFileError(error)) {
      status = 'create';
    } else {
      throw error;
    }
  }
  context.expectedFiles.add(filePath);
  context.files.set(filePath, '');
  const artifact: GeneratedArtifact = {
    byteSource: source,
    get content() {
      return readGeneratedByteSource(source);
    },
    kind: getGeneratedArtifactKind(filePath),
    origin: { domain: 'declaration-build' },
    path: filePath,
  };
  stagedFileSources.set(artifact, {
    bytes: source,
    digest,
    read: () => readGeneratedByteSource(source),
  });
  context.changes.push({ artifact, status });
  context.changed ||= status !== 'unchanged';
}

export function copyGeneratedFiles(
  files: ReadonlyMap<string, string>,
  plan?: ArtifactPlan,
): Map<string, string> {
  const values = copyVirtualFiles(files);
  if (plan === undefined || hasVirtualFileOverlay(files)) return values;
  const sources = new Map<string, VirtualFileSource>();
  for (const change of plan.changes) {
    if (change.status === 'delete') {
      sources.delete(change.path);
      continue;
    }
    const artifact = change.artifact;
    const bytes = artifact.byteSource;
    if (bytes === undefined || !values.has(artifact.path)) {
      sources.delete(artifact.path);
      continue;
    }
    const staged = stagedFileSources.get(artifact);
    sources.set(
      artifact.path,
      staged?.bytes === bytes
        ? staged
        : { read: () => readGeneratedByteSource(bytes) },
    );
  }
  return sources.size === 0 ? values : bindVirtualFileSources(values, sources);
}

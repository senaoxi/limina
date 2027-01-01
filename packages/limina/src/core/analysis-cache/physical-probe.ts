import {
  type AnalysisRead,
  type AnalysisReadDescriptor,
  hasActiveAnalysisReads,
  observeAnalysisRead,
} from '#utils/analysis-input';
import { BrandTarget } from '#utils/brand-target';
import { normalizeAbsolutePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import type { InputKind } from './contracts';

// A weak table can grow with every short-lived probe. Stamp only the
// original read so copying it cannot authorize another reader.
class PhysicalProbe extends BrandTarget {
  static isNative(input: AnalysisRead): boolean {
    return #native in input && input.#native;
  }
  static hasKey(input: AnalysisRead): boolean {
    return #native in input;
  }
  readonly #native: boolean;
  constructor(input: AnalysisRead, isNative: boolean) {
    super(input);
    this.#native = isNative;
    if (workflowMode() !== 'active') return;
    Object.freeze(input.descriptor);
    Object.freeze(input);
  }
}

export function isPhysicalProbe(input: AnalysisRead): boolean {
  return PhysicalProbe.isNative(input);
}

export function hasCanonicalProbeKey(input: AnalysisRead): boolean {
  return workflowMode() === 'active' && PhysicalProbe.hasKey(input);
}

type PathReadKind = Extract<
  AnalysisReadDescriptor,
  {
    kind:
      | 'file'
      | 'directory'
      | 'directories'
      | 'realpath'
      | 'typescript-content'
      | 'file-binding'
      | 'file-identity';
  }
>['kind'];

function pathRead(
  file: string,
  kind: PathReadKind,
  key: string,
  value: unknown,
  read: AnalysisRead['read'],
  replayReader?: object,
  configStamp?: string,
): AnalysisRead {
  return {
    path: file,
    descriptor: { kind, path: file },
    key,
    value,
    read,
    ...(replayReader !== undefined && { replayReader }),
    ...(configStamp !== undefined && { configStamp }),
  };
}

export function resolutionExecutionInput(
  inputId: string,
  kind: InputKind,
  path: string,
  receipt: Pick<AnalysisRead, 'value' | 'read' | 'descriptor'>,
): AnalysisRead {
  const isCanonical =
    workflowMode() === 'active' &&
    inputId === JSON.stringify(['physical', kind, path]);
  const key = isCanonical
    ? inputId
    : JSON.stringify(['resolution-execution', kind, path]);
  if (kind !== 'file' && kind !== 'directory' && kind !== 'missing-child')
    return { key, path, ...receipt };
  if (!isCanonical)
    return { key, path, descriptor: { kind, path }, ...receipt };
  const input: AnalysisRead =
    kind === 'missing-child'
      ? {
          path,
          descriptor: { kind: 'missing-child', path },
          key,
          value: receipt.value,
          read: receipt.read,
        }
      : pathRead(path, kind, key, receipt.value, receipt.read);
  // eslint-disable-next-line no-new -- Mark an owned resolution key without granting Native sharing.
  new PhysicalProbe(input, false);
  return input;
}

export function observePathRead<T>(
  file: string,
  kind: PathReadKind,
  read: () => T,
  replayReader?: object,
  precomputed?: { configStamp?: string; value: T },
): T {
  const value = precomputed === undefined ? read() : precomputed.value;
  if (!hasActiveAnalysisReads()) return value;
  const input = pathRead(
    file,
    kind,
    JSON.stringify([kind, file]),
    value,
    read,
    replayReader,
    precomputed?.configStamp,
  );
  const canShare =
    kind === 'file' ||
    kind === 'directory' ||
    (['file-binding', 'file-identity', 'typescript-content'].includes(kind) &&
      workflowMode() === 'active');
  if (replayReader === undefined && normalizeAbsolutePath(file) === file) {
    if (canShare)
      // eslint-disable-next-line no-new -- Install a private field on the original input.
      new PhysicalProbe(input, true);
    else if (
      workflowMode() === 'active' &&
      (kind === 'realpath' || kind === 'directories')
    )
      // eslint-disable-next-line no-new -- Mark canonical replay key without Native sharing.
      new PhysicalProbe(input, false);
  }
  observeAnalysisRead(input);
  return value;
}

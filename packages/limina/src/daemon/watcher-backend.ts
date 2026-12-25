import { compareCodeUnits } from '#utils/collections';
import type {
  AsyncSubscription,
  BackendType,
  SubscribeCallback,
} from '@parcel/watcher';
import { ignoredWatchNames } from '../core/workspace/validated-context';

const backends: Partial<Record<NodeJS.Platform, BackendType>> = {
  darwin: 'fs-events',
  linux: 'inotify',
  win32: 'windows',
};
export const backend: BackendType | undefined = backends[process.platform];

function literalPattern(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

function insensitivePattern(literal: string): string {
  return literal.replaceAll(
    /[a-z]/giu,
    (char) => `[${char.toLowerCase()}${char.toUpperCase()}]`,
  );
}

function nativeIgnore(
  names: readonly string[],
  isAnchor: boolean,
): (string | RegExp)[] {
  // 2.6.0 guesses whether strings are globs, even for absolute paths.
  // A flagless RegExp is matched against a native, root-relative path.
  const separator = process.platform === 'win32' ? String.raw`[\\/]` : '/';
  const excluded = ignoredWatchNames.map((name) => {
    const literal = literalPattern(name);
    return process.platform === 'linux' ? literal : insensitivePattern(literal);
  });
  const ignore: (string | RegExp)[] = [
    ...ignoredWatchNames,
    new RegExp(`(?:^|${separator})(?:${excluded.join('|')})(?:${separator}|$)`),
  ];
  if (isAnchor) {
    // Parcel is recursive. Reject all but these immediate names before
    // descending or delivering. Core applies the compiler's exact casing policy.
    const allowed = names.map((name) =>
      insensitivePattern(literalPattern(name)),
    );
    ignore.push(new RegExp(`^(?!(?:${allowed.join('|')})$)`));
  } else if (names.length > 0) {
    const paths = names.map((cut) => {
      const literal = literalPattern(cut);
      return (
        process.platform === 'linux' ? literal : insensitivePattern(literal)
      ).replaceAll('/', () => separator);
    });
    ignore.push(new RegExp(`^(?:${paths.join('|')})(?:${separator}|$)`));
  }
  return ignore;
}

export interface WatcherBackend {
  subscribe(
    root: string,
    names: ReadonlySet<string>,
    isAnchor: boolean,
    notify: SubscribeCallback,
  ): Promise<AsyncSubscription>;
}

// Loading the daemon module must not load a platform binary for CLI reads.
export async function loadWatcherBackend(): Promise<WatcherBackend> {
  const { subscribe } = await import('@parcel/watcher');
  return {
    subscribe(root, names, isAnchor, notify) {
      return subscribe(root, notify, {
        backend: backends[process.platform],
        ignore: nativeIgnore([...names].sort(compareCodeUnits), isAnchor),
      });
    },
  };
}

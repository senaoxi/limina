import { compareCodeUnits } from '#utils/collections';
import type {
  AsyncSubscription,
  BackendType,
  SubscribeCallback,
} from '@parcel/watcher';
import { fixedDirectoryPattern } from '../core/discovery-patterns';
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

function nativeIgnore(
  names: readonly string[],
  isAnchor: boolean,
  links?: readonly string[],
): (string | RegExp)[] {
  // 2.6.0 guesses whether strings are globs, even for absolute paths.
  // A flagless RegExp is matched against a native, root-relative path.
  const separator = process.platform === 'win32' ? String.raw`[\\/]` : '/';
  const ignore: (string | RegExp)[] = [];
  if (isAnchor) {
    // Parcel is recursive. Reject all but these immediate names before
    // descending or delivering. Core applies the compiler's exact casing policy.
    const allowed = names.map((name) =>
      fixedDirectoryPattern(literalPattern(name), false),
    );
    ignore.push(new RegExp(`^(?!(?:${allowed.join('|')})$)`));
    return ignore;
  }
  const relativePattern = (name: string) =>
    fixedDirectoryPattern(literalPattern(name)).replaceAll(
      '/',
      () => separator,
    );
  const excluded = ignoredWatchNames.map(relativePattern);
  const fixed = `(?:^|${separator})(?:${excluded.join('|')})(?:${separator}|$)`;
  if (links) {
    const bindings = links.map(relativePattern);
    ignore.push(
      new RegExp(String.raw`^(?!(?:${bindings.join('|')})$)[\s\S]*${fixed}`),
    );
  } else {
    ignore.push(...ignoredWatchNames, new RegExp(fixed));
  }
  if (names.length > 0) {
    const paths = names.map(relativePattern);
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
    links?: readonly string[],
  ): Promise<AsyncSubscription>;
}

// Loading the daemon module must not load a platform binary for CLI reads.
export async function loadWatcherBackend(): Promise<WatcherBackend> {
  const { subscribe } = await import('@parcel/watcher');
  return {
    subscribe(root, names, isAnchor, notify, links) {
      return subscribe(root, notify, {
        backend: backends[process.platform],
        ignore: nativeIgnore(
          [...names].sort(compareCodeUnits),
          isAnchor,
          links,
        ),
      });
    },
  };
}

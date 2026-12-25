import { compareCodeUnits } from '#utils/collections';
import type {
  AsyncSubscription,
  BackendType,
  SubscribeCallback,
} from '@parcel/watcher';
import fs, { lstatSync } from 'node:fs';
import nodePath from 'node:path';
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

function nativeIgnorePatterns(
  names: readonly string[],
  isAnchor: boolean,
  platform: NodeJS.Platform = process.platform,
): RegExp[] {
  // Match flagless RegExps against a native, root-relative path.
  const separator = platform === 'win32' ? String.raw`[\\/]` : '/';
  const excluded = ignoredWatchNames.map((name) => {
    const literal = literalPattern(name);
    return platform === 'linux' ? literal : insensitivePattern(literal);
  });
  const patterns: RegExp[] = [
    new RegExp(`(?:^|${separator})(?:${excluded.join('|')})(?:${separator}|$)`),
  ];
  if (isAnchor) {
    // Watchers are recursive. Reject all but these immediate names before
    // descending or delivering. Core applies the compiler's exact casing policy.
    const allowed = names.map((name) =>
      insensitivePattern(literalPattern(name)),
    );
    patterns.push(new RegExp(`^(?!(?:${allowed.join('|')})$)`));
  } else if (names.length > 0) {
    const paths = names.map((cut) => {
      const literal = literalPattern(cut);
      return (
        platform === 'linux' ? literal : insensitivePattern(literal)
      ).replaceAll('/', () => separator);
    });
    patterns.push(new RegExp(`^(?:${paths.join('|')})(?:${separator}|$)`));
  }
  return patterns;
}

function nativeIgnore(
  names: readonly string[],
  isAnchor: boolean,
): (string | RegExp)[] {
  // 2.6.0 guesses whether strings are globs, even for absolute paths.
  // A flagless RegExp is matched against a native, root-relative path.
  return [...ignoredWatchNames, ...nativeIgnorePatterns(names, isAnchor)];
}

function optionalWatchEntry(filePath: string) {
  try {
    return {
      entry: lstatSync(filePath, { throwIfNoEntry: false }),
      unreadable: false,
    };
  } catch {
    return { entry: undefined, unreadable: true };
  }
}

// On Windows, @parcel/watcher 2.6.0's WindowsBackend::unsubscribe destroys
// Subscription (and its OVERLAPPED buffer) while ReadDirectoryChangesW I/O on
// the backend thread still has a pending completion APC, causing a native UAF
// crash on reset/close. Node's recursive fs.watch uses the same single-handle
// Win32 ReadDirectoryChangesW API through libuv's IOCP teardown.
function createWindowsWatcherBackend(): WatcherBackend {
  return {
    async subscribe(root, names, isAnchor, notify) {
      if (!lstatSync(root).isDirectory()) {
        throw new Error(`Watch root is not a directory: ${root}`);
      }
      const patterns = nativeIgnorePatterns(
        [...names].sort(compareCodeUnits),
        isAnchor,
        'win32',
      );
      let isClosed = false;
      const watcher = fs.watch(
        root,
        { persistent: false, recursive: true },
        (eventType, filename) => {
          if (isClosed) return;
          if (typeof filename !== 'string' || filename.length === 0) {
            isClosed = true;
            watcher.close();
            notify(new Error('Watch event missing filename.'), []);
            return;
          }
          const relative = filename.replace(/^[\\/]+/u, '');
          if (relative === '.' || relative === '..' || relative.length === 0) {
            notify(null, [{ path: root, type: 'update' }]);
            return;
          }
          if (patterns.some((pattern) => pattern.test(relative))) return;
          const fullPath = nodePath.join(root, ...relative.split(/[\\/]+/u));
          const { entry, unreadable } = optionalWatchEntry(fullPath);
          if (eventType === 'change') {
            if (entry?.isDirectory()) return;
            notify(null, [
              {
                path: fullPath,
                type: entry || unreadable ? 'update' : 'delete',
              },
            ]);
            return;
          }
          notify(null, [
            {
              path: fullPath,
              type: entry || unreadable ? 'create' : 'delete',
            },
          ]);
        },
      );
      watcher.on('error', (error) => {
        if (isClosed) return;
        isClosed = true;
        try {
          watcher.close();
        } catch {
          // Already closing or closed.
        }
        notify(error, []);
      });
      return {
        async unsubscribe() {
          if (isClosed) return;
          isClosed = true;
          watcher.close();
        },
      };
    },
  };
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
  if (process.platform === 'win32') {
    return createWindowsWatcherBackend();
  }
  const { subscribe } = await import('@parcel/watcher');
  return {
    subscribe(root, names, isAnchor, notify) {
      return subscribe(root, notify, {
        backend,
        ignore: nativeIgnore([...names].sort(compareCodeUnits), isAnchor),
      });
    },
  };
}

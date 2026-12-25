// Run the built server with an explicit delivery barrier for one file. No
// preload flags or test switches are needed in either production process.
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const directory = path.join(process.argv[2], 'scripts');
const target = path.join(directory, 'extra.ts');
const barrier = {};
if (process.platform === 'win32') {
  const watchedRoot = path.dirname(directory).toLowerCase();
  const relativeTarget = path
    .relative(path.dirname(directory), target)
    .toLowerCase();
  const watch = fs.watch;
  fs.watch = (root, options, listener) => {
    const callback = typeof options === 'function' ? options : listener;
    const settings = typeof options === 'function' ? undefined : options;
    if (!callback || path.resolve(String(root)).toLowerCase() !== watchedRoot) {
      return settings === undefined
        ? watch(root, callback)
        : watch(root, settings, callback);
    }
    const watcher = watch(root, settings, (eventType, filename) => {
      if (
        typeof filename === 'string' &&
        path.normalize(filename).toLowerCase() === relativeTarget
      ) {
        return;
      }
      callback(eventType, filename);
    });
    const release = () =>
      callback('rename', path.relative(path.dirname(directory), target));
    barrier.native = release;
    const close = watcher.close.bind(watcher);
    watcher.close = () => {
      if (barrier.native === release) barrier.native = undefined;
      return close();
    };
    return watcher;
  };
  syncBuiltinESMExports();
} else {
  // Install the barrier before the server imports the native CJS wrapper.
  // Forward unrelated events and gate only the target in the Parcel stream.
  const parcel = createRequire(process.argv[5])('@parcel/watcher');
  const subscribe = parcel.subscribe;
  parcel.subscribe = async (root, callback, options) => {
    if (path.resolve(root) !== path.dirname(directory))
      return subscribe(root, callback, options);
    const subscription = await subscribe(
      root,
      (error, events) => {
        if (error) {
          callback(error, events);
          return;
        }
        const forwarded = events.filter((event) => event.path !== target);
        if (forwarded.length > 0) callback(null, forwarded);
      },
      options,
    );
    const release = () =>
      callback(null, [
        { path: target, type: fs.existsSync(target) ? 'create' : 'delete' },
      ]);
    barrier.native = release;
    return {
      unsubscribe() {
        if (barrier.native === release) barrier.native = undefined;
        return subscription.unsubscribe();
      },
    };
  };
}

const control = createInterface({ input: process.stdin });
control.on('line', (action) => {
  const deliver = barrier.native;
  if (action === 'release') deliver?.();
  process.stdout.write(deliver ? 'ready\n' : 'missing\n');
});

await import(pathToFileURL(process.argv[5]).href);

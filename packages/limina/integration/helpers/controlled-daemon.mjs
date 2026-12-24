// Run the built server with an explicit delivery barrier for one file. No
// preload flags or test switches are needed in either production process.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const directory = path.join(process.argv[2], 'scripts');
const target = path.join(directory, 'extra.ts');
const barrier = {};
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

const control = createInterface({ input: process.stdin });
control.on('line', (action) => {
  const deliver = barrier.native;
  if (action === 'release') deliver?.();
  process.stdout.write(deliver ? 'ready\n' : 'missing\n');
});

await import(pathToFileURL(process.argv[5]).href);

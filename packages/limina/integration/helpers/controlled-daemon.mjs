// Run the built server with an explicit delivery barrier for selected files. No
// preload flags or test switches are needed in either production process.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const inputs = process.argv.slice(6);
const existing = new Set(inputs.filter((file) => fs.existsSync(file)));
const barrier = {};
// All three production watcher backends now use Parcel. Install the barrier
// before the server imports its native CJS wrapper. Native Windows paths can
// differ in separators and casing from the fixture's spelling.
const pathKey = (value) => {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const held = new Set(inputs.map(pathKey));
const parcel = createRequire(process.argv[5])('@parcel/watcher');
const subscribe = parcel.subscribe;
parcel.subscribe = async (root, callback, options) => {
  if (pathKey(root) !== pathKey(process.argv[2]))
    return subscribe(root, callback, options);
  const subscription = await subscribe(
    root,
    (error, events) => {
      if (error) {
        callback(error, events);
        return;
      }
      const forwarded = events.filter(
        (event) => !held.has(pathKey(event.path)),
      );
      if (forwarded.length > 0) callback(null, forwarded);
    },
    options,
  );
  const release = (file) => {
    const type = existing.has(file) ? 'update' : 'create';
    callback(null, [
      { path: file, type: fs.existsSync(file) ? type : 'delete' },
    ]);
  };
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
  if (action === 'release') deliver?.(inputs[0]);
  else if (action === 'other') deliver?.(inputs[1]);
  process.stdout.write(deliver ? 'ready\n' : 'missing\n');
});

await import(pathToFileURL(process.argv[5]).href);
// Let the server finish its shutdown without closing the control pipe first.
process.stdin.unref();

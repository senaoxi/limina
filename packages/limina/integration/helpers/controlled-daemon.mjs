// Run the built server with an explicit delivery barrier for one file. No
// preload flags or test switches are needed in either production process.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const watch = fs.watch;
const directory = path.join(process.argv[2], 'scripts');
const barrier = {};
fs.watch = (root, options, callback) => {
  if (typeof callback !== 'function' || path.resolve(root) !== directory)
    return watch(root, options, callback);
  const handle = watch(root, options, (event, name) => {
    if (name !== 'extra.ts') callback(event, name);
  });
  const release = () => callback('rename', 'extra.ts');
  barrier.deliver = release;
  handle.once('close', () => {
    if (barrier.deliver === release) barrier.deliver = undefined;
  });
  return handle;
};
syncBuiltinESMExports();

const control = createInterface({ input: process.stdin });
control.on('line', (action) => {
  if (action === 'release') barrier.deliver?.();
  process.stdout.write(barrier.deliver ? 'ready\n' : 'missing\n');
});

await import(pathToFileURL(process.argv[5]).href);

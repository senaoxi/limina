// Inspect only the name of each response at the server's real write boundary.
import { Buffer } from 'node:buffer';
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deserialize } from 'node:v8';

const [role, phase] = process.argv.slice(2, 4);
process.argv.splice(1, 3);
function record(event) {
  appendFileSync('events.log', `${event}\n`);
}

if (role === 'daemon') {
  const create = net.createServer;
  net.createServer = (...parameters) => {
    const server = create(...parameters);
    server.prependListener('connection', (socket) => {
      const write = socket.write.bind(socket);
      socket.write = (bytes, ...other) => {
        if (Buffer.isBuffer(bytes) && bytes.length > 4) {
          const { kind } = deserialize(bytes);
          // The header and the V8 payload are corked together. Destroying
          // the socket here loses this reply after the server acted.
          if (kind === phase || kind === 'admitted') record(kind);
          if (kind === phase) {
            socket.destroy();
            return false;
          }
        }
        return write(bytes, ...other);
      };
    });
    return server;
  };
} else {
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, parameters, options) => {
    const files = parameters?.map((argument) => path.basename(argument)) ?? [];
    if (files.includes('daemon-process.js')) {
      return spawn(
        command,
        [fileURLToPath(import.meta.url), 'daemon', phase, ...parameters],
        options,
      );
    }
    const child = spawn(command, parameters, options);
    // Count both a directly launched writer and a completed host request.
    if (files.includes('tsc') && files.includes('-b')) record('checker');
    if (files.includes('checker-host-process.js'))
      child.on('message', (message) => {
        if (message.type === 'result') record('checker');
      });
    return child;
  };
}
syncBuiltinESMExports();
await import(pathToFileURL(process.argv[1]).href);

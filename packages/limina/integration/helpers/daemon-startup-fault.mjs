// Exercise the built client and server. Intercept only the selected Node
// boundary in the owning process, without a preload flag or product switch.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [role, phase, code] = process.argv.slice(2, 5);
process.argv.splice(1, 4);
const failure = () =>
  Object.assign(new Error('private fault detail'), { code });

if (role === 'child') {
  switch (phase) {
    case 'directory': {
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (directory, ...parameters) => {
        if (path.basename(directory).includes('limina-')) throw failure();
        return mkdir(directory, ...parameters);
      };
      break;
    }
    case 'listen-sync': {
      net.Server.prototype.listen = function () {
        throw failure();
      };
      break;
    }
    case 'listen-async': {
      const create = net.createServer;
      net.createServer = (...parameters) => {
        const server = create(...parameters);
        server.listen = () => {
          globalThis.queueMicrotask(() => server.emit('error', failure()));
          return server;
        };
        return server;
      };
      break;
    }
    case 'publish-owner': {
      const link = fs.linkSync;
      fs.linkSync = (from, to) => {
        if (to.endsWith('.json')) throw failure();
        return link(from, to);
      };
      break;
    }
    default: {
      throw new Error('Unknown startup fault');
    }
  }
} else if (phase === 'connect') {
  net.createConnection = () => {
    throw failure();
  };
} else {
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, parameters, options) => {
    if (
      parameters?.some(
        (argument) => path.basename(argument) === 'daemon-process.js',
      )
    ) {
      const child = spawn(
        command,
        [fileURLToPath(import.meta.url), 'child', phase, code, ...parameters],
        options,
      );
      child.on('message', (reply) => {
        fs.appendFileSync('startup.log', `${JSON.stringify(reply)}\n`);
      });
      return child;
    }
    return spawn(command, parameters, options);
  };
}

syncBuiltinESMExports();
await import(pathToFileURL(process.argv[1]).href);

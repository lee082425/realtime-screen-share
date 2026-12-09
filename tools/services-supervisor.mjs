import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const children = new Map();
let stopping = false;

function launch(name, script, args = []) {
  if (stopping || children.has(name)) return;
  const child = spawn(process.execPath, [script, ...args], {
    cwd: root,
    windowsHide: true,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.set(name, child);
  child.stdout.on('data', (data) => process.stdout.write(`[${name}] ${data}`));
  child.stderr.on('data', (data) => process.stderr.write(`[${name}] ${data}`));
  child.on('error', (error) => {
    console.error(`[${name}] failed to start:`, error.message);
  });
  child.on('exit', (code, signal) => {
    children.delete(name);
    if (!stopping) {
      console.error(`[${name}] exited (${code ?? signal}), restarting`);
      setTimeout(() => launch(name, script, args), 1000);
    }
  });
}

function startAll() {
  launch('screen-share', 'server/server.js');
  launch('lan-http', 'tools/https-reverse-proxy.mjs', ['8090', '0.0.0.0']);
}

process.on('SIGINT', () => {
  stopping = true;
  for (const child of children.values()) child.kill();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopping = true;
  for (const child of children.values()) child.kill();
  process.exit(0);
});

startAll();

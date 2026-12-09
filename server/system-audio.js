import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const PYTHON = path.join(PROJECT_DIR, '.venv-audio', 'Scripts', 'python.exe');
const SCRIPT = path.join(PROJECT_DIR, 'tools', 'loopback_audio.py');

export function createSystemAudioHub() {
  let child = null;
  let ready = false;
  let sequence = 0;
  let chunks = [];
  let startPromise = null;
  let startResolve = null;
  let startReject = null;

  function stop() {
    ready = false;
    startPromise = null;
    startResolve = null;
    startReject = null;
    if (child) {
      try { child.kill(); } catch {}
      child = null;
    }
  }

  function start() {
    if (ready) return Promise.resolve(true);
    if (startPromise) return startPromise;

    startPromise = new Promise((resolve, reject) => {
      startResolve = resolve;
      startReject = reject;
      const timer = setTimeout(() => {
        if (!ready) {
          stop();
          reject(new Error('System audio helper did not become ready'));
        }
      }, 5000);

      child = spawn(PYTHON, ['-u', SCRIPT], {
        cwd: PROJECT_DIR,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });

      const lines = readline.createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.type === 'ready') {
          ready = true;
          clearTimeout(timer);
          startResolve?.(true);
          startResolve = null;
          startReject = null;
        } else if (message.type === 'audio' && message.data) {
          sequence++;
          chunks.push({ seq: sequence, ...message });
          if (chunks.length > 80) chunks = chunks.slice(-80);
        } else if (message.type === 'error') {
          clearTimeout(timer);
          const error = new Error(message.message || 'System audio helper failed');
          startReject?.(error);
          stop();
        }
      });

      child.stderr.on('data', (data) => {
        console.error('[system-audio]', data.toString().trim());
      });
      child.on('exit', (code) => {
        if (!ready && startReject) {
          clearTimeout(timer);
          startReject(new Error(`System audio helper exited with code ${code}`));
        }
        child = null;
        ready = false;
        startPromise = null;
        startResolve = null;
        startReject = null;
      });
    });

    return startPromise;
  }

  async function handle(req, res, url, sendJson) {
    if (url.pathname === '/api/system-audio/start' && req.method === 'POST') {
      try {
        await start();
        return sendJson(res, { ok: true });
      } catch (error) {
        return sendJson(res, { error: error.message }, 503);
      }
    }

    if (url.pathname === '/api/system-audio/stop' && req.method === 'POST') {
      stop();
      return sendJson(res, { ok: true });
    }

    if (url.pathname === '/api/system-audio/pull' && req.method === 'GET') {
      const since = Number(url.searchParams.get('cursor') || sequence);
      return sendJson(res, {
        cursor: sequence,
        ready,
        chunks: chunks.filter((chunk) => chunk.seq > since),
      });
    }

    return sendJson(res, { error: 'Not found' }, 404);
  }

  return { handle, stop };
}

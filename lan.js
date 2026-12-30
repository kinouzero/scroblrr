import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadJson, saveJson } from './storage.js';

const routes = new Set(['/api/collector/players', '/api/collector/artwork', '/api/collector/pairing']);

export async function lanOwner(directory, users, username) {
  const local = users.filter((user) => user.provider === 'local');
  const file = join(directory, 'owner.json');
  const saved = await loadJson(file, null);
  const owner = username ? local.find((user) => user.username === username) :
    saved !== null ? local.find((user) => user.id === saved) : local.length === 1 ? local[0] : undefined;
  if (!owner || !/^[a-f0-9-]{36}$/.test(owner.id)) throw new Error('Select one local SCROBLRR_LAN_OWNER');
  if (saved !== owner.id) await saveJson(file, owner.id);
  return owner.id;
}

// The pairing poll uses the private socket every eight seconds even on an empty LAN.
export function superviseWorker(child, health, signal, logger) {
  health.state = 'starting';
  const startedAt = Date.now();
  let terminate;
  const stop = () => {
    if (terminate) return;
    child.kill('SIGTERM');
    terminate = setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  };
  const timer = setInterval(() => {
    if (terminate || Date.now() - Math.max(startedAt, health.lastAttemptAt ?? health.lastSignalAt ?? 0) < 60000) return;
    health.state = 'stalled';
    logger.log('warn', 'lan.heartbeat_lost');
    stop();
  }, 10000).unref();
  signal.addEventListener('abort', stop, { once: true });
  return () => {
    clearInterval(timer);
    clearTimeout(terminate);
    signal.removeEventListener('abort', stop);
    if (!signal.aborted) {
      health.state = 'restarting';
      health.restarts++;
    }
  };
}

export async function runLan({ dataDir, users, username, handle, signal, logger, health = { restarts: 0 } }) {
  const runtime = await mkdtemp(join(tmpdir(), 'scroblrr-'));
  const socket = join(runtime, 'lan.sock');
  const server = http.createServer({ requestTimeout: 15000 }, (req, res) => {
    if (req.method !== 'POST' || !routes.has(req.url)) return res.writeHead(404).end();
    if (req.url === '/api/collector/pairing') {
      health.lastAttemptAt = Date.now();
      res.once('finish', () => {
        if (res.statusCode === 202) {
          health.lastSignalAt = Date.now();
          health.state = 'ok';
        } else health.state = 'error';
      });
    }
    handle(req, res, owner);
  });
  let owner;
  try {
    const directory = join(dataDir, 'lan');
    while (!signal.aborted) {
      try {
        owner ??= await lanOwner(directory, users(), username);
        if (!server.listening) {
          server.listen(socket);
          await once(server, 'listening');
        }
        if (signal.aborted) break;
        const script = fileURLToPath(new URL('./collector/network.py', import.meta.url));
        const child = spawn('python3', ['-B', '-u', script, '--storage', join(directory, owner, 'appletv.json')], {
          stdio: ['ignore', 'inherit', 'inherit'],
          env: { PATH: process.env.PATH, HOME: runtime, SCROBLRR_LAN_SOCKET: socket,
            STREAMRR_LOG_LEVEL: process.env.STREAMRR_LOG_LEVEL, TZ: process.env.TZ },
        });
        const cleanup = superviseWorker(child, health, signal, logger);
        try {
          const [code] = await once(child, 'exit');
          if (!signal.aborted) logger.log('warn', 'lan.exited', { code });
        } finally {
          cleanup();
        }
      } catch (error) {
        health.state = owner ? 'restarting' : 'owner-required';
        logger.log('warn', owner ? 'lan.start_failed' : 'lan.owner_required', { code: error.code });
      }
      if (!signal.aborted) await delay(15000, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    server.close();
    await rm(runtime, { recursive: true, force: true });
  }
}

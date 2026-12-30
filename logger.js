import { constants } from 'node:fs';
import { appendFile, lstat, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

const levels = ['trace', 'debug', 'info', 'warn', 'error', 'silent'];
const defaults = { maxBytes: 5 * 1024 * 1024, archives: 3 };
const maxPending = 1024;
const appendFlags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;

export function errorFields(error) {
  const status = error?.status ?? error?.statusCode;
  return { errorType: error instanceof Error ? error.constructor.name : 'UnknownError',
    ...(Number.isInteger(status) && status >= 100 && status <= 599 && { httpStatus: status }) };
}

export function openLogger({ level = 'info', file, maxBytes = defaults.maxBytes, archives = defaults.archives,
  clock = Date.now, output = (line) => process.stdout.write(line) } = {}) {
  const threshold = levels.indexOf(level.trim().toLowerCase());
  if (threshold === -1) throw new Error('STREAMRR_LOG_LEVEL must be trace, debug, info, warn, error, or silent');
  const enabled = (name) => {
    const rank = levels.indexOf(name);
    return rank >= threshold && rank < levels.length - 1;
  };
  const lineFor = (name, event, fields) =>
    JSON.stringify({ ...fields, time: new Date(clock()).toISOString(), level: name, event }) + '\n';
  const pending = [];
  let writing;
  let size;
  let dropped = 0;
  let retryAt = 0;

  async function rotate() {
    for (let index = archives; index >= 1; index--) {
      try { await rename(index === 1 ? file : `${file}.${index - 1}`, `${file}.${index}`); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    size = 0;
  }

  async function append(line) {
    if (size === undefined) {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const current = await lstat(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      if (current && !current.isFile()) throw new Error('Journal path is not a regular file');
      size = current?.size ?? 0;
    }
    const bytes = Buffer.byteLength(line);
    if (size && size + bytes > maxBytes) await rotate();
    await appendFile(file, line, { flag: appendFlags, mode: 0o600 });
    size += bytes;
  }

  async function drain() {
    try {
      while (pending.length) await append(pending.shift());
    } catch (error) {
      pending.length = 0;
      size = undefined;
      retryAt = clock() + 30000;
      output(lineFor('error', 'journal.write_failed', errorFields(error)));
    }
    if (dropped) {
      output(lineFor('warn', 'journal.queue_overflow', { dropped }));
      dropped = 0;
    }
  }

  function writePending() {
    writing = drain().finally(() => {
      writing = undefined;
      if (pending.length) writePending();
    });
  }

  function log(name, event, fields) {
    if (!enabled(name)) return;
    const line = lineFor(name, event, fields);
    output(line);
    if (!file || clock() < retryAt) return;
    if (pending.length >= maxPending) {
      dropped++;
      return;
    }
    pending.push(line);
    if (!writing) writePending();
  }

  return { enabled, log, flush: async () => { while (writing) await writing; } };
}

export const silentLogger = openLogger({ level: 'silent' });

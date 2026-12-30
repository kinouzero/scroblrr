import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createGzip, createGunzip, gunzip } from 'node:zlib';
import { errorFields } from './logger.js';

const decompress = promisify(gunzip);
const snapshotName = /^scroblrr-\d{13}-[0-9a-f-]{36}$/;
const rootFiles = new Set(['accounts.json', 'passkeys.json', 'credential-key.json', 'collector-keys.json',
  'collector-local-owners.json', 'collector-local-secret.json', 'playback.json', 'state.json']);
const allowed = (name) => rootFiles.has(name) || name === 'lan/owner.json' ||
  /^lan\/[a-f0-9-]{36}\/appletv\.(?:json|display-offsets\.json|host)$/.test(name) ||
  /^users\/[a-f0-9-]{36}\/state\.json(?:\.sqlite|\.legacy-[a-f0-9]{64}\.json)?$/.test(name);
const keyFor = (key, id, label) => hkdfSync('sha256', key, id, 'scroblrr.backup.v1.' + label, 32);
const sign = (key, manifest) => createHmac('sha256', keyFor(key, manifest.id, 'manifest'))
  .update(JSON.stringify(manifest)).digest('hex');

async function sources(root, relative = '') {
  const result = [];
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const name = relative ? relative + '/' + entry.name : entry.name;
    if (name === 'users' || name === 'lan' || /^(?:lan|users)\/[a-f0-9-]{36}$/.test(name)) {
      if (!entry.isDirectory()) throw new Error('Invalid account directory');
      result.push(...await sources(root, name));
    } else if (allowed(name)) {
      if (!entry.isFile()) throw new Error('Invalid backup source');
      result.push(name);
    }
  }
  return result;
}

function checkDatabase(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('Invalid SQLite snapshot');
  } finally { db.close(); }
}

async function encryptFile(path, name, destination, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(name));
  let temporary;
  try {
    if (name.endsWith('.sqlite')) {
      temporary = await mkdtemp(join(tmpdir(), 'scroblrr-snapshot-'));
      const db = new DatabaseSync(path, { readOnly: true });
      path = join(temporary, 'history.sqlite');
      try { await backup(db, path); } finally { db.close(); }
      checkDatabase(path);
    }
    await pipeline(createReadStream(path), createGzip(), cipher,
      createWriteStream(destination, { flags: 'wx', mode: 0o600, flush: true }));
    return { name, iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

export async function snapshots(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && snapshotName.test(entry.name)).map((entry) => entry.name).sort().reverse();
}

async function validateKey(root, key) {
  const marker = JSON.parse(await readFile(join(root, 'credential-key.json'), 'utf8'));
  if (marker.fingerprint !== createHash('sha256').update(key).digest('hex')) throw new Error('Incorrect backup key');
}

export async function createSnapshot(root, directory, key, keep = 7) {
  if (!Number.isInteger(keep) || keep < 1 || keep > 365) throw new Error('Invalid backup retention');
  await validateKey(root, key);
  const previous = await snapshots(directory);
  const id = 'scroblrr-' + Date.now() + '-' + randomUUID();
  const staging = await mkdtemp(join(directory, '.partial-'));
  const manifest = { version: 1, id, files: [] };
  try {
    const encryptionKey = keyFor(key, id, 'data');
    const names = await sources(root);
    // Capture pending finishes before the corresponding account histories. Replays use stable IDs.
    if (names.includes('playback.json')) names.unshift(...names.splice(names.indexOf('playback.json'), 1));
    for (const name of names) {
      const file = join(staging, String(manifest.files.length));
      manifest.files.push(await encryptFile(join(root, name), name, file, encryptionKey));
    }
    await writeFile(join(staging, 'manifest.json'), JSON.stringify({ manifest, signature: sign(key, manifest) }),
      { flag: 'wx', mode: 0o600, flush: true });
    // Never rotate a good backup out for a new one that cannot actually be restored.
    await verifySnapshot(staging, key);
    await rename(staging, join(directory, id));
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  for (const old of previous.slice(keep - 1)) {
    const path = join(directory, old);
    const { manifest, signature } = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
    if (manifest.id === old && signature === sign(key, manifest)) await rm(path, { recursive: true });
  }
  return id;
}

async function authenticatedManifest(source, key) {
  const { manifest, signature } = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'));
  if (manifest.version !== 1 || !snapshotName.test(manifest.id) || sign(key, manifest) !== signature) {
    throw new Error('Backup authentication failed');
  }
  return manifest;
}

function decipher(encryptionKey, { name, iv, tag }) {
  const cipher = createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(iv, 'hex'), { authTagLength: 16 });
  cipher.setAAD(Buffer.from(name));
  cipher.setAuthTag(Buffer.from(tag, 'hex'));
  return cipher;
}

async function snapshotFile(directory, id, key, name, limit) {
  const source = join(directory, id);
  const manifest = await authenticatedManifest(source, key);
  if (manifest.id !== id) throw new Error('Mismatched snapshot');
  const index = manifest.files.findIndex((entry) => entry.name === name);
  if (index < 0) return;
  const path = join(source, String(index));
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) throw new Error('Invalid snapshot entry');
  const cipher = decipher(keyFor(key, id, 'data'), manifest.files[index]);
  const compressed = Buffer.concat([cipher.update(await readFile(path)), cipher.final()]);
  return decompress(compressed, { maxOutputLength: limit });
}

// Only inspect the playback journal. Never restore account or tracker state during an upgrade.
export async function recentExits(directory, key, since, logger) {
  const exits = [];
  for (const id of (await snapshots(directory)).slice(0, 7)) {
    if (Number(id.split('-')[1]) < since) break;
    try {
      const bytes = await snapshotFile(directory, id, key, 'playback.json', 16 * 1024 * 1024);
      if (!bytes) continue;
      const { missed } = JSON.parse(bytes);
      if (Array.isArray(missed)) exits.push(...missed.slice(0, 256));
    } catch (error) {
      logger.log('warn', 'backup.playback_unavailable', errorFields(error));
    }
  }
  return exits;
}

// Inspect the newest pre-edit row only. Never restore account settings or send from an archive.
export async function priorWatches(directory, key, owner, edits, logger) {
  const originals = new Map();
  const name = `users/${owner}/state.json.sqlite`;
  if (!allowed(name) || !edits.length) return originals;
  try {
    const since = Math.max(Date.now() - 7 * 86400000, Math.min(...edits.map((edit) => Date.parse(edit.watchedAt))));
    for (const id of (await snapshots(directory)).slice(0, 7)) {
      if (Number(id.split('-')[1]) < since || originals.size === edits.length) break;
      const bytes = await snapshotFile(directory, id, key, name, 64 * 1024 * 1024);
      if (!bytes) continue;
      const scratch = await mkdtemp(join(tmpdir(), 'scroblrr-history-'));
      try {
        const path = join(scratch, 'history.sqlite');
        await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          if (db.prepare('SELECT owner FROM metadata').get()?.owner !== owner) throw new Error('Mismatched owner');
          const get = db.prepare('SELECT payload FROM watches WHERE id=?');
          for (const edit of edits) {
            if (originals.has(edit.id)) continue;
            const row = get.get(edit.id);
            if (!row) continue;
            const watch = JSON.parse(row.payload);
            if (watch.id === edit.id && !watch.corrected) originals.set(edit.id, watch);
          }
        } finally { db.close(); }
      } finally { await rm(scratch, { recursive: true, force: true }); }
    }
  } catch (error) {
    logger.log('warn', 'backup.history_unavailable', errorFields(error));
  }
  return originals;
}

export async function restoreSnapshot(source, target, key) {
  if (await lstat(target).catch((error) => { if (error.code !== 'ENOENT') throw error; })) {
    throw new Error('Restore requires a new destination');
  }
  const manifest = await authenticatedManifest(source, key);
  const staging = await mkdtemp(join(dirname(target), '.restore-'));
  try {
    const encryptionKey = keyFor(key, manifest.id, 'data');
    for (const [index, entry] of manifest.files.entries()) {
      const { name } = entry;
      if (!allowed(name)) throw new Error('Invalid backup entry');
      const path = join(staging, name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const cipher = decipher(encryptionKey, entry);
      await pipeline(createReadStream(join(source, String(index))), cipher, createGunzip(),
        createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true }));
      if (name.endsWith('.sqlite')) checkDatabase(path);
      else if (name.endsWith('.host')) {
        if (!isIPv4((await readFile(path, 'utf8')).trim())) throw new Error('Invalid Apple TV address');
      } else JSON.parse(await readFile(path, 'utf8'));
    }
    await validateKey(staging, key);
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function verifySnapshot(source, key) {
  const scratch = await mkdtemp(join(tmpdir(), 'scroblrr-verify-'));
  try {
    // Exercise the same offline restore path as the CLI. Never start a workspace or its delivery workers.
    await restoreSnapshot(source, join(scratch, 'data'), key);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function startBackups(root, key, logger, signal) {
  const directory = process.env.SCROBLRR_BACKUP_DIR ?? join(root, 'backups');
  const keep = Number(process.env.SCROBLRR_BACKUP_KEEP ?? 7);
  const interval = Number(process.env.SCROBLRR_BACKUP_HOURS ?? 24);
  if (!Number.isInteger(interval) || interval < 1 || interval > 168 ||
      !Number.isInteger(keep) || keep < 1 || keep > 365) throw new Error('Invalid backup schedule');
  let health = { status: 'waiting' };
  async function cycle() {
    if (signal.aborted) return;
    let wait = 3600000;
    const retry = health.status === 'failed';
    health = { status: 'checking' };
    try {
      const [last] = await snapshots(directory);
      const due = last ? Number(last.split('-')[1]) + interval * 3600000 : 0;
      if (!retry && due > Date.now()) {
        await verifySnapshot(join(directory, last), key);
        wait = Math.max(0, Math.min(due - Date.now(), interval * 3600000));
      } else {
        await createSnapshot(root, directory, key, keep);
        logger.log('info', 'backup.completed');
        wait = interval * 3600000;
      }
      health = { status: 'verified', checkedAt: new Date().toISOString() };
      logger.log('info', 'backup.restore_verified');
    } catch (error) {
      health = { status: 'failed', checkedAt: new Date().toISOString() };
      logger.log('error', 'backup.failed', errorFields(error));
    }
    if (!signal.aborted) setTimeout(cycle, wait).unref();
  }
  void cycle();
  return () => ({ ...health });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, source, target] = process.argv.slice(2);
  const root = process.env.DATA_DIR ?? './data';
  const directory = process.env.SCROBLRR_BACKUP_DIR ?? join(root, 'backups');
  const path = process.env.STREAMRR_CREDENTIAL_KEY_FILE ??
    join(process.env.STREAMRR_KEY_DIR ?? join(homedir(), '.config/scroblrr'), 'credentials.key');
  const key = Buffer.from((await readFile(path, 'utf8')).trimEnd(), 'hex');
  if (action === 'create') console.log(await createSnapshot(root, directory, key, Number(process.env.SCROBLRR_BACKUP_KEEP ?? 7)));
  else if (action === 'list') console.log((await snapshots(directory)).join('\n'));
  else if (action === 'restore' && source && target) await restoreSnapshot(resolve(source), resolve(target), key);
  else throw new Error('Use create, list, or restore SNAPSHOT NEW_DIRECTORY');
}

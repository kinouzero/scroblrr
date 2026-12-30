import { constants } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function loadJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export async function saveJson(path, value, { flush = true } = {}) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.new`;
  await writeFile(temporary, JSON.stringify(value), {
    flush, mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
  });
  await rename(temporary, path);
}

export async function settingSecret(name) {
  if (process.env[`${name}_FILE`]) return (await readFile(process.env[`${name}_FILE`], 'utf8')).trimEnd();
  return process.env[name];
}

export async function readResponseBytes(response, maxBytes) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Response unavailable (HTTP ${response.status})`);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function readJsonResponse(response, maxBytes) {
  return JSON.parse((await readResponseBytes(response, maxBytes)).toString('utf8'));
}

export class UserError extends Error {
  constructor(status, text) { super(text); this.status = status; }
}

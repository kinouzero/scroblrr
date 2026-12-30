import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadJson, saveJson } from './storage.js';

const fields = ['auth', 'floppy', 'yamtrack', 'catalogToken', 'push'];
const algorithm = 'aes-256-gcm';
const keyError = 'Restore the original Scroblrr credential key before starting the service.';

export async function openCredentialKey(dataDir, {
  file = process.env.STREAMRR_CREDENTIAL_KEY_FILE,
  directory = process.env.STREAMRR_KEY_DIR ?? join(homedir(), '.config', 'scroblrr'),
} = {}) {
  const marker = join(dataDir, 'credential-key.json');
  const expected = await loadJson(marker, undefined);
  const path = file ?? join(directory, 'credentials.key');
  let encoded;
  try {
    encoded = (await readFile(path, 'utf8')).trimEnd();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (file !== undefined || expected !== undefined) throw new Error(keyError);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    encoded = randomBytes(32).toString('hex');
    await writeFile(path, encoded, { mode: 0o600, flag: 'wx', flush: true });
  }
  if (!/^[a-f0-9]{64}$/i.test(encoded)) throw new Error('Expected a 32-byte hexadecimal Scroblrr credential key.');
  const key = Buffer.from(encoded, 'hex');
  const fingerprint = createHash('sha256').update(key).digest('hex');
  if (expected !== undefined && expected?.fingerprint !== fingerprint) throw new Error(keyError);
  if (expected === undefined) await saveJson(marker, { fingerprint });
  return key;
}

export function credentialCodec(key, accountId) {
  if (!Buffer.isBuffer(key) || key.length !== 32 || !accountId) throw new Error('Missing credential key or account ID.');
  const context = Buffer.from(JSON.stringify(['scroblrr', 'credentials', 1, accountId]));

  function seal(state) {
    const journal = { ...state };
    const credentials = {};
    for (const field of fields) {
      // Preserve explicit nulls that disable environment-provisioned connections.
      if (state[field] !== undefined) credentials[field] = state[field];
      delete journal[field];
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv(algorithm, key, iv);
    cipher.setAAD(context);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
    journal.credentialVersion = 1;
    journal.credentials = { iv: iv.toString('base64url'), data: ciphertext.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url') };
    return journal;
  }

  function open(journal) {
    const { credentials, credentialVersion, ...state } = journal;
    const plaintext = fields.some((field) => Object.hasOwn(state, field));
    if (credentialVersion === undefined && credentials === undefined) return { state, migrate: plaintext };
    try {
      if (plaintext || credentialVersion !== 1) throw new Error();
      const decode = (value) => {
        if (typeof value !== 'string' || !value) throw new Error();
        const bytes = Buffer.from(value, 'base64url');
        if (bytes.toString('base64url') !== value) throw new Error();
        return bytes;
      };
      const iv = decode(credentials.iv);
      if (iv.length !== 12) throw new Error();
      const decipher = createDecipheriv(algorithm, key, iv, { authTagLength: 16 });
      decipher.setAAD(context);
      decipher.setAuthTag(decode(credentials.tag));
      const bytes = Buffer.concat([decipher.update(decode(credentials.data)), decipher.final()]);
      const secrets = JSON.parse(bytes.toString('utf8'));
      if (Object.keys(secrets).some((field) => !fields.includes(field))) throw new Error();
      return { state: { ...state, ...secrets }, migrate: false };
    } catch {
      throw new Error('Cannot authenticate saved Scroblrr credentials. Check the key and account journal.');
    }
  }

  return { seal, open };
}

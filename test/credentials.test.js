import { savedHistory } from './helpers/history.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { credentialCodec, openCredentialKey } from '../credentials.js';
import { openWorkspace } from '../workspace.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-vault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, data: join(root, 'data'), directory: join(root, 'keys') };
}

test('the generated key is private, separate and never replaced after a volume is initialized', async (t) => {
  const { data, directory } = await fixture(t);
  const path = join(directory, 'credentials.key');
  const key = await openCredentialKey(data, { directory });
  assert.equal(key.length, 32);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.ok(key.equals(await openCredentialKey(data, { directory })));
  const marker = await readFile(join(data, 'credential-key.json'), 'utf8');
  assert.ok(!marker.includes(key.toString('hex')));
  await unlink(path);
  await assert.rejects(openCredentialKey(data, { directory }), /original Scroblrr credential key/);
  await assert.rejects(stat(path), { code: 'ENOENT' });
  await writeFile(path, randomBytes(32).toString('hex'));
  await assert.rejects(openCredentialKey(data, { directory }), /original Scroblrr credential key/);
  assert.equal(await readFile(join(data, 'credential-key.json'), 'utf8'), marker);
});

test('a configured read-only key must exist and contain exactly one 32-byte hexadecimal value', async (t) => {
  const { root, data } = await fixture(t);
  const file = join(root, 'provisioned.key');
  await assert.rejects(openCredentialKey(data, { file }), /original Scroblrr credential key/);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  for (const invalid of ['', 'z'.repeat(64), '1'.repeat(62), '0'.repeat(66)]) {
    await writeFile(file, invalid);
    await assert.rejects(openCredentialKey(data, { file }), /hexadecimal/);
  }
  const key = randomBytes(32);
  await writeFile(file, key.toString('hex') + '\n');
  assert.ok(key.equals(await openCredentialKey(data, { file })));
});

test('tampering, cross-account copies, plaintext overrides and missing ciphertext fail without changing the file', async (t) => {
  const { root } = await fixture(t);
  const file = join(root, 'state.json');
  const credentialKey = randomBytes(32);
  const codec = credentialCodec(credentialKey, 'owner');
  const sealed = codec.seal({ auth: { access: 'fixture' } });
  const changed = (overrides) => ({ ...sealed, credentials: { ...sealed.credentials, ...overrides } });
  for (const [journal, accountId = 'owner', key = credentialKey] of [
    [sealed, 'another'], [sealed, 'owner', randomBytes(32)], [changed({ iv: 'bad' })],
    [changed({ tag: randomBytes(16).toString('base64url') })], [changed({ data: 'changed' })],
    [{ ...sealed, auth: { access: 'override' } }], [{ ...sealed, credentialVersion: 99 }],
    [{ ...sealed, credentials: undefined }], [{ ...sealed, credentialVersion: undefined }],
  ]) {
    const original = JSON.stringify(journal);
    await writeFile(file, original);
    await assert.rejects(openWorkspace(file, { floppyUrls: [], credentialKey: key, accountId }), /Cannot authenticate/);
    assert.equal(await readFile(file, 'utf8'), original);
  }
});

test('all journal credentials migrate atomically, survive restart and stay encrypted on disconnect', async (t) => {
  const { root } = await fixture(t);
  const file = join(root, 'state.json');
  const url = 'https://tracker.invalid';
  const options = { accountId: 'owner', credentialKey: randomBytes(32), floppyUrls: [url], yamtrackUrls: [url],
    envFloppy: { url, key: 'environment-only' }, catalog: { resolver: (token) => token && (() => undefined) } };
  const secret = () => randomBytes(32).toString('base64url');
  const legacy = { auth: { connectionId: 'binding', access: secret(), refresh: secret() },
    catalogToken: secret(), floppy: { url, key: secret() }, yamtrack: { url, token: secret() },
    events: [{ id: 'preserved', watchedAt: '2025-01-01T00:00:00Z', targets: { simkl: 'sent' } }] };
  const values = [legacy.auth.access, legacy.auth.refresh, legacy.floppy.key, legacy.yamtrack.token, legacy.catalogToken];
  await writeFile(file, JSON.stringify(legacy));
  const read = async () => {
    const raw = await readFile(file, 'utf8');
    assert.ok(values.every((v) => !raw.includes(v)));
    assert.ok(!raw.includes('environment-only'));
    const journal = JSON.parse(raw);
    assert.equal(journal.events, undefined);
    assert.deepEqual(savedHistory(file).events, legacy.events);
    for (const field of ['auth', 'catalogToken', 'floppy', 'yamtrack']) assert.ok(!(field in journal));
    return journal;
  };
  const workspace = await openWorkspace(file, options);
  const initial = await read();
  assert.ok(values.every((v) => !JSON.stringify(workspace.status()).includes(v)));
  const { state } = credentialCodec(options.credentialKey, 'owner').open(initial);
  assert.deepEqual({ ...state, events: savedHistory(file).events }, { ...legacy, historyVersion: 1 });
  const reopened = await openWorkspace(file, options);
  for (const field of ['connected', 'floppy', 'yamtrack', 'catalogPersonal']) assert.equal(reopened.status()[field], true);
  assert.equal((await read()).credentials.iv, initial.credentials.iv);
  await reopened.route('/api/floppy', { disconnect: true });
  assert.notEqual((await read()).credentials.iv, initial.credentials.iv);
  assert.equal((await openWorkspace(file, options)).status().floppy, false);
});

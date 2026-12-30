import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { loadJson, saveJson, settingSecret } from './storage.js';

const hash = (value) => createHash('sha256').update(value).digest();
const tokenPattern = /^[A-Za-z0-9_-]{32,256}$/;
const automaticPattern = /^local_([a-f0-9-]{36})_(\d{1,8})_([A-Za-z0-9_-]{43})$/;
const credentialPeriod = 60 * 60 * 1000;
const secretPath = (dataDir) => join(dataDir, 'collector-local-secret.json');
const period = (now) => Math.floor(now / credentialPeriod);

function automaticSignature(secret, id, issued) {
  return createHmac('sha256', secret).update(`streamrr-local-collector-v1:${id}:${issued}`).digest('base64url');
}

export async function readLocalCollectorKey(dataDir, username, now = Date.now()) {
  const users = (await loadJson(join(dataDir, 'accounts.json'), [])).filter(({ provider }) => provider === 'local');
  const user = username ? users.find((account) => account.username === username) : users.length === 1 ? users[0] : undefined;
  if (!user) throw new Error('Specify an existing local Scroblrr account');
  const secret = await loadJson(secretPath(dataDir), '');
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error('Start Scroblrr before requesting local collector authorization');
  const issued = period(now);
  return `local_${user.id}_${issued}_${automaticSignature(secret, user.id, issued)}`;
}

export async function machineAccounts({ file, byId, localUser }) {
  const config = await settingSecret('STREAMRR_COLLECTOR_TOKENS');
  let parsed;
  try { parsed = JSON.parse(config || '{}'); }
  catch { throw new Error('STREAMRR_COLLECTOR_TOKENS must contain valid JSON'); }
  const rows = Object.entries(parsed ?? {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || rows.length > 32 ||
      rows.some(([name, token]) => !/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(name) || typeof token !== 'string' || !tokenPattern.test(token)) ||
      new Set(rows.map(([, token]) => token)).size !== rows.length) throw new Error('Configure distinct collector tokens for named local accounts');
  const bindings = rows.map(([name, token]) => [name, hash(token)]);
  const path = secretPath(dirname(file));
  let localSecret = await loadJson(path, null);
  if (localSecret === null) {
    localSecret = randomBytes(32).toString('base64url');
    await saveJson(path, localSecret);
  }
  if (typeof localSecret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(localSecret)) throw new Error('Invalid local collector secret');
  const automaticOwnersFile = join(dirname(file), 'collector-local-owners.json');
  const automaticOwners = new Set(await loadJson(automaticOwnersFile, []));
  let keys = await loadJson(file, {});
  let owners = new Map(Object.entries(keys).map(([id, digest]) => [digest, id]));
  let writes = Promise.resolve();
  const managed = (user) => Object.hasOwn(keys, user.id);

  function serialize(action) {
    const operation = writes.then(action);
    writes = operation.catch(() => {});
    return operation;
  }

  function rememberAutomatic(owner) {
    if (automaticOwners.has(owner)) return;
    return serialize(async () => {
      if (automaticOwners.has(owner)) return;
      await saveJson(automaticOwnersFile, [...automaticOwners, owner]);
      automaticOwners.add(owner);
    });
  }

  function setKey(user, revoke) {
    return serialize(async () => {
      if (revoke && !managed(user)) return { managed: false };
      const key = revoke ? undefined : randomBytes(32).toString('base64url');
      const next = { ...keys };
      const previousDigest = next[user.id];
      if (key) next[user.id] = hash(key).toString('hex');
      else delete next[user.id];
      await saveJson(file, next);
      if (previousDigest) owners.delete(previousDigest);
      if (key) owners.set(next[user.id], user.id);
      keys = next;
      return key ? { managed: true, key } : { managed: false };
    });
  }

  const provisioned = (user) => user.provider === 'local' && bindings.some(([name]) => name === user.username);
  const automatic = (user) => automaticOwners.has(user.id);
  return {
    async authenticate(header, { automaticOnly = false } = {}) {
      const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(header ?? '');
      if (!match) return undefined;
      const digest = hash(match[1]);
      const id = owners.get(digest.toString('hex'));
      if (id && !automaticOnly) return byId(id);
      const local = automaticPattern.exec(match[1]);
      if (local) {
        const [, accountId, issued, signature] = local;
        const age = period(Date.now()) - Number(issued);
        const user = byId(accountId);
        if (user?.provider === 'local' && age >= 0 && age <= 1 &&
            timingSafeEqual(Buffer.from(signature), Buffer.from(automaticSignature(localSecret, accountId, issued)))) {
          await rememberAutomatic(accountId);
          return user;
        }
      }
      if (automaticOnly) return undefined;
      const binding = bindings.find(([, expected]) => timingSafeEqual(digest, expected));
      return binding && localUser(binding[0]);
    },
    rememberAutomatic,
    enabled: (user) => managed(user) || provisioned(user) || automatic(user),
    automatic,
    managed,
    provisioned,
    setKey,
  };
}

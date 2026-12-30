import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { loadJson, saveJson, settingSecret, UserError } from './storage.js';

const derive = promisify(scrypt);
const passwordSettings = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const sessionAge = 7 * 24 * 60 * 60;
const anonymous = 'Identifiant ou mot de passe incorrect.';

export function setCookie(res, name, value, age, secure) {
  res.appendHeader('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`);
}

export function readCookie(req, name) {
  const cookie = req.headers.cookie?.split(';').map((entry) => entry.trim()).find((entry) => entry.startsWith(`${name}=`));
  const value = cookie?.slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value ?? '') ? value : undefined;
}

const token = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const sessionCredential = ({ password }) => password ? password.sessionVersion ?? digest(JSON.stringify([password.salt, password.hash])) : null;
const sessionAlive = (session, now) => Number.isSafeInteger(session?.expires) && session.expires > now;
const normalize = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
// The original username remains the stable owner for environment bindings and collectors.
export const loginName = (user) => user.loginName ?? user.username;
const profile = (user) => ({ username: loginName(user), admin: user.admin, provider: user.provider });
const validPassword = (value) => typeof value === 'string' && value.length <= 256 && Buffer.byteLength(value) <= 512;
const emailAddress = (value) => {
  const email = normalize(value);
  return email.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email) ? email : undefined;
};
const tokenLifetime = { verification: 24 * 60 * 60 * 1000, recovery: 30 * 60 * 1000 };
const invalidLink = 'Ce lien est invalide ou a expiré.';
const avatar = ({ email, gravatar }) => gravatar && email ?
  `https://www.gravatar.com/avatar/${digest(email)}?s=80&d=404&r=g` : undefined;

async function hashPassword(password, credential) {
  const salt = credential?.salt ?? randomBytes(16).toString('hex');
  const version = credential ? credential.version ?? 1 : 2;
  if (![1, 2].includes(version)) throw new Error('Unsupported password version');
  const settings = version === 1 ? { ...passwordSettings, p: 1 } : passwordSettings;
  return { version, salt, hash: (await derive(password, salt, 64, settings)).toString('hex') };
}

export async function openAccounts(dataDir, { publicUrl, allowSetup }) {
  const path = join(dataDir, 'accounts.json');
  const sessionPath = join(dataDir, 'sessions.json');
  const secure = publicUrl?.protocol === 'https:';
  const cookieName = secure ? '__Host-streamrr_session' : 'streamrr_session';
  const oidcCookie = secure ? '__Host-streamrr_oidc' : 'streamrr_oidc';
  let users = await loadJson(path, []);
  let queue = Promise.resolve();
  let sessions = new Map(Object.entries(await loadJson(sessionPath, {})));
  const pendingOidc = new Map();
  const limiters = new Map();
  let hashing = 0;
  const dummy = await hashPassword(token());

  function serialize(action) {
    const operation = queue.then(action);
    queue = operation.catch(() => {});
    return operation;
  }

  async function add(user) {
    const next = [...users, { id: randomUUID(), ...user }];
    await saveJson(path, next);
    users = next;
    return next.at(-1);
  }

  async function replaceUser(user) {
    const next = users.map((account) => account.id === user.id ? user : account);
    await saveJson(path, next);
    users = next;
    return user;
  }

  function preferences(user) {
    return { username: loginName(user), email: user.email ?? '', emailVerified: Boolean(user.emailVerified), gravatar: Boolean(user.gravatar),
      avatar: avatar(user), oidcLinked: Boolean(user.oidcIdentity) };
  }

  async function updatePreferences(req, user, { username, email, gravatar, password }) {
    if (typeof gravatar !== 'boolean') throw new UserError(400, 'Préférence Gravatar invalide.');
    const local = user.provider === 'local';
    if (!local && username !== undefined) throw new UserError(403, 'Ton fournisseur OpenID Connect gère ton identifiant.');
    const name = username === undefined ? loginName(user) : normalize(username);
    const renamed = name !== loginName(user);
    const address = local ? emailAddress(email) : user.email;
    if (local && (typeof email !== 'string' || (email.trim() && !address))) throw new UserError(400, 'Adresse e-mail invalide.');
    if (local && (renamed || address !== user.email)) await confirmPassword(req, user, password);
    return serialize(async () => {
      if (current(req) !== user) throw new UserError(401, 'Reconnecte-toi à Scroblrr.');
      const { verification, recovery, ...rest } = user;
      const updated = address === user.email ? { ...user, gravatar } : { ...rest, email: address, emailVerified: false, gravatar };
      if (renamed) {
        validateName(name, user);
        updated.loginName = name === user.username ? undefined : name;
      }
      return preferences(await replaceUser(updated));
    });
  }

  function issueEmailLink(kind, accountId) {
    return serialize(async () => {
      const user = users.find(({ id }) => id === accountId);
      if (!user?.email || user.provider !== 'local' || (kind === 'recovery') !== Boolean(user.emailVerified)) return;
      const now = Date.now();
      const lifetime = tokenLifetime[kind];
      if (user[kind]?.expires > (kind === 'recovery' ? now : now + lifetime - 60000)) return;
      const code = token();
      await replaceUser({ ...user, [kind]: { hash: digest(code), expires: now + lifetime } });
      return { email: user.email, code };
    });
  }

  function discardEmailLink(kind, accountId, code) {
    return serialize(async () => {
      const user = users.find(({ id }) => id === accountId);
      if (user?.[kind]?.hash === digest(code)) await replaceUser({ ...user, [kind]: undefined });
    });
  }

  function redeemEmailLink(kind, code, password) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(typeof code === 'string' ? code : '')) throw new UserError(400, invalidLink);
    const key = digest(code);
    return serialize(async () => {
      const user = users.find((account) => account.provider === 'local' && account[kind]?.hash === key);
      if (!user?.email || user[kind].expires <= Date.now() ||
          (kind === 'recovery') !== Boolean(user.emailVerified)) throw new UserError(400, invalidLink);
      if (kind === 'verification') {
        await replaceUser({ ...user, emailVerified: true, verification: undefined });
        return;
      }
      if (!validPassword(password) || password.length < 12) {
        throw new UserError(400, 'Le mot de passe doit contenir entre 12 et 256 caractères.');
      }
      await replaceUser({ ...user, password: await hash(password), recovery: undefined });
    });
  }

  async function hash(password, credential) {
    if (hashing >= 3) throw new UserError(429, 'Trop de connexions simultanées. Réessaie dans un instant.');
    hashing += 1;
    try { return await hashPassword(password, credential); }
    finally { hashing -= 1; }
  }

  function localUser(username) {
    return users.find((user) => user.provider === 'local' && user.username === normalize(username));
  }

  function byLogin(username) {
    const name = normalize(username);
    return users.find((user) => user.provider === 'local' && loginName(user) === name);
  }

  function validateName(name, self) {
    if (!/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(name)) {
      throw new UserError(400, 'Utilise 3 à 64 caractères (lettres, chiffres, point, tiret ou tiret bas). Commence par une lettre ou un chiffre.');
    }
    if (users.some((user) => user.provider === 'local' && user !== self && (user.username === name || loginName(user) === name))) {
      throw new UserError(409, 'Cet identifiant est déjà utilisé.');
    }
  }

  function firstSetup() {
    return allowSetup && !users.some((user) => user.admin);
  }

  function addLocal(username, password, { setup = false, admin = false } = {}) {
    return serialize(async () => {
      if (setup && !firstSetup()) throw new UserError(403, 'La création du premier compte est indisponible.');
      const name = normalize(username);
      validateName(name);
      if (!validPassword(password) || password.length < 12) throw new UserError(400, 'Le mot de passe doit contenir entre 12 et 256 caractères.');
      return add({ username: name, provider: 'local', admin: setup || admin, ...(setup && { localBootstrap: true }), password: await hash(password) });
    });
  }

  function throttle(req, group, max) {
    const key = `${group}:${req.socket.remoteAddress}`;
    const now = Date.now();
    const entry = limiters.get(key);
    if (!entry || entry.expires < now) {
      if (limiters.size >= 4096) throw new UserError(429, 'Réessaie dans quelques minutes.');
      limiters.set(key, { count: 1, expires: now + 10 * 60 * 1000 });
    } else if (++entry.count > max) throw new UserError(429, 'Trop de tentatives. Réessaie dans quelques minutes.');
  }

  function current(req) {
    const session = sessions.get(sessionKey(req));
    if (!sessionAlive(session, Date.now())) return undefined;
    const user = users.find(({ id }) => id === session.userId);
    if (user && session.credential === sessionCredential(user)) return user;
  }

  function sessionKey(req) {
    const cookie = readCookie(req, cookieName);
    return cookie && digest(cookie);
  }

  function liveSessions() {
    const now = Date.now();
    const credentials = new Map(users.map((user) => [user.id, sessionCredential(user)]));
    return new Map([...sessions].filter(([key, session]) => /^[a-f0-9]{64}$/.test(key) && sessionAlive(session, now) &&
      credentials.has(session.userId) && session.credential === credentials.get(session.userId)));
  }

  async function saveSessions(next) {
    await saveJson(sessionPath, Object.fromEntries(next));
    sessions = next;
  }

  function makeSession(user, previous) {
    const next = liveSessions();
    next.delete(previous);
    const sid = token();
    next.set(digest(sid), { userId: user.id, credential: sessionCredential(user), expires: Date.now() + sessionAge * 1000 });
    return { sid, next };
  }

  function signIn(req, res, user) {
    return serialize(async () => {
      if (!users.includes(user)) throw new UserError(401, anonymous);
      const { sid, next } = makeSession(user, sessionKey(req));
      await saveSessions(next);
      setCookie(res, cookieName, sid, sessionAge, secure);
      return profile(user);
    });
  }

  function logout(req, res) {
    return serialize(async () => {
      const next = liveSessions();
      if (next.delete(sessionKey(req))) await saveSessions(next);
      setCookie(res, cookieName, '', 0, secure);
    });
  }

  async function login(req, res, { username, password }) {
    throttle(req, 'login', 20);
    if (!validPassword(password)) throw new UserError(401, anonymous);
    const user = byLogin(username);
    const credential = user?.password ?? dummy;
    const attempt = await hash(password, credential);
    if (!timingSafeEqual(Buffer.from(attempt.hash, 'hex'), Buffer.from(credential.hash, 'hex')) || !user) {
      throw new UserError(401, anonymous);
    }
    if (byLogin(username) !== user) throw new UserError(401, anonymous);
    if (attempt.version === 1) {
      const updated = await hash(password);
      const upgraded = await serialize(() => {
        if (byLogin(username) !== user) throw new UserError(401, anonymous);
        return replaceUser({ ...user, password: { ...updated, sessionVersion: sessionCredential(user) } });
      });
      return signIn(req, res, upgraded);
    }
    return signIn(req, res, user);
  }

  async function confirmPassword(req, user, password) {
    throttle(req, 'password', 15);
    if (!user?.password || !validPassword(password)) throw new UserError(401, 'Mot de passe actuel incorrect.');
    const attempt = await hash(password, user.password);
    if (!timingSafeEqual(Buffer.from(attempt.hash, 'hex'), Buffer.from(user.password.hash, 'hex')) || current(req) !== user) {
      throw new UserError(401, 'Mot de passe actuel incorrect.');
    }
  }

  async function changePassword(req, res, user, { currentPassword, password }) {
    if (user.provider !== 'local') throw new UserError(403, 'Modifie le mot de passe chez ton fournisseur OIDC.');
    throttle(req, 'password', 15);
    if (!validPassword(currentPassword)) throw new UserError(401, 'Mot de passe actuel incorrect.');
    if (!validPassword(password) || password.length < 12) throw new UserError(400, 'Le mot de passe doit contenir entre 12 et 256 caractères.');
    return serialize(async () => {
      const latest = users.find(({ id }) => user.id === id);
      const attempt = await hash(currentPassword, latest.password);
      if (!timingSafeEqual(Buffer.from(attempt.hash, 'hex'), Buffer.from(latest.password.hash, 'hex'))) {
        throw new UserError(401, 'Mot de passe actuel incorrect.');
      }
      const updated = { ...latest, password: await hash(password), recovery: undefined };
      const next = users.map((account) => account.id === user.id ? updated : account);
      // The new session becomes usable only after the new credential is committed.
      const session = makeSession(updated);
      await saveSessions(session.next);
      await saveJson(path, next);
      users = next;
      setCookie(res, cookieName, session.sid, sessionAge, secure);
      return profile(updated);
    });
  }

  function oidcOwner({ iss, sub }) {
    return users.find((account) => {
      const identity = account.provider === 'oidc' ? account : account.oidcIdentity;
      return identity && identity.issuer === iss && identity.subject === sub;
    });
  }

  function oidcUser(claims) {
    return serialize(() => {
      const email = claims.email_verified === true ? emailAddress(claims.email) : undefined;
      const user = oidcOwner(claims);
      if (user?.provider === 'local') return user;
      if (user) return user.email === email ? user : replaceUser({ ...user, email, emailVerified: Boolean(email) });
      return add({ username: String(claims.preferred_username ?? claims.name ?? claims.sub).slice(0, 100), provider: 'oidc',
        issuer: claims.iss, subject: claims.sub, admin: false, email, emailVerified: Boolean(email) });
    });
  }

  function beginOidc(req, res, transaction, linkUser) {
    if (linkUser && current(req) !== linkUser) throw new UserError(401, 'Reconnecte-toi à Scroblrr.');
    pendingOidc.delete(readCookie(req, oidcCookie));
    const sid = token();
    const link = linkUser && { userId: linkUser.id, session: sessionKey(req) };
    pendingOidc.set(sid, { transaction: { ...transaction, link }, expires: Date.now() + 600000 });
    setCookie(res, oidcCookie, sid, 600, secure);
  }

  function linkOidc(req, link, claims) {
    return serialize(async () => {
      const user = current(req);
      if (!user || user.provider !== 'local' || user.id !== link.userId || sessionKey(req) !== link.session) {
        throw new UserError(401, 'La session locale a changé.');
      }
      if (user.oidcIdentity || oidcOwner(claims)) {
        throw new UserError(409, 'Cette identité OpenID Connect est déjà utilisée.');
      }
      await replaceUser({ ...user, oidcIdentity: { issuer: claims.iss, subject: claims.sub } });
    });
  }

  function claimOidc(req, res) {
    const sid = readCookie(req, oidcCookie);
    const pending = pendingOidc.get(sid);
    pendingOidc.delete(sid);
    setCookie(res, oidcCookie, '', 0, secure);
    if (!pending || pending.expires < Date.now()) throw new UserError(400, 'La tentative de connexion OIDC a expiré.');
    return pending.transaction;
  }

  setInterval(() => {
    for (const store of [limiters, pendingOidc]) {
      for (const [key, entry] of store) if (entry.expires < Date.now()) store.delete(key);
    }
    void serialize(async () => {
      const next = liveSessions();
      if (next.size !== sessions.size) await saveSessions(next);
    }).catch(() => console.error('Streamrr expired sessions could not be removed'));
  }, 60000).unref();

  const initial = process.env.STREAMRR_ADMIN_USERNAME;
  const initialPassword = await settingSecret('STREAMRR_ADMIN_PASSWORD');
  if (initial && initialPassword && !users.some((user) => user.admin)) await addLocal(initial, initialPassword, { admin: true });
  return { addLocal, avatar, beginOidc, changePassword, claimOidc, confirmPassword, current, discardEmailLink, firstSetup, issueEmailLink,
    byLogin, linkOidc, login, logout, oidcUser, preferences, profile, redeemEmailLink, signIn, throttle, updatePreferences, all: () => users, localUser };
}

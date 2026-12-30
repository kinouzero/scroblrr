import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { loginName, readCookie, setCookie } from './accounts.js';
import { loadJson, saveJson, UserError } from './storage.js';

const challengeAge = 300;
const maxCredentials = 10;
const loginError = 'Connexion par passkey refusée.';
const handle = (user) => Buffer.from(user.id);
const managedCredential = ({ id, name, createdAt }) => ({ id, name, createdAt });

export function passkeyRelyingParty(origin) {
  const { hostname, protocol } = origin;
  if (hostname.startsWith('[') || isIP(hostname) || (protocol !== 'https:' && hostname !== 'localhost')) return undefined;
  return { id: hostname, origin: origin.origin, secure: protocol === 'https:' };
}

export async function openPasskeys(file, accounts) {
  let credentials = await loadJson(file, []);
  let queue = Promise.resolve();
  const pending = new Map();
  const cookieName = (rp) => rp.secure ? '__Host-streamrr_passkey' : 'streamrr_passkey';

  function serialize(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  async function save(next) {
    await saveJson(file, next);
    credentials = next;
  }

  function own(rp, user) {
    if (user?.provider !== 'local') throw new UserError(403, 'Les passkeys sont disponibles pour les comptes locaux.');
    return credentials.filter(({ rpId, userId }) => rpId === rp.id && userId === user.id);
  }

  function issue(req, res, rp, kind, challenge, user, name) {
    const cookie = cookieName(rp);
    pending.delete(readCookie(req, cookie));
    const now = Date.now();
    for (const [id, flow] of pending) if (flow.expires <= now) pending.delete(id);
    if (pending.size >= 512) throw new UserError(429, 'Trop de tentatives. Réessaie dans quelques minutes.');
    const id = randomBytes(32).toString('base64url');
    pending.set(id, { kind, challenge, origin: rp.origin, user, name, expires: now + challengeAge * 1000 });
    setCookie(res, cookie, id, challengeAge, rp.secure);
  }

  function claim(req, res, rp, kind, user) {
    const cookie = cookieName(rp);
    const id = readCookie(req, cookie);
    const flow = pending.get(id);
    pending.delete(id);
    setCookie(res, cookie, '', 0, rp.secure);
    if (!flow || flow.kind !== kind || flow.origin !== rp.origin || flow.expires <= Date.now() || flow.user !== user) {
      throw new UserError(400, 'La demande de passkey a expiré. Réessaie.');
    }
    return flow;
  }

  async function registrationOptions(req, res, rp, user, { password, name }) {
    const owned = own(rp, user);
    if (owned.length >= maxCredentials) throw new UserError(400, 'Ce compte possède déjà dix passkeys.');
    if (typeof name !== 'string' || name.trim().length > 64) throw new UserError(400, 'Nom de passkey invalide.');
    await accounts.confirmPassword(req, user, password);
    const options = await generateRegistrationOptions({
      rpName: 'Scroblrr', rpID: rp.id, userID: handle(user), userName: loginName(user),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      attestationType: 'none', excludeCredentials: owned.map(({ id, transports }) => ({ id, transports })),
    });
    issue(req, res, rp, 'register', options.challenge, user, name.trim() || 'Clé d’accès');
    return options;
  }

  async function register(req, res, rp, user, response) {
    const { challenge, name } = claim(req, res, rp, 'register', user);
    let result;
    try {
      result = await verifyRegistrationResponse({
        response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true,
      });
    } catch { throw new UserError(400, 'La passkey n’a pas pu être vérifiée.'); }
    if (!result.verified) throw new UserError(400, 'La passkey n’a pas pu être vérifiée.');
    return serialize(async () => {
      if (accounts.current(req) !== user) throw new UserError(401, 'Connecte-toi à Scroblrr.');
      const { id, publicKey, counter, transports } = result.registrationInfo.credential;
      if (own(rp, user).length >= maxCredentials) throw new UserError(400, 'Ce compte possède déjà dix passkeys.');
      if (credentials.some((credential) => credential.id === id)) throw new UserError(409, 'Cette passkey est déjà enregistrée.');
      const entry = { id, userId: user.id, rpId: rp.id, name, createdAt: new Date().toISOString(),
        publicKey: Buffer.from(publicKey).toString('base64url'), counter, transports };
      await save([...credentials, entry]);
      return ownedCredentials(rp, user);
    });
  }

  async function authenticationOptions(req, res, rp) {
    const options = await generateAuthenticationOptions({ rpID: rp.id, userVerification: 'required' });
    issue(req, res, rp, 'sign-in', options.challenge);
    return options;
  }

  function authenticate(req, res, rp, response) {
    const { challenge } = claim(req, res, rp, 'sign-in');
    return serialize(async () => {
      const entry = credentials.find(({ id, rpId }) => id === response.id && rpId === rp.id);
      const user = entry && accounts.all().find(({ id, provider }) => id === entry.userId && provider === 'local');
      if (!user || response.response?.userHandle !== handle(user).toString('base64url')) throw new UserError(401, loginError);
      let result;
      try {
        result = await verifyAuthenticationResponse({
          response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true,
          credential: { ...entry, publicKey: Buffer.from(entry.publicKey, 'base64url') },
        });
      } catch { throw new UserError(401, loginError); }
      if (!result.verified) throw new UserError(401, loginError);
      const counter = result.authenticationInfo.newCounter;
      if (counter !== entry.counter) await save(credentials.map((credential) => credential === entry ? { ...entry, counter } : credential));
      return accounts.signIn(req, res, user);
    });
  }

  function ownedCredentials(rp, user) {
    return { credentials: own(rp, user).map(managedCredential) };
  }

  function remove(req, rp, user, id) {
    return serialize(async () => {
      if (accounts.current(req) !== user) throw new UserError(401, 'Connecte-toi à Scroblrr.');
      const entry = own(rp, user).find((candidate) => candidate.id === id);
      if (!entry) throw new UserError(404, 'Passkey introuvable.');
      await save(credentials.filter((candidate) => candidate !== entry));
      return ownedCredentials(rp, user);
    });
  }

  return { registrationOptions, register, authenticationOptions, authenticate, ownedCredentials, remove };
}

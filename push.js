import { ECDH } from 'node:crypto';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import { UserError } from './storage.js';

const gateways = new Set(['https://fcm.googleapis.com', 'https://updates.push.services.mozilla.com',
  'https://web.push.apple.com']);

function key(value, length) {
  if (typeof value !== 'string') return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === value;
}

function subscription(input) {
  const { endpoint, keys } = input ?? {};
  try {
    if (typeof endpoint !== 'string' || endpoint.length > 2048) throw new Error();
    const url = new URL(endpoint);
    if (!gateways.has(url.origin) || url.username || url.password || url.search || url.hash ||
        url.href !== endpoint || url.pathname === '/' || !key(keys?.auth, 16) || !key(keys?.p256dh, 65)) throw new Error();
    ECDH.convertKey(Buffer.from(keys.p256dh, 'base64url'), 'prime256v1');
    return { endpoint, keys: { auth: keys.auth, p256dh: keys.p256dh } };
  } catch {
    throw new UserError(400, 'Abonnement invalide ou service push non pris en charge.');
  }
}

export function changePush(current, body) {
  const push = current ?? { ...generateVAPIDKeys(), devices: [] };
  if (body.action === 'status') return push;
  if (push.publicKey !== body.publicKey) throw new UserError(409, 'Le compte a changé. Recharge la page.');
  if (body.action === 'unsubscribe' && typeof body.endpoint === 'string') {
    return { ...push, devices: push.devices.filter((device) => device.endpoint !== body.endpoint) };
  }
  if (body.action !== 'subscribe') throw new UserError(400, 'Action invalide.');
  const device = subscription(body.subscription);
  const devices = push.devices.filter((other) => other.endpoint !== device.endpoint);
  if (devices.length >= 12) throw new UserError(409, 'Limite de 12 appareils atteinte.');
  return { ...push, devices: [...devices, device] };
}

export async function alertDevices(push, subject, send = sendNotification) {
  const { publicKey, privateKey } = push;
  const expired = [];
  let failed = 0;
  for (const device of push.devices) {
    try {
      await send(device, 'alert', { TTL: 3600, timeout: 8000, vapidDetails: { subject, publicKey, privateKey } });
    } catch (error) {
      if ([404, 410].includes(error.statusCode)) expired.push(device);
      else failed++;
    }
  }
  return { expired, failed };
}

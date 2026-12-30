import { randomUUID } from 'node:crypto';
import { silentLogger } from './logger.js';
import { UserError } from './storage.js';

const devicePattern = /^atv-[a-f0-9]{32}$/;
const uuidPattern = /^[a-f0-9-]{36}$/;
const pinPattern = /^[0-9]{4}$/;
const activeStates = new Set(['queued', 'starting', 'waiting', 'finishing']);
const statuses = new Set(['waiting', 'paired', 'failed']);

export function openPairing(clock = Date.now, logger = silentLogger, onChange = () => {}) {
  const available = new Map();
  const attempts = new Map();
  const cooldowns = new Map();

  function report(user, attempt, status = attempt.status) {
    onChange(user.id);
    logger.log(status === 'failed' || status === 'expired' ? 'warn' : 'info', 'pairing.status_changed', {
      accountId: user.id, device: attempt.device, attemptId: attempt.id, status,
    });
  }

  function attemptFor(user) {
    const attempt = attempts.get(user.id);
    if (!attempt) return undefined;
    if (attempt.expires <= clock() && activeStates.has(attempt.status)) {
      attempt.status = 'expired';
      delete attempt.pin;
      report(user, attempt);
    }
    return attempt;
  }

  function discover(user) {
    const collector = available.get(user.id);
    return collector?.expires > clock() ? collector : undefined;
  }

  function view(user) {
    const attempt = attemptFor(user);
    return {
      devices: discover(user)?.devices ?? [],
      attempt: attempt && { device: attempt.device, status: attempt.pin ? 'finishing' : attempt.status },
    };
  }

  function request(user, { device, action, pin }) {
    if (typeof device !== 'string' || !devicePattern.test(device)) throw new UserError(400, 'Appareil invalide.');
    const attempt = attemptFor(user);
    if (action === 'start') {
      const collector = discover(user);
      if (!collector?.devices.includes(device)) throw new UserError(409, 'Cet appareil est indisponible pour l’appairage.');
      if (attempt && activeStates.has(attempt.status)) throw new UserError(409, 'Un appairage est déjà en cours.');
      const now = clock();
      for (const [key, expires] of cooldowns) if (expires <= now) cooldowns.delete(key);
      if (cooldowns.has(device)) throw new UserError(429, 'Patiente avant de relancer l’appairage.');
      cooldowns.set(device, now + 60000);
      const queued = { id: randomUUID(), device, agent: collector.agent, expires: now + 120000, status: 'queued' };
      attempts.set(user.id, queued);
      report(user, queued);
    } else {
      if (!attempt || attempt.device !== device || !activeStates.has(attempt.status)) {
        throw new UserError(409, 'Aucun appairage actif pour cet appareil.');
      }
      if (action === 'cancel' && attempt.status !== 'finishing') {
        attempt.status = 'cancelled';
        delete attempt.pin;
        report(user, attempt);
      } else if (action === 'pin' && attempt.status === 'waiting' && !attempt.pin &&
          typeof pin === 'string' && pinPattern.test(pin)) {
        attempt.pin = pin;
        report(user, attempt, 'pin_submitted');
      } else {
        throw new UserError(400, 'Action ou code d’appairage invalide.');
      }
    }
    return view(user);
  }

  function exchange(user, { agent, devices, result }) {
    if (typeof agent !== 'string' || !uuidPattern.test(agent) || !Array.isArray(devices) || devices.length > 7 ||
        devices.some((device) => typeof device !== 'string' || !devicePattern.test(device)) ||
        (result != null && (!uuidPattern.test(result.id ?? '') || !statuses.has(result.status)))) {
      throw new UserError(400, 'Signal d’appairage invalide.');
    }
    const previous = discover(user)?.devices ?? [];
    available.set(user.id, { agent, devices, expires: clock() + 25000 });
    if (devices.length !== previous.length || devices.some((device) => !previous.includes(device))) onChange(user.id);
    const attempt = attemptFor(user);
    if (!attempt || attempt.agent !== agent || !activeStates.has(attempt.status)) return {};
    if (result?.id === attempt.id) {
      if (result.status === 'waiting' && attempt.status === 'starting') {
        attempt.status = 'waiting';
        report(user, attempt);
      }
      if (result.status === 'failed' || (result.status === 'paired' && attempt.status === 'finishing')) {
        attempt.status = result.status;
        delete attempt.pin;
        report(user, attempt);
        return {};
      }
    }
    if (attempt.status === 'queued') {
      attempt.status = 'starting';
      report(user, attempt);
      return { active: attempt.id, start: attempt.device };
    }
    if (attempt.pin) {
      const { pin } = attempt;
      delete attempt.pin;
      attempt.status = 'finishing';
      attempt.expires = Math.max(attempt.expires, clock() + 20000);
      report(user, attempt);
      return { active: attempt.id, pin };
    }
    return { active: attempt.id };
  }

  return { view, request, exchange };
}

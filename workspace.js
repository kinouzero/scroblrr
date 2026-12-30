import { createHash, randomUUID } from 'node:crypto';
import { credentialCodec } from './credentials.js';
import { destinations, historyPayload, platforms, watchResult } from './media.js';
import { checkSimkl, request, resolveAnimeEpisode, tokens, SimklError, simklWriteInterval } from './simkl.js';
import { checkFloppy, sendFloppy, sendYamtrack, testFloppy, testYamtrack, validYamtrackToken } from './destinations.js';
import { errorFields, silentLogger } from './logger.js';
import { loadJson, saveJson, UserError } from './storage.js';
import { changePush, alertDevices } from './push.js';
import { webhookWorker } from './operations.js';
import { openInsights } from './insights.js';
import { openSeries } from './series.js';
import { activity } from './activity.js';
import { openHistory } from './history.js';
import { buildWatch, matchesTarget, trackingTarget } from './watch.js';

const sections = ['playing', 'history', 'readers', 'sync'];
const defaultDashboard = { order: sections, hidden: [] };
const validSections = (items) => Array.isArray(items) && items.length <= sections.length &&
  new Set(items).size === items.length && items.every((key) => sections.includes(key));
const historyPageSize = 20;
const unfinished = new Set(['pending', 'failed', 'awaiting-id', 'missing-id']);
const lookupLifetime = 30 * 86400000;
const refreshRetryDelay = 5 * 60000;
const receiptRetry = 5 * 60000;
const repairWindow = 30 * 60000;
const animeEpisode = (item) => item.episode && (item.platform === 'Crunchyroll' || item.type === 'anime');
const lookupDeadline = (item) => Date.parse(item.watchedAt) + lookupLifetime;

class SupersededDelivery extends UserError {}

function canRepair(receipt, now) {
  const age = now - Date.parse(receipt.sentAt);
  return receipt.state === 'checking' && age >= 0 && age <= repairWindow;
}

function mappingDue(item, accountReadyAt) {
  return Math.max(item.mappingRetry?.at ?? 0, accountReadyAt);
}

function binding(name, connection) {
  if (!connection) return null;
  if (name === 'simkl') return connection.connectionId;
  return createHash('sha256').update(JSON.stringify([name, connection.url, connection.key ?? connection.token])).digest('hex');
}

function deliveryIssue(error) {
  if (error.status === 401 || error.status === 403 || error.code === 'invalid_grant') return 'authorization';
  if (error.status === 429) return 'rate-limited';
  if (error.status >= 500) return 'unavailable';
  if (error.status >= 400) return 'rejected';
  if (error.code === 'tracker_media_not_found') return 'media-not-found';
  if (error.code === 'invalid_tracker_response' || error instanceof SyntaxError) return 'invalid-response';
  if (error instanceof TypeError || error.name === 'TimeoutError') return 'network';
  return 'delivery-failed';
}

export function message(error) {
  return error instanceof UserError || error instanceof SimklError ? error.message : 'L’opération a échoué. Réessaie dans un instant.';
}

export async function openWorkspace(stateFile, {
  floppyUrls, envFloppy, envYamtrack, yamtrackUrls = envYamtrack ? [envYamtrack.url] : [], simklClientId, catalog,
  logger = silentLogger, accountId, credentialKey, shutdownSignal, observations,
  webhook, privacyChanged, requestIdentification, priorWatches, onChange = () => {}, pushSubject = 'mailto:admin@localhost', sendPush,
}) {
  const codec = credentialCodec(credentialKey, accountId);
  const loaded = codec.open(await loadJson(stateFile, {}));
  let state = loaded.state;
  let catalogResolver = catalog?.resolver(state.catalogToken);
  let pending;
  let revoking = false;
  let catalogRevision = 0;
  let timer;
  let syncError;
  let queue = Promise.resolve();
  const delivering = new Map();
  const testing = new Set();
  const testAfter = new Map();
  const renewals = new WeakMap();
  const receiptAfter = new Map();
  let deliveryTimer;
  let tvdbTimer;
  let lookingUpTvdb = false;

  function serialize(action) {
    const operation = queue.then(action);
    queue = operation.catch(() => {});
    return operation;
  }

  async function save(next) {
    const { simklWriteAt, deliveryAfter, ...settings } = next;
    await saveJson(stateFile, codec.seal(settings));
    state = next;
    onChange();
  }

  function floppyConnection() {
    const connection = state.floppy === undefined ? envFloppy : state.floppy;
    return connection && floppyUrls.includes(connection.url) ? connection : undefined;
  }

  function yamtrackConnection() {
    const connection = state.yamtrack === undefined ? envYamtrack : state.yamtrack;
    return connection && yamtrackUrls.includes(connection.url) ? connection : undefined;
  }

  function trackerConfig(service, { url, apiKey, token }) {
    if (service === 'floppy') {
      if (typeof url !== 'string' || !floppyUrls.includes(url)) throw new UserError(400, 'Sélectionne une instance Floppy autorisée.');
      if (typeof apiKey !== 'string' || !/^[!-~]{1,512}$/.test(apiKey)) throw new UserError(400, 'Saisis une clé API Floppy valide.');
      return { url, key: apiKey };
    }
    if (typeof url !== 'string' || !yamtrackUrls.includes(url)) throw new UserError(400, 'Sélectionne une instance Yamtrack autorisée.');
    if (!validYamtrackToken(token)) throw new UserError(400, 'Saisis le jeton du webhook Jellyfin de ton compte Yamtrack.');
    return { url, token };
  }

  function deliverySchedule() {
    const floppy = floppyConnection();
    const yamtrack = yamtrackConnection();
    const floppyRetry = state.deliveryAfter?.floppy;
    const yamtrackRetry = state.deliveryAfter?.yamtrack;
    return {
      connections: { simkl: state.auth, floppy, yamtrack },
      nextAt: {
        simkl: state.simklWriteAt ?? 0,
        floppy: floppy && floppyRetry?.url === floppy.url ? floppyRetry.at : 0,
        yamtrack: yamtrack && yamtrackRetry?.url === yamtrack.url ? yamtrackRetry.at : 0,
      },
    };
  }

  function bound(event, name, connections) {
    return Boolean(connections[name]) && event.bindings?.[name] === binding(name, connections[name]);
  }

  const revision = (watch) => createHash('sha256').update(JSON.stringify(watch)).digest('base64url');

  function simklLookup(event, connections) {
    if (event.targets.simkl !== 'missing-id' || !animeEpisode(event) || !bound(event, 'simkl', connections)) return;
    const kind = event.ids.tvdb ? 'episode' : 'series';
    const at = event.ids.tvdb ? mappingDue(event, state.simklWriteAt ?? 0) : event.tvdbRetryAt ?? 0;
    const now = Date.now();
    if (Math.max(now, at) >= lookupDeadline(event)) return { kind, expired: true };
    const lookup = { kind };
    if (at > now) lookup.retryAt = new Date(at).toISOString();
    if (event.tvdbLimitedUntil > now) lookup.rateLimited = true;
    return lookup;
  }

  function displayEvent(watch, connections) {
    const { bindings, catalogRequestedAt, ...event } = watch;
    event.revision = revision(watch);
    const targets = { ...event.targets };
    if (event.receipts) event.receipts = Object.fromEntries(Object.entries(event.receipts).map(([name, receipt]) => {
      const { state, sentAt, checkedAt, next } = receipt;
      const connected = bound(watch, name, connections);
      return [name, { state: next && !connected ? 'unconfirmed' : state, sentAt, checkedAt,
        ...(next && connected && { retryAt: new Date(next).toISOString() }) }];
    }));
    for (const [name, status] of Object.entries(targets)) {
      if (unfinished.has(status) && connections[name] && !bound({ bindings }, name, connections)) {
        targets[name] = 'connection-changed';
      }
    }
    const lookup = simklLookup(watch, connections);
    if (lookup) event.simklLookup = lookup;
    delete event.mappingRetry;
    delete event.tvdbLimitedUntil;
    return { ...event, targets };
  }

  function simklAuth(event) {
    if (shutdownSignal?.aborted || revoking || !state.auth || state.auth.connectionId !== event.bindings.simkl) {
      throw new UserError(409, 'La connexion SIMKL a changé.');
    }
    return state.auth;
  }

  async function renew(auth) {
    const { clientId, refresh: refreshToken, connectionId } = auth;
    const data = await request(clientId, '/oauth2/token', { form: { grant_type: 'refresh_token', refresh_token: refreshToken } });
    const renewed = { ...tokens(clientId, data), connectionId };
    await serialize(() => !shutdownSignal?.aborted && state.auth === auth && save({ ...state, auth: renewed }));
  }

  // A test and a delivery may encounter the same expiring, single-use refresh token.
  async function refresh(event, auth, testingConnection = false) {
    if (simklAuth(event) !== auth) return;
    if (!renewals.has(auth)) renewals.set(auth, renew(auth).finally(() => renewals.delete(auth)));
    try {
      await renewals.get(auth);
    } catch (error) {
      if (testingConnection) throw error;
      if (error.code === 'invalid_grant') {
        await serialize(() => !shutdownSignal?.aborted && state.auth === auth && save({ ...state, clientId: auth.clientId, auth: undefined,
          snapshot: undefined, library: undefined, lastSync: undefined }));
      } else if (['network', 'unavailable'].includes(deliveryIssue(error)) || error.status === 408) {
        // The history request has either not started or was explicitly rejected with 401.
        error.retryDelay = refreshRetryDelay;
      }
      throw error;
    }
  }

  async function authorized(event, path, options = {}) {
    const auth = simklAuth(event);
    if (options.anonymous) return request(auth.clientId, path, options);
    const writing = path === '/sync/history';
    const invoke = async () => {
      const token = simklAuth(event).access;
      try {
        return await request(auth.clientId, path, { ...options, token });
      } catch (error) {
        if (writing && (!(error instanceof SimklError) || error.status >= 500 || error.status === 408)) {
          error.uncertain = true;
        }
        throw error;
      }
    };
    if (auth.expiresAt < Date.now() + 60000) await refresh(event, auth);
    if (writing) await markDispatching(event, 'simkl', options.mapped);
    const attempted = simklAuth(event);
    try {
      return await invoke();
    } catch (error) {
      if (!(error instanceof SimklError) || error.status !== 401 || error.code === 'user_token_required' ||
          (writing && event.receipts?.simkl?.repaired)) throw error;
      await refresh(event, attempted);
      return invoke();
    }
  }

  async function checkConnection(service, config) {
    if (service === 'simkl') {
      if (config !== undefined) throw new UserError(400, 'Utilise le compte SIMKL associé.');
      if (!state.auth) throw new UserError(409, 'Connecte ton compte SIMKL avant de le tester.');
      const event = { bindings: { simkl: state.auth.connectionId } };
      const auth = simklAuth(event);
      if (auth.expiresAt < Date.now() + 60000) await refresh(event, auth, true);
      const { access, clientId } = simklAuth(event);
      const data = await request(clientId, '/users/settings', { token: access });
      simklAuth(event);
      return Number.isSafeInteger(data?.account?.id) && data.account.id > 0;
    }
    if (service === 'tmdb') {
      if (!catalog?.testConnection) throw new UserError(409, 'Le catalogue TMDB est indisponible.');
      if (config && typeof config.token !== 'string') throw new UserError(400, 'Saisis un jeton TMDB.');
      const revision = catalogRevision;
      const valid = await catalog.testConnection(config ? config.token : state.catalogToken);
      if (revision !== catalogRevision) throw new UserError(409, 'La configuration du catalogue a changé.');
      return valid;
    }
    const current = service === 'floppy' ? floppyConnection : yamtrackConnection;
    const connection = config ? trackerConfig(service, config) : current();
    if (!connection) throw new UserError(409, 'Renseigne les identifiants avant de tester la connexion.');
    const valid = await (service === 'floppy' ? testFloppy(connection) : testYamtrack(connection));
    if (!config && connection !== current()) throw new UserError(409, 'La connexion a changé. Relance le test.');
    return valid;
  }

  async function testConnection({ service, config, ...extra }) {
    if (!['simkl', 'floppy', 'yamtrack', 'tmdb'].includes(service) || Object.keys(extra).length ||
        (config !== undefined && (!config || typeof config !== 'object' || Array.isArray(config)))) {
      throw new UserError(400, 'Paramètres de test invalides.');
    }
    if (testing.has(service)) throw new UserError(409, 'Un test est déjà en cours.');
    const limited = 'Limite de requêtes atteinte. Réessaie plus tard.';
    const { nextAt } = deliverySchedule();
    if (testAfter.get(service) > Date.now() || nextAt[service] > Date.now()) throw new UserError(429, limited);
    testing.add(service);
    try {
      if (!await checkConnection(service, config)) throw new UserError(502, 'Réponse inattendue. Vérifie la configuration du service.');
      return { ok: true };
    } catch (error) {
      if (error instanceof UserError) throw error;
      if (error.status === 429) {
        testAfter.set(service, Date.now() + (error.retryDelay ?? 60000));
        throw new UserError(429, limited);
      }
      if (error.status === 403 && service === 'floppy') throw new UserError(422, 'Floppy refuse la lecture des préférences. Vérifie les droits de la clé.');
      if ([401, 403].includes(error.status) || error.code === 'invalid_grant') {
        throw new UserError(422, service === 'simkl' ? 'Accès refusé. Reconnecte ton compte SIMKL.' : 'Accès refusé. Vérifie tes identifiants.');
      }
      if (error.status === 404) throw new UserError(502, 'Point d’accès introuvable. Vérifie l’adresse du service.');
      if (error.name === 'TimeoutError') throw new UserError(504, 'Le service met trop de temps à répondre.');
      throw new UserError(502, 'Impossible de vérifier la connexion. Vérifie que le service est accessible.');
    } finally {
      testing.delete(service);
    }
  }

  // Network checks never own the account write queue. Only the current attempt may commit.
  async function changeCatalog(body) {
    const revision = ++catalogRevision;
    const token = body.disconnect === true ? undefined : await catalog.connect(body.token);
    return serialize(async () => {
      if (revision !== catalogRevision) throw new UserError(409, 'La configuration du catalogue a changé.');
      await save({ ...state, catalogToken: token });
      catalogResolver = catalog.resolver(token);
      return status();
    });
  }

  async function connectSimkl(body) {
    const clientId = simklClientId || (typeof body.clientId === 'string' && body.clientId.trim());
    const attempt = { clientId };
    await serialize(() => {
      if (state.auth || pending || revoking) throw new UserError(409, 'Une connexion SIMKL est déjà active.');
      if (!clientId || !/^[\w-]{8,128}$/.test(clientId)) throw new UserError(400, 'Saisis l’identifiant AUTH V2 de ton application SIMKL.');
      pending = attempt;
    });
    try {
      const data = await request(clientId, '/oauth2/device', { form: { scope: 'media:read media:write' } });
      if (pending !== attempt) throw new UserError(409, 'La connexion SIMKL a été annulée.');
      if (!data?.device_code || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(data.user_code) ||
          !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error('Invalid device response');
      const url = new URL('https://simkl.com/pin');
      url.searchParams.set('user_code', data.user_code);
      Object.assign(attempt, { deviceCode: data.device_code, code: data.user_code, url: url.href,
        deadline: Date.now() + data.expires_in * 1000, interval: Math.max(5, Number(data.interval) || 5) });
      syncError = undefined;
      schedulePoll(attempt);
      onChange();
      return status();
    } catch (error) {
      if (pending === attempt) pending = undefined;
      throw error;
    }
  }

  async function disconnectSimkl() {
    const auth = await serialize(() => {
      if (revoking) throw new UserError(409, 'Déconnexion SIMKL en cours.');
      clearTimeout(timer);
      const changed = pending || syncError;
      pending = undefined;
      syncError = undefined;
      if (changed) onChange();
      revoking = Boolean(state.auth);
      return state.auth;
    });
    if (!auth) return status();
    try {
      await request(auth.clientId, '/oauth2/revoke', { form: { token: auth.refresh } });
      return await serialize(async () => {
        if (state.auth?.connectionId === auth.connectionId) {
          await save({ ...state, auth: undefined, snapshot: undefined, library: undefined, lastSync: undefined });
        }
        return status();
      });
    } finally {
      revoking = false;
      kickDelivery();
    }
  }

  function schedulePoll(attempt) {
    const delay = Math.min(attempt.interval * 1000, attempt.deadline - Date.now(), 2147483647);
    timer = setTimeout(() => poll(attempt), delay).unref();
  }

  async function poll(attempt) {
    if (pending !== attempt || shutdownSignal?.aborted) return;
    if (Date.now() >= attempt.deadline) {
      pending = undefined;
      syncError = 'Le code SIMKL a expiré.';
      onChange();
      return;
    }
    const { clientId, deviceCode } = attempt;
    try {
      const data = await request(clientId, '/oauth2/token', { form: {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode,
      } });
      await serialize(async () => {
        if (pending !== attempt || shutdownSignal?.aborted) return;
        await save({ ...state, clientId, auth: { ...tokens(clientId, data), connectionId: randomUUID() } });
        pending = undefined;
        logger.log('info', 'tracker.connected', { accountId, destination: 'simkl' });
        syncError = undefined;
        kickDelivery();
      });
    } catch (error) {
      if (pending !== attempt || shutdownSignal?.aborted) return;
      if (error.code === 'slow_down') attempt.interval += 5;
      if (['slow_down', 'authorization_pending'].includes(error.code)) return schedulePoll(attempt);
      pending = undefined;
      syncError = message(error);
      onChange();
      logger.log('warn', 'tracker.authorization_failed', { accountId, destination: 'simkl', ...errorFields(error) });
    }
  }

  function historyStatus(requested, connections) {
    const display = (event) => displayEvent(event, connections);
    if (!requested) return { events: history.page(100, 0).map(display), history: [] };
    const { source } = requested;
    const onlySent = source === 'simkl';
    const localTotal = history.count();
    if (requested.filters) {
      const result = history.filtered(requested.filters, onlySent, historyPageSize, requested.page);
      const items = result.items.map(display);
      return { localTotal, historyPage: { source, ...result,
        items: source === 'local' ? items : items.map((item) => ({ ...item, origin: 'streamrr' })) } };
    }
    const total = onlySent ? history.count(true) : localTotal;
    const pageCount = Math.max(1, Math.ceil(total / historyPageSize));
    const page = Math.min(requested.page, pageCount);
    const start = (page - 1) * historyPageSize;
    const items = history.page(historyPageSize, start, onlySent).map(display);
    return { localTotal, historyPage: {
      source, page, pageCount, total, items: source === 'local' ? items : items.map((item) => ({ ...item, origin: 'streamrr' })),
    } };
  }

  async function notifyDevices(push) {
    const { expired, failed } = await alertDevices(push, pushSubject, sendPush);
    if (failed) logger.log('warn', 'push.failed', { accountId, count: failed });
    if (expired.length) await serialize(() => {
      const devices = state.push.devices.filter((device) => !expired.includes(device));
      return save({ ...state, push: { ...state.push, devices } });
    });
  }

  async function refreshAlerts(readers, waiting) {
    return serialize(async () => {
      if (isPrivate()) return false;
      const current = new Map(readers.map((reader) => ['reader:' + reader, { reader }]));
      if (state.releaseAlerts) {
        const since = Math.max(Date.now() - 86400000, state.releaseAlertsSince);
        for (const { key, at } of series.refresh(state.alerts)) {
          if (at > since && at <= Date.now()) current.set('release:' + key, { type: 'release', at });
        }
      }
      if (state.identificationAlerts && waiting?.blocked > 0) {
        current.set('identification', { type: 'identification', count: waiting.blocked });
      }
      for (const { targets } of history.failures()) {
        for (const name of destinations) {
          const status = targets[name];
          if (!['failed', 'uncertain'].includes(status)) continue;
          const key = name + ':' + status;
          const count = (current.get(key)?.count ?? 0) + 1;
          current.set(key, { tracker: name, status, count });
        }
      }
      const previous = state.alerts ?? [];
      const active = new Map(previous.filter((alert) => !alert.closedAt).map((alert) => [alert.key, alert]));
      const now = Date.now();
      const opened = [];
      const alerts = Array.from(current, ([key, detail]) => {
        const alert = { key, ...detail, since: active.get(key)?.since ?? now };
        if (!active.has(key)) opened.push(alert);
        return alert;
      });
      const closed = previous.filter((alert) => alert.closedAt || !current.has(alert.key))
        .map((alert) => alert.closedAt ? alert : { ...alert, closedAt: now })
        .sort((a, b) => b.closedAt - a.closedAt).slice(0, 10);
      alerts.push(...closed);
      if (JSON.stringify(alerts) === JSON.stringify(previous)) return false;
      const notify = Boolean(opened.length && state.emailAlerts && now >= (state.nextAlertEmail ?? 0));
      await save({ ...state, alerts, ...(notify && { nextAlertEmail: now + 3600000 }) });
      if (opened.length && state.push?.devices.length) {
        void notifyDevices(state.push).catch(() => logger.log('error', 'push.cleanup_failed', { accountId }));
      }
      for (const alert of opened) logger.log(alert.type === 'release' ? 'info' : 'warn', 'alert.opened',
        { accountId, destination: alert.tracker, device: alert.reader });
      return notify;
    });
  }

  function ignoredRule(target) {
    return state.ignored?.find((rule) => matchesTarget(rule, target));
  }

  function changeIgnored(body, currentPlayers) {
    return serialize(async () => {
      const ignored = state.ignored ?? [];
      if (body.action === 'restore' && typeof body.id === 'string') {
        const remaining = ignored.filter((rule) => rule.id !== body.id);
        if (remaining.length !== ignored.length) await save({ ...state, ignored: remaining });
      } else if (body.action === 'ignore' && typeof body.entity === 'string') {
        // Recheck the account's live card inside the write queue in case the player switched titles.
        const target = currentPlayers().find((player) => player.entity === body.entity)?.tracking;
        if (!target || target.kind !== body.kind || target.title !== body.title || target.tmdb !== body.tmdb) {
          throw new UserError(409, 'La lecture a changé. Vérifie le titre en cours.');
        }
        if (!ignoredRule(target)) {
          await save({ ...state, ignored: [...ignored, { id: randomUUID(), since: Date.now(), ...target }] });
        }
      } else throw new UserError(400, 'Action de suivi invalide.');
      return { ignored: state.ignored ?? [] };
    });
  }

  function isPrivate(at = Date.now(), since = at) {
    return Boolean(history.privateUntil(at, since));
  }

  function status(requestedHistory) {
    const { connections, nextAt } = deliverySchedule();
    const now = Date.now();
    const alerts = state.alerts ?? [];
    const titles = new Map(alerts.some((alert) => alert.type === 'release') && !isPrivate() ?
      history.seriesPage(0, 64).rows.map(({ tmdb, title }) => [tmdb, title]) : []);
    return {
      dashboard: state.dashboard ?? defaultDashboard,
      privateUntil: history.privateUntil(now),
      identificationAlerts: Boolean(state.identificationAlerts),
      releaseAlerts: Boolean(state.releaseAlerts), hideSpoilers: Boolean(state.hideSpoilers),
      ignored: state.ignored ?? [],
      connected: Boolean(state.auth), clientId: state.clientId ?? simklClientId ?? '',
      error: syncError, emailAlerts: Boolean(state.emailAlerts),
      alerts: alerts.map((alert) => {
        if (alert.type !== 'release') return alert;
        const [, id, season, number] = alert.key.split(':');
        return { ...alert, title: titles.get(id), episode: { season: Number(season), number: Number(number) } };
      }),
      pending: pending?.code ? { code: pending.code, url: pending.url } : undefined,
      platforms, floppy: Boolean(connections.floppy), floppyUrl: connections.floppy?.url, floppyUrls,
      simklClientConfigured: Boolean(simklClientId), yamtrack: Boolean(connections.yamtrack), yamtrackUrl: connections.yamtrack?.url, yamtrackUrls,
      deliverySchedule: Object.fromEntries(destinations.map((name) => [name, {
        connected: Boolean(connections[name]),
        ...(connections[name] && nextAt[name] > now && { retryAt: new Date(nextAt[name]).toISOString() }),
      }])),
      catalog: Boolean(catalog?.public), catalogPersonal: Boolean(catalogResolver), catalogShared: Boolean(catalog?.shared),
      ...historyStatus(requestedHistory, connections),
    };
  }

  async function route(path, body) {
    switch (path) {
      case '/api/push': {
        const push = changePush(state.push, body);
        if (push !== state.push) await save({ ...state, push });
        const endpoint = body.action === 'subscribe' ? body.subscription.endpoint : body.endpoint;
        return { publicKey: push.publicKey, subscribed: push.devices.some((device) => device.endpoint === endpoint) };
      }
      case '/api/dashboard': {
        const { order, hidden } = body;
        if (!validSections(order) || order.length !== sections.length || !validSections(hidden) || hidden.length >= order.length) {
          throw new UserError(400, 'Organisation des sections invalide.');
        }
        await save({ ...state, dashboard: { order, hidden } });
        return status();
      }
      case '/api/private': {
        if (![0, 15, 30, 60, 120, 240].includes(body.minutes)) throw new UserError(400, 'Durée du mode privé invalide.');
        const now = Date.now();
        if (!body.minutes && !isPrivate(now)) return status();
        // Keep only time ranges so late collector reports stay private after a restart.
        const until = now + body.minutes * 60000;
        history.setPrivate(now, until);
        await privacyChanged?.(until);
        onChange();
        return status();
      }
      case '/api/notifications': {
        if (typeof body.hideSpoilers === 'boolean') {
          await save({ ...state, hideSpoilers: body.hideSpoilers });
          return status();
        }
        if (typeof body.releaseAlerts === 'boolean') {
          await save({ ...state, releaseAlerts: body.releaseAlerts,
            releaseAlertsSince: body.releaseAlerts ? state.releaseAlertsSince ?? Date.now() : undefined });
          return status();
        }
        if (typeof body.identificationAlerts === 'boolean' && body.enabled === undefined) {
          await save({ ...state, identificationAlerts: body.identificationAlerts });
          return status();
        }
        if (typeof body.enabled !== 'boolean') throw new UserError(400, 'Préférence invalide.');
        await save({ ...state, emailAlerts: body.enabled });
        return status();
      }
      case '/api/floppy':
      case '/api/yamtrack': {
        const service = path === '/api/floppy' ? 'floppy' : 'yamtrack';
        const connection = body.disconnect === true ? null : trackerConfig(service, body);
        await save({ ...state, [service]: connection });
        if (connection) kickDelivery();
        return status();
      }
      case '/api/history': return changeHistory(body);
      case '/api/retry': {
        const { id } = body;
        const event = history.get(id);
        if (!event) throw new UserError(404, 'Visionnage introuvable.');
        const targets = Object.fromEntries(Object.entries(event.targets).map(([target, status]) =>
          [target, status === 'failed' ? 'pending' : status]));
        const deliveryIssues = Object.fromEntries(Object.entries(event.deliveryIssues ?? {}).filter(([target]) =>
          event.targets[target] !== 'failed'));
        await replaceEvent({ ...event, targets, deliveryIssues });
        kickDelivery();
        return status();
      }
      default: throw new UserError(404, 'Page introuvable.');
    }
  }

  async function retryIdentification(event) {
    if (isPrivate()) throw new UserError(409, 'L’identification est suspendue en mode privé.');
    const lookup = simklLookup(event, deliverySchedule().connections);
    if (lookup && !lookup.expired) {
      if (lookup.rateLimited) throw new UserError(429, 'Le catalogue impose encore un délai avant la prochaine recherche.');
      if (lookup.kind === 'series') delete event.tvdbRetryAt;
      else if (event.mappingRetry) event.mappingRetry.at = 0;
      await replaceEvent(event);
      kickDelivery();
      return;
    }
    const needsCatalog = event.catalogPending || (event.corrected && !event.ids.tmdb);
    if (!requestIdentification || !needsCatalog) {
      throw new UserError(409, 'Aucune identification en attente pour ce visionnage.');
    }
    const now = Date.now();
    const requestedAt = event.catalogRequestedAt ?? Date.parse(event.watchedAt);
    if (event.corrected && (!event.catalogPending || now - requestedAt >= lookupLifetime)) {
      event.catalogPending = true;
      event.catalogRequestedAt = now;
      await replaceEvent(event);
    }
    await requestIdentification(event, event.corrected ? revision(event) : undefined);
  }

  function unsentBindings(event) {
    const { connections } = deliverySchedule();
    return Object.fromEntries(destinations.filter((name) =>
      ['awaiting-id', 'missing-id', 'pending'].includes(event.targets[name]) && !event.receipts?.[name] &&
      !event.previousTrackers?.includes(name) && bound(event, name, connections))
      .map((name) => [name, event.bindings[name]]));
  }

  async function correctWatch(event, body) {
    const episode = body.kind === 'episode' ? body.episode ?? null : undefined;
    if (body.tmdb !== undefined && typeof body.tmdb !== 'string') throw new UserError(400, 'Identifiant TMDB invalide.');
    const bindings = unsentBindings(event);
    const watch = buildWatch({ id: event.id, platform: event.platform, watchedAt: event.watchedAt, title: body.title,
      tmdb: body.tmdb, episode }, Object.keys(bindings), true);
    if (watch.title === event.title && watch.type === event.type && watch.ids.tmdb === event.ids?.tmdb &&
        watch.episode?.season === event.episode?.season && watch.episode?.number === event.episode?.number) {
      throw new UserError(400, 'Aucune modification à enregistrer.');
    }
    // Delivery receipts refer to the original identification only.
    const prior = new Set(event.previousTrackers);
    for (const [name, status] of Object.entries(event.targets)) {
      if (['sent', 'unchanged', 'uncertain'].includes(status) || event.receipts?.[name]) prior.add(name);
    }
    // Keep an edit with an explicit ID out of the dispatch queue until the lookup commits.
    if (requestIdentification) for (const name of Object.keys(bindings)) watch.targets[name] = 'awaiting-id';
    const corrected = { ...watch, bindings, observedSeconds: event.observedSeconds, duration: event.duration,
      automated: event.automated, recovered: event.recovered, corrected: true, previousTrackers: [...prior],
      catalogPending: Boolean(requestIdentification), catalogRequestedAt: requestIdentification ? Date.now() : undefined };
    history.put(corrected);
    series.prefetch(corrected);
    await requestIdentification?.(corrected, revision(corrected));
    if (!requestIdentification && corrected.ids.tmdb) kickDelivery();
  }

  async function changeHistory(body) {
    const { id, action } = body;
    const event = history.get(id);
    if (!event) throw new UserError(404, 'Visionnage introuvable.');
    if (body.revision !== revision(event) || [...delivering.values()].includes(id)) {
      throw new UserError(409, 'Ce visionnage a changé ou un envoi est en cours. Rouvre sa fiche.');
    }
    if (action === 'identify') {
      await retryIdentification(event);
      logger.log('info', 'watch.identification_requested', { accountId, watchId: id });
      return { ok: true };
    }
    if (action === 'delete') history.remove(id);
    else if (action === 'correct' && ['movie', 'episode'].includes(body.kind)) await correctWatch(event, body);
    else throw new UserError(400, 'Modification invalide.');
    onChange();
    logger.log('info', action === 'delete' ? 'watch.deleted' : 'watch.corrected', { accountId, watchId: id });
    return { ok: true };
  }

  async function recordPlayback(observation, allowUnidentified, correction) {
    if (isPrivate(Date.parse(observation.watchedAt))) return 'ignored';
    if (history.removed(observation.id)) return false;
    const previous = history.get(observation.id);
    if (correction || previous?.corrected) {
      // Only a lookup for this exact edit may release its original unsent destinations.
      if (!previous?.corrected || revision(previous) !== correction) return false;
      const rule = ignoredRule(trackingTarget(observation));
      const bindings = rule && Date.parse(previous.watchedAt) >= rule.since ? {} : unsentBindings(previous);
      const { ids, targets, type } = buildWatch(observation, Object.keys(bindings), false);
      if (previous.ids.tmdb && previous.ids.tmdb !== ids.tmdb) return false;
      const watch = { ...previous, ids, type, targets, bindings, duration: previous.duration ?? observation.duration,
        catalogPending: false, catalogRequestedAt: undefined };
      history.put(watch);
      series.prefetch(watch);
      kickDelivery();
      onChange();
      logger.log('info', 'watch.identified', { accountId, watchId: watch.id, corrected: true });
      return true;
    }
    const { connections } = deliverySchedule();
    const targets = previous?.catalogPending ? Object.keys(previous.targets) : destinations.filter((name) => connections[name]);
    const event = buildWatch(observation, targets, allowUnidentified);
    if (previous && !(previous.catalogPending && event.ids.tmdb)) return false;
    if (state.ignored?.length) {
      const target = trackingTarget({ ...observation, title: event.title, tmdb: event.ids.tmdb });
      const rule = ignoredRule(target);
      if (rule && (!previous || Date.parse(previous.watchedAt) >= rule.since)) {
        // A localized title may only match by ID after a catalog retry.
        if (previous) history.discardUnidentified(event.id, rule.since);
        logger.log('info', 'watch.ignored', { accountId, watchId: event.id, platform: event.platform });
        return 'ignored';
      }
      // A native episode label alone cannot tell us whether the series is excluded.
      if (!target && (observation.episodeLookup || observation.canalLookup) &&
          state.ignored.some((rule) => rule.kind !== 'movie')) return 'awaiting-title';
    }
    const bindings = previous?.bindings ?? Object.fromEntries(targets.map((name) => [name, binding(name, connections[name])]));
    if (!previous && webhook) bindings.webhook = webhook.binding;
    const watch = { ...event, bindings, automated: true, catalogPending: !event.ids.tmdb };
    const duration = previous?.duration ?? observation.duration;
    if (Number.isFinite(duration) && duration > 0 && duration <= 28800) watch.duration = duration;
    if (previous?.recovered || observation.recovered === true) watch.recovered = true;
    const seconds = previous?.observedSeconds ?? observation.observedSeconds;
    if (Number.isFinite(seconds) && seconds > 0 && seconds <= 28800) watch.observedSeconds = Math.round(seconds);
    const notify = watch.ids.tmdb && webhook && bindings.webhook === webhook.binding;
    history.put(watch, undefined, notify ? webhook.binding : undefined);
    onChange();
    if (watch.episode && watch.ids.tmdb) series.prefetch(watch);
    if (notify) scheduleWebhook();
    logger.log('info', previous ? 'watch.identified' : 'watch.recorded', {
      accountId, watchId: watch.id, platform: watch.platform, season: watch.episode?.season, episode: watch.episode?.number,
      watchedAt: watch.watchedAt, catalogPending: watch.catalogPending, destinations: Object.keys(watch.targets),
    });
    if (event.ids.tmdb) kickDelivery();
    return true;
  }

  async function replaceEvent(event, updates) {
    const next = updates && { ...state, ...updates };
    history.put(event, next);
    onChange();
    if (next) state = next;
  }


  // Resolve only the missing series ID. A separate worker keeps catalog latency out of deliveries.
  function scheduleTvdb() {
    if (shutdownSignal?.aborted || !catalog?.tvdbForSeries || !state.auth || lookingUpTvdb) return;
    clearTimeout(tvdbTimer);
    const now = Date.now();
    const event = history.nextMissingSeries(state.auth.connectionId, now, lookupLifetime);
    if (!event) return;
    if (event.tvdbRetryAt > now) {
      tvdbTimer = setTimeout(scheduleTvdb, Math.min(event.tvdbRetryAt - now, 2147483647)).unref();
      return;
    }
    lookingUpTvdb = true;
    void enrichTvdb(event).catch((error) => {
      logger.log('error', 'catalog.tvdb_persistence_failed', { accountId, ...errorFields(error) });
    }).finally(() => {
      lookingUpTvdb = false;
      tvdbTimer = setTimeout(scheduleTvdb, 5000).unref();
    });
  }

  async function enrichTvdb(event) {
    let tvdb;
    let retryAt;
    try {
      tvdb = await catalog.tvdbForSeries(event.title, event.ids.tmdb, {
        platform: event.platform, episode: event.episode, duration: event.duration,
      });
    } catch (error) {
      if (shutdownSignal?.aborted) return;
      retryAt = error.retryAt;
      logger.log('warn', 'catalog.tvdb_unavailable', { accountId, watchId: event.id, ...errorFields(error) });
    }
    await serialize(async () => {
      const current = history.get(event.id);
      if (current?.targets.simkl !== 'missing-id' || current.ids.tvdb || current.ids.tmdb !== event.ids.tmdb ||
          current.title !== event.title || current.episode?.season !== event.episode?.season ||
          current.episode?.number !== event.episode?.number || current.bindings?.simkl !== event.bindings?.simkl ||
          !bound(current, 'simkl', deliverySchedule().connections)) return;
      if (!/^[1-9]\d{0,11}$/.test(tvdb ?? '')) {
        await replaceEvent({ ...current, tvdbRetryAt: Math.max(retryAt ?? 0, Date.now() + 600000),
          tvdbLimitedUntil: retryAt });
        return;
      }
      await replaceEvent({ ...current, ids: { ...current.ids, tvdb: String(tvdb) }, tvdbRetryAt: undefined, tvdbLimitedUntil: undefined,
        targets: { ...current.targets, simkl: 'pending' } });
      kickDelivery();
    });
  }

  // Network requests run outside the account write queue, one at a time per destination.
  function kickDelivery() {
    if (shutdownSignal?.aborted) return;
    scheduleTvdb();
    clearTimeout(deliveryTimer);
    const { connections, nextAt } = deliverySchedule();
    const now = Date.now();
    let wakeAt = Infinity;
    for (const name of destinations) {
      if (delivering.has(name) || !connections[name] || (name === 'simkl' && revoking)) continue;
      const key = binding(name, connections[name]);
      const receipt = history.receiptDue(name, key);
      // Check one overdue receipt before a backlog of writes. The receipt interval lets writes resume between checks.
      const checkAt = receipt && Math.max(nextAt[name], receiptAfter.get(name) ?? 0, receipt.receipts[name].next);
      const checking = receipt && checkAt <= now;
      if (checkAt > now) wakeAt = Math.min(wakeAt, checkAt);
      const event = checking ? receipt : history.queued(name, key).find((item) => {
        // During a cooldown only establish that work remains, without scanning all deferred anime mappings.
        if (nextAt[name] > now || item.targets[name] === 'pending') return true;
        if (name !== 'simkl' || !item.ids.tvdb || !animeEpisode(item)) return false;
        const due = mappingDue(item, nextAt[name]);
        if (Math.max(now, due) >= lookupDeadline(item)) return false;
        if (due <= now) return true;
        wakeAt = Math.min(wakeAt, due);
        return false;
      });
      if (!event) continue;
      if (nextAt[name] > now) {
        wakeAt = Math.min(wakeAt, nextAt[name]);
        continue;
      }
      delivering.set(name, event.id);
      const work = checking ? verifyReceipt : deliver;
      void work(name, event, connections[name]).then(() => {
        delivering.delete(name);
        kickDelivery();
      }, (error) => {
        delivering.delete(name);
        syncError = 'L’envoi des visionnages a échoué.';
        logger.log('error', 'tracker.delivery_state_failed', { accountId, destination: name, ...errorFields(error) });
      });
    }
    if (Number.isFinite(wakeAt)) {
      deliveryTimer = setTimeout(kickDelivery, Math.min(2147483647, wakeAt - now)).unref();
    }
  }

  // Persist the intent before non-idempotent writes so a restart never replays an unknown result.
  function markDispatching(event, name, mapped) {
    return serialize(async () => {
      if (shutdownSignal?.aborted) throw new UserError(409, 'Arrêt en cours.');
      const current = history.get(event.id);
      if (!current || current.targets[name] !== event.targets[name]) throw new SupersededDelivery(409, 'Envoi remplacé.');
      if ((name === 'simkl' && revoking) || !bound(current, name, deliverySchedule().connections)) {
        throw new UserError(409, 'La connexion a changé.');
      }
      const prior = current.receipts?.[name];
      if (prior?.repaired && !canRepair(prior, Date.now())) throw new UserError(409, 'Nouvel envoi expiré.');
      const receipt = { state: name === 'yamtrack' ? 'unconfirmed' : 'checking', sentAt: new Date().toISOString(),
        ...(mapped && { mapped }), ...(prior?.repaired && { repaired: true }),
        ...(name !== 'yamtrack' && { next: Date.now() + receiptRetry }) };
      await replaceEvent({ ...current, targets: { ...current.targets, [name]: 'dispatching' },
        receipts: { ...current.receipts, [name]: receipt } });
      event.receipts = { ...event.receipts, [name]: receipt };
    });
  }

  async function deliverSimkl(event) {
    let lookingUp = Boolean(animeEpisode(event));
    const send = (path, options) => authorized(event, path, options);
    try {
      const mapped = lookingUp && (event.receipts?.simkl?.mapped ?? await resolveAnimeEpisode(send, event));
      if (lookingUp && !mapped) return { status: 'missing-id' };
      lookingUp = false;
      const body = mapped ? historyPayload({ id: mapped.id, type: 'anime' }, mapped.episode, event.watchedAt) :
        historyPayload({ ids: event.ids, title: event.title, type: event.type,
          animeMovie: event.type === 'anime' && !event.episode }, event.episode, event.watchedAt);
      return { status: watchResult(await send('/sync/history', { body, mapped })) ? 'sent' : 'unchanged' };
    } catch (error) {
      if (error instanceof SupersededDelivery) return {};
      if (error.uncertain || error.code === 'invalid_tracker_response') return { status: 'uncertain', error };
      if (error.retryDelay && error.status !== 429) return { status: 'pending', error };
      const throttled = error instanceof SimklError && error.status === 429;
      const retryLookup = lookingUp &&
        (throttled || error.status === 404 || ['network', 'unavailable'].includes(deliveryIssue(error)));
      const status = retryLookup ? 'missing-id' :
        throttled || revoking || state.auth?.connectionId !== event.bindings.simkl ? 'pending' : 'failed';
      return { status, error };
    }
  }

  async function deliver(name, event, connection) {
    const fields = { accountId, watchId: event.id, destination: name };
    logger.log('debug', 'tracker.delivery_started', fields);
    let status;
    let error;
    if (name === 'simkl') {
      ({ status, error } = await deliverSimkl(event));
      if (!status) return;
    } else {
      try { await markDispatching(event, name); }
      catch (failure) {
        if (failure instanceof UserError) return;
        throw failure;
      }
      try {
        if (name === 'floppy') await sendFloppy(connection.url, connection.key, event);
        else await sendYamtrack(connection.url, connection.token, event);
        status = 'sent';
      } catch (failure) {
        error = failure;
        const rejected = name === 'yamtrack' ? error.rejected : error.status >= 400 && error.status < 500 && error.status !== 408;
        status = error.retryDelay ? 'pending' : rejected ? 'failed' : 'uncertain';
      }
    }
    const keepReceipt = ['sent', 'unchanged', 'uncertain'].includes(status);
    const repairRejected = event.receipts?.[name]?.repaired && !keepReceipt;
    // A repair already consumed the only permitted replay, even on a 429 or an authorization failure.
    if (repairRejected) status = 'uncertain';
    const now = Date.now();
    const retryAt = error?.retryDelay ? now + error.retryDelay : undefined;
    const saved = await serialize(async () => {
      // Drain in-flight writes during graceful shutdown, but never replace a newer
      // receipt after another process has resumed or verified this delivery.
      const current = history.get(event.id);
      if (!current || current.receipts?.[name]?.sentAt !== event.receipts?.[name]?.sentAt) return;
      if (current.targets[name] !== 'dispatching' &&
          (shutdownSignal?.aborted || current.targets[name] !== event.targets[name])) return;
      const targets = { ...current.targets, [name]: status };
      const deliveryIssues = { ...current.deliveryIssues };
      if (error) deliveryIssues[name] = deliveryIssue(error);
      else delete deliveryIssues[name];
      const next = { ...current, targets, deliveryIssues };
      if (current.receipts?.[name]) {
        const receipt = { ...current.receipts[name] };
        if (name === 'yamtrack' && status === 'sent') receipt.state = 'acknowledged';
        if (repairRejected) {
          next.receipts = { ...current.receipts, [name]: { ...receipt, state: 'missing', next: undefined } };
        } else if (keepReceipt) {
          if (name !== 'yamtrack') receipt.next = now + receiptRetry;
          next.receipts = { ...current.receipts, [name]: receipt };
        } else {
          next.receipts = { ...current.receipts };
          delete next.receipts[name];
        }
      }
      const updates = {};
      if (name === 'simkl') {
        const writeAt = retryAt ?? now + simklWriteInterval;
        if (state.auth?.connectionId === event.bindings.simkl) updates.simklWriteAt = writeAt;
        delete next.mappingRetry;
        if (status === 'missing-id' && event.ids.tvdb) {
          const attempts = (event.mappingRetry?.attempts ?? 0) + 1;
          const backoff = Math.min(6 * 3600000, 600000 * 2 ** (attempts - 1));
          const at = Math.max(writeAt, now + backoff);
          next.mappingRetry = { attempts, at };
          logger.log('debug', 'catalog.simkl_episode_pending', { ...fields, attempts,
            retryAt: at < lookupDeadline(event) ? at : undefined });
        }
      } else if (retryAt) {
        updates.deliveryAfter = { ...state.deliveryAfter, [name]: { url: connection.url, at: retryAt } };
      }
      await replaceEvent(next, updates);
      return true;
    });
    if (!saved) return;
    if (error) logger.log('warn', 'tracker.delivery_failed', { ...fields, status, retryAt, ...errorFields(error) });
    else if (['sent', 'unchanged'].includes(status)) logger.log('info', 'tracker.delivery_completed', { ...fields, status });
  }

  async function verifyReceipt(name, event, connection) {
    let result, failure;
    try {
      result = name === 'floppy' ? await checkFloppy(connection.url, connection.key, event) :
        await checkSimkl((path, options) => authorized(event, path, options), event, event.receipts.simkl.mapped);
    } catch (error) { failure = error; }
    const now = Date.now();
    receiptAfter.set(name, now + simklWriteInterval);
    await serialize(async () => {
      const current = history.get(event.id);
      if (!current || shutdownSignal?.aborted || !bound(current, name, deliverySchedule().connections) ||
          (name === 'simkl' && revoking) || current.receipts?.[name]?.next !== event.receipts[name].next) return;
      const targets = { ...current.targets };
      const deliveryIssues = { ...current.deliveryIssues };
      const prior = current.receipts[name];
      const receipt = { ...prior, checkedAt: new Date(now).toISOString(), next: undefined };
      const uncertain = targets[name] === 'uncertain';
      const updates = {};
      if (failure?.retryDelay) {
        const at = now + failure.retryDelay;
        if (name === 'simkl') updates.simklWriteAt = at;
        else updates.deliveryAfter = { ...state.deliveryAfter, [name]: { url: connection.url, at } };
      }
      const transient = failure && (!failure.status || failure.status >= 500 || failure.retryDelay);
      const attempts = (prior.attempts ?? 0) + 1;
      const missing = result === 'missing' && prior.missingAt && now - prior.missingAt >= receiptRetry;
      if (result === 'verified') {
        receipt.state = 'verified';
        if (uncertain) targets[name] = 'sent';
        delete deliveryIssues[name];
      } else if (missing) {
        // Only SIMKL without allow_rewatch is replay-safe. Never undo a confirmed watch's later deletion.
        if (name === 'simkl' && uncertain && !prior.repaired && canRepair(prior, now)) {
          receipt.state = 'checking';
          receipt.repaired = true;
          targets[name] = 'pending';
          delete deliveryIssues[name];
        } else {
          receipt.state = 'missing';
          targets[name] = 'uncertain';
        }
      } else if ((result === 'missing' || transient) && attempts < 3) {
        receipt.attempts = attempts;
        receipt.missingAt = result === 'missing' ? now : undefined;
        receipt.next = now + Math.max(failure?.retryDelay ?? 0, receiptRetry * attempts);
      } else {
        receipt.state = uncertain ? 'unconfirmed' : 'acknowledged';
      }
      await replaceEvent({ ...current, targets, deliveryIssues, receipts: { ...current.receipts, [name]: receipt } }, updates);
      logger.log(receipt.state === 'missing' ? 'warn' : 'info', 'tracker.receipt_checked',
        { accountId, watchId: event.id, destination: name, status: receipt.state, retryAt: receipt.next,
          repair: targets[name] === 'pending', ...(failure && errorFields(failure)) });
    });
  }

  // Upgrade existing journals before any delivery. Never attach a disconnected legacy job to a future login.
  let migrated = loaded.migrate;
  if (state.library !== undefined || state.snapshot !== undefined) {
    const { library, snapshot, lastSync, ...active } = state;
    const archive = { library, snapshot, lastSync };
    const digest = createHash('sha256').update(JSON.stringify(archive)).digest('hex');
    await saveJson(`${stateFile}.legacy-${digest}.json`, archive);
    state = active;
    migrated = true;
  }
  if (state.auth && !state.auth.connectionId) {
    state.auth.connectionId = randomUUID();
    migrated = true;
  }
  const { connections } = deliverySchedule();
  for (const event of state.events ?? []) {
    if (event.bindings || !Object.values(event.targets).some((status) => unfinished.has(status))) continue;
    event.bindings = Object.fromEntries(Object.keys(event.targets).map((name) => [name, binding(name, connections[name])]));
    migrated = true;
  }
  // Save generated connection IDs before importing any watch bound to them.
  if (migrated && !state.historyVersion) await saveJson(stateFile, codec.seal(state));
  const history = await openHistory(stateFile, accountId, state, observations);
  if (priorWatches && !isPrivate()) {
    // Older edits discarded all bindings. Never infer them from today's connections.
    const edits = history.pendingCorrections(Date.now() - 7 * 86400000).filter((item) =>
      item.automated && !item.bindings && !item.ids.tmdb && item.previousTrackers?.length === 0 &&
      !Object.keys(item.targets).length && !item.receipts && !isPrivate(Date.parse(item.watchedAt))).slice(-128);
    if (edits.length) {
      const originals = await priorWatches(edits);
      for (const edit of edits) {
        const original = originals.get(edit.id);
        if (!original?.automated || original.corrected || !original.catalogPending || original.ids?.tmdb ||
            original.watchedAt !== edit.watchedAt || original.platform !== edit.platform ||
            !original.targets || !Object.values(original.targets).every((status) => status === 'awaiting-id')) continue;
        const bindings = unsentBindings(original);
        const targets = Object.fromEntries(Object.keys(bindings).map((key) => [key, 'awaiting-id']));
        history.put({ ...edit, targets, bindings, duration: edit.duration ?? original.duration });
      }
    }
  }
  const scheduleWebhook = webhook && webhookWorker(webhook, history, shutdownSignal, logger, delivering);
  const insights = openInsights(history, catalog, () => state.catalogToken, shutdownSignal, logger);
  const series = openSeries(history, catalog, shutdownSignal, logger, {
    isPrivate, hidden: (event) => Boolean(ignoredRule({ kind: 'series', title: event.title, tmdb: event.ids.tmdb })),
  });
  const { events, ...settings } = state;
  state = { ...settings, historyVersion: 1, ...history.schedule };
  if (migrated || !settings.historyVersion) await save(state);
  for (const event of history.dispatching()) {
    for (const name of destinations) {
      if (event.targets[name] !== 'dispatching') continue;
      event.targets[name] = 'uncertain';
    }
    history.put(event);
  }
  kickDelivery();
  return {
    status, ignoredRule, changeIgnored, isPrivate, annual: insights.annual,
    series: () => series.read(state.hideSpoilers),
    library: history.library,
    hideTimeline: (id, media, batch) => (!batch && history.removed(id)) || Boolean(ignoredRule(trackingTarget(media))),
    activity(sessions) {
      const visible = isPrivate() ? [] : sessions;
      const watches = history.timelineWatches(visible.map((session) => session.id));
      return activity(visible.filter((session) => watches.get(session.id) !== null), watches);
    },
    async details(id) {
      const data = await insights.details(id, (event) => displayEvent(event, deliverySchedule().connections).targets);
      if (!state.hideSpoilers) return data;
      return { ...data, seasons: data.seasons.map((season) => ({ ...season, episodes: season.episodes.map((item) =>
        item.watched ? item : { ...item, title: undefined }) })) };
    },
    statistics: history.statistics, calendar: history.calendar, refreshAlerts,
    async seriesProgress(offset) {
      const { rows, more } = history.seriesPage(offset);
      const items = [];
      for (const { tmdb, title, watchId, watchedEpisodes } of rows) {
        if (shutdownSignal?.aborted) break;
        try {
          const run = await catalog.seriesRun({ title, tmdb });
          if (run.status !== 'ended') {
            items.push({ watchId, title, status: run.status });
            continue;
          }
          const seen = new Set(watchedEpisodes.split(','));
          const count = run.episodes.filter((episode) => seen.has(episode)).length;
          const total = run.episodes.length;
          items.push({ watchId, title, count, total, status: count === total && total ? 'complete' : 'incomplete' });
        } catch (error) {
          logger.log('debug', 'catalog.series_unavailable', { accountId, ...errorFields(error) });
          items.push({ watchId, title, status: 'unavailable' });
        }
      }
      return { items, more };
    },
    poster: (id) => catalog?.poster(history.get(id), state.catalogToken),
    health: () => ({ deliveries: history.health(), providers: catalog?.providers ?? {} }),
    identifiedWatches: history.identifiedWatches,
    pendingCorrections: () => history.pendingCorrections(Date.now() - lookupLifetime)
      .map((watch) => ({ owner: accountId, watch, correction: revision(watch) })),
    async resolveMedia(media) {
      if (media.tmdb) return { tmdb: media.tmdb };
      if (media.unclassified) {
        return media.episodeHint || media.episodeLookup || media.mediaKindUnknown ? catalog?.public?.(media) : undefined;
      }
      const optional = catalogResolver ?? catalog?.shared;
      if (optional) {
        const match = await optional(media).catch(() => undefined);
        if (match) return match;
      }
      return catalog?.public?.(media);
    },
    route(path, body) {
      if (path === '/api/connections/test') return testConnection(body);
      if (path === '/api/catalog') return changeCatalog(body);
      if (path === '/api/connect') return connectSimkl(body);
      if (path === '/api/disconnect') return disconnectSimkl();
      return serialize(() => route(path, body));
    },
    recordPlayback: (observation, allowUnidentified, correction) => serialize(() => recordPlayback(observation, allowUnidentified, correction)),
  };
}

import http from 'node:http';
import { openEvents } from './events.js';
import { diagnostic } from './activity.js';
import { metricsEndpoint, webhookConfig } from './operations.js';
import { runLan } from './lan.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { openCredentialKey } from './credentials.js';
import { openAccounts } from './accounts.js';
import { openOidc } from './oidc.js';
import { message, openWorkspace } from './workspace.js';
import { SimklError } from './simkl.js';
import { settingSecret, UserError } from './storage.js';
import { createCanalPreviewCatalog, createCrunchyrollPreviewCatalog, openCatalog } from './catalog.js';
import { errorFields, openLogger } from './logger.js';
import { validYamtrackToken } from './destinations.js';
import { machineAccounts } from './machine.js';
import { artworkLimit, openPlaybackMonitor, playbackConfig, readerBrands } from './playback.js';
import { mediaServerConfig, startMediaServers } from './media-servers.js';
import { openPasskeys, passkeyRelyingParty } from './passkeys.js';
import { openPairing } from './pairing.js';
import { priorWatches, recentExits, startBackups } from './backup.js';
import { historyFilters, readObservedTimes } from './history.js';
import { openMail } from './mail.js';

const dataDir = process.env.DATA_DIR ?? './data';
const shutdown = new AbortController();
const shutdownSignal = shutdown.signal;
const webhook = await webhookConfig();
const metrics = metricsEndpoint(await settingSecret('SCROBLRR_METRICS_TOKEN'));
const lan = process.env.SCROBLRR_LAN === 'true' ? { state: 'starting', restarts: 0 } : undefined;
const journal = openLogger({ level: process.env.STREAMRR_LOG_LEVEL, file: join(dataDir, 'logs', 'streamrr.jsonl') });
const logger = { ...journal, log(level, event, fields) {
  metrics.observe(event);
  journal.log(level, event, fields);
} };
const bind = process.env.BIND_HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8787);
const localPort = Number(process.env.STREAMRR_LOCAL_PORT ?? port);
if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('Invalid local port');
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const publicUrl = process.env.STREAMRR_PUBLIC_URL ? new URL(process.env.STREAMRR_PUBLIC_URL) :
  process.env.PUBLIC_HOST ? new URL(`https://${process.env.PUBLIC_HOST}`) : undefined;
if (publicUrl && (publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash ||
    (publicUrl.protocol !== 'https:' && !(publicUrl.protocol === 'http:' && loopback.has(publicUrl.hostname))))) {
  throw new Error('STREAMRR_PUBLIC_URL must be an HTTPS origin or an HTTP loopback origin');
}
const allowedHosts = new Set(publicUrl ? [publicUrl.host] : [...loopback].map((host) => `${host}:${localPort}`));
const credentialKey = await openCredentialKey(dataDir);
const accounts = await openAccounts(dataDir, { publicUrl, allowSetup: !publicUrl || loopback.has(publicUrl.hostname) });
const updates = openEvents(accounts.current, shutdownSignal);
const timelineFilters = new Map();
const mail = await openMail(publicUrl);
let sending = 0;
const passkeys = await openPasskeys(join(dataDir, 'passkeys.json'), accounts);
const oidc = await openOidc(publicUrl);
const staticFiles = new Map([['/', ['index.html', 'text/html']], ['/account/email', ['index.html', 'text/html']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript']],
  ['/series.js', ['series.js', 'text/javascript']], ['/activity.js', ['activity.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']], ['/mobile.js', ['mobile.js', 'text/javascript']],
  ['/sw.js', ['sw.js', 'text/javascript']], ['/offline.html', ['offline.html', 'text/html']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ...[180, 192, 512].map((size) => ['/icon-' + size + '.png', ['icon-' + size + '.png', 'image/png']]),
  ['/style.css', ['style.css', 'text/css']], ['/identity.js', ['identity.js', 'text/javascript']],
  ['/theme.js', ['theme.js', 'text/javascript']]]);
const platformLogos = [
  ['Netflix', 'netflix.jpg'], ['CANAL+', 'canal.jpg'], ['Disney+', 'disney.jpg'],
  ['Crunchyroll', 'crunchyroll.jpg'], ['Paramount+', 'paramount.jpg'], ['Apple TV', 'apple-tv.jpg'],
  ['Prime Video', 'prime-video.jpg'], ['Plex', 'plex.jpg'], ['Jellyfin', 'jellyfin.jpg'],
  ['Emby', 'emby.jpg'], ['Kodi', 'kodi.png'],
];
for (const [platform, file] of platformLogos) {
  staticFiles.set(`/logos/${encodeURIComponent(platform)}`, [`logos/${file}`, file.endsWith('.png') ? 'image/png' : 'image/jpeg']);
}
for (const brand of readerBrands) {
  const file = 'logos/devices/' + brand + '.svg';
  staticFiles.set('/' + file, [file, 'image/svg+xml']);
}
const workspaces = new Map();
const privacy = new Map();
const accountById = (id) => accounts.all().find((user) => user.id === id);
const collectors = await machineAccounts({ file: join(dataDir, 'collector-keys.json'), byId: accountById, localUser: accounts.localUser });
const pairing = openPairing(Date.now, logger, updates.change);
// Catalog reads are repeatable. Keep tracker writes alive until the acknowledgment is saved.
const fetchCatalog = (url, options) => fetch(url, { ...options, signal: AbortSignal.any([shutdownSignal, options.signal]) });
const crunchyrollPreview = createCrunchyrollPreviewCatalog({ logger, fetcher: fetchCatalog, file: join(dataDir, 'crunchyroll-preview.json') });
const catalog = await openCatalog({ seriesCacheFile: join(dataDir, 'catalog-series-cache.json'), logger, crunchyrollPreview,
  fetcher: fetchCatalog });
const loggedRoutes = new Set([
  '/api/me', '/api/login', '/api/logout', '/api/setup', '/api/users', '/api/profile', '/api/password',
  '/api/password/forgot', '/api/password/reset', '/api/email/verify', '/api/email/request-verification',
  '/api/oidc/link', '/auth/oidc', '/auth/oidc/callback',
  '/api/passkeys', '/api/passkeys/sign-in/options', '/api/passkeys/sign-in/verify',
  '/api/passkeys/register/options', '/api/passkeys/register/verify', '/api/passkeys/remove',
  '/api/ignored', '/api/health', '/api/poster', '/api/notifications', '/api/statistics', '/api/status', '/api/connect', '/api/disconnect', '/api/catalog', '/api/floppy', '/api/yamtrack',
  '/api/dashboard', '/api/private', '/api/statistics/year', '/api/media', '/api/library', '/api/series',
  '/api/events', '/api/activity', '/api/diagnostic', '/api/connections/test',
  '/api/history', '/api/push', '/api/statistics/series', '/api/retry', '/api/pairing',
  '/api/collector/key', '/api/collector/players', '/api/collector/pairing', '/api/collector/artwork', '/api/collector/watches',
]);
const routineRoutes = new Set(['/api/me', '/api/status', '/api/collector/players', '/api/collector/pairing', '/api/collector/artwork']);

function instanceUrl(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Tracker URLs must be HTTP(S) instance URLs without credentials, queries, or fragments');
  }
  return url.href.replace(/\/+$/, '');
}

const floppyUrl = process.env.FLOPPY_URL && instanceUrl(process.env.FLOPPY_URL);
const floppyKey = await settingSecret('FLOPPY_API_KEY');
const floppyOwner = process.env.FLOPPY_ENV_OWNER?.trim().toLowerCase();
const floppyUrls = [...new Set([floppyUrl, ...(process.env.FLOPPY_ALLOWED_URLS ?? '').split(',').map((value) => value.trim())]
  .filter(Boolean).map(instanceUrl))];

const yamtrackUrl = process.env.YAMTRACK_URL && instanceUrl(process.env.YAMTRACK_URL);
const yamtrackToken = await settingSecret('YAMTRACK_TOKEN');
const yamtrackOwner = process.env.YAMTRACK_ENV_OWNER?.trim().toLowerCase();
const yamtrackUrls = [...new Set([yamtrackUrl, ...(process.env.YAMTRACK_ALLOWED_URLS ?? '').split(',').map((value) => value.trim())]
  .filter(Boolean).map(instanceUrl))];
if ((yamtrackToken || yamtrackOwner) && (!yamtrackUrl || !yamtrackOwner || !validYamtrackToken(yamtrackToken))) {
  throw new Error('Configure YAMTRACK_URL, YAMTRACK_TOKEN and YAMTRACK_ENV_OWNER together');
}
if (yamtrackUrls.some((base) => /\/webhook\/jellyfin(?:\/|$)/i.test(decodeURIComponent(new URL(base).pathname)))) {
  throw new Error('Configure only Yamtrack base URLs, never full webhook URLs');
}

const userState = (user) => join(dataDir, 'users', user.id, 'state.json');

async function exists(path) {
  try { await stat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

let migration;
function migrateLegacy() {
  migration ??= moveLegacy().finally(() => { migration = undefined; });
  return migration;
}

async function moveLegacy() {
  const owner = process.env.STREAMRR_LEGACY_OWNER;
  const user = owner ? accounts.localUser(owner) : accounts.all().find(({ localBootstrap }) => localBootstrap);
  const source = join(dataDir, 'state.json');
  if (!user || !await exists(source)) return;
  const destination = userState(user);
  if (await exists(destination)) throw new Error('Legacy account already has a journal. Resolve the migration before starting Scroblrr.');
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await rename(source, destination);
}

let importedTimes;
const observations = () => importedTimes ??= readObservedTimes(dataDir);
const backupDirectory = process.env.SCROBLRR_BACKUP_DIR ?? join(dataDir, 'backups');

function workspace(user) {
  if (!workspaces.has(user.id)) {
    const envFloppy = user.provider === 'local' && user.username === floppyOwner && floppyUrl && floppyKey ? { url: floppyUrl, key: floppyKey } : undefined;
    const envYamtrack = user.provider === 'local' && user.username === yamtrackOwner && yamtrackUrl ?
      { url: yamtrackUrl, token: yamtrackToken } : undefined;
    workspaces.set(user.id, migrateLegacy().then(() =>
      openWorkspace(userState(user), {
        onChange: () => updates.change(user.id),
        requestIdentification: (watch, correction) => playback.requestIdentification(user, watch, correction),
        priorWatches: (edits) => priorWatches(backupDirectory, credentialKey, user.id, edits, logger),
        privacyChanged: (until) => playback.clearPrivatePlayback(user.id, until),
        webhook: webhook && user.provider === 'local' && user.username === webhook.owner ? webhook : undefined,
        floppyUrls, envFloppy, yamtrackUrls, envYamtrack, simklClientId: process.env.SIMKL_CLIENT_ID,
        pushSubject: publicUrl?.protocol === 'https:' ? publicUrl.origin : undefined,
        catalog, logger, credentialKey, observations, accountId: user.id, shutdownSignal }))
      .then((service) => {
        privacy.set(user.id, service.isPrivate);
        timelineFilters.set(user.id, service.hideTimeline);
        return service;
      })
      .catch((error) => { workspaces.delete(user.id); throw error; }));
  }
  return workspaces.get(user.id);
}

function send(res, code, data, type = 'application/json', cache = 'no-store') {
  res.writeHead(code, { 'Content-Type': type.startsWith('image/') ? type : `${type}; charset=utf-8`, 'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://www.gravatar.com; frame-ancestors 'none'; form-action 'self'; base-uri 'none'" });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
}

function queueEmailLink(kind, user) {
  if (!mail || !user || sending >= 8) return;
  sending += 1;
  setImmediate(async () => {
    let link;
    try {
      link = await accounts.issueEmailLink(kind, user.id);
      if (link) {
        await mail.sendLink(kind, link);
        logger.log('info', 'account.email_sent', { accountId: user.id, kind });
      }
    } catch (error) {
      if (link) await accounts.discardEmailLink(kind, user.id, link.code).catch(() => {});
      logger.log('error', 'account.email_failed', { accountId: user.id, kind, ...errorFields(error) });
    }
    finally { sending -= 1; }
  });
}

function redirect(res, location) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end();
}

async function input(req, maxBytes = 8192) {
  const expected = publicUrl?.origin ?? `http://${req.headers.host}`;
  if (req.headers.origin && req.headers.origin !== expected) throw new UserError(403, 'Origine non autorisée.');
  if (req.headers['content-type'] !== 'application/json') throw new UserError(415, 'Requête JSON attendue.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new UserError(413, 'Requête trop volumineuse.');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks)); } catch { throw new UserError(400, 'Requête JSON invalide.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UserError(400, 'Objet JSON attendu.');
  return body;
}

async function oidcRoute(req, res, url) {
  if (!oidc) throw new UserError(404, 'La connexion OIDC est indisponible.');
  let linking = false;
  try {
    if (url.pathname === '/auth/oidc') {
      accounts.throttle(req, 'oidc', 20);
      const { location, transaction } = await oidc.start();
      accounts.beginOidc(req, res, transaction);
      return redirect(res, location.href);
    }
    const transaction = accounts.claimOidc(req, res);
    linking = Boolean(transaction.link);
    const claims = await oidc.complete(url, transaction);
    if (linking) {
      await accounts.linkOidc(req, transaction.link, claims);
      logger.log('info', 'account.oidc_linked', { accountId: transaction.link.userId });
      return redirect(res, '/?oidc-link=linked');
    }
    const user = await accounts.oidcUser(claims);
    await accounts.signIn(req, res, user);
    logger.log('info', 'account.oidc_signed_in', { accountId: user.id });
    return redirect(res, '/');
  } catch (error) {
    logger.log('warn', 'account.oidc_failed', { linking, ...errorFields(error) });
    if (linking) return redirect(res, error instanceof UserError && error.status === 409 ? '/?oidc-link=conflict' : '/?oidc-link=failed');
    return redirect(res, '/?auth=oidc');
  }
}

async function receive(req, res, context, path, ownerId) {
  const embedded = ownerId && accountById(ownerId);
  if (ownerId) {
    if (embedded?.provider !== 'local') throw new UserError(401, 'Collecteur local non autorisé.');
    await collectors.rememberAutomatic(ownerId);
  }
  if (path === '/api/collector/pairing') {
    const owner = embedded ?? await collectors.authenticate(req.headers.authorization, { automaticOnly: true });
    if (!owner) throw new UserError(401, 'Collecteur local non autorisé.');
    context.accountId = owner.id;
    accounts.throttle(req, `pairing-poll:${owner.id}`, 1000);
    return send(res, 202, pairing.exchange(owner, await input(req)));
  }
  const owner = embedded ?? await collectors.authenticate(req.headers.authorization);
  if (!owner) throw new UserError(401, 'Collecteur non autorisé.');
  context.accountId = owner.id;
  if (path === '/api/collector/artwork') {
    accounts.throttle(req, `artwork:${owner.id}`, 150);
    if (!playback.setArtwork(owner, await input(req, 4 * Math.ceil(artworkLimit / 3) + 1024))) {
      throw new UserError(400, 'Image de lecture invalide ou obsolète.');
    }
    return send(res, 202, { accepted: true });
  }
  const telemetry = path === '/api/collector/players';
  accounts.throttle(req, `${telemetry ? 'telemetry' : 'collector'}:${owner.id}`, telemetry ? 4000 : 100);
  const observation = await input(req);
  if (telemetry) {
    if (!await playback.ingest(owner, observation)) throw new UserError(400, 'Signal de lecteur invalide.');
    return send(res, 202, { accepted: true,
      ...(observation.artworkKey && { artworkNeeded: playback.needsArtwork(owner, observation.device, observation.artworkKey) }) });
  }
  const service = await workspace(owner);
  const saved = (await service.recordPlayback(observation)) === true;
  return send(res, saved ? 201 : 200, { saved });
}

async function serve(req, res, context) {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true });
  // A local OIDC callback uses localhost while installed collectors use the numeric loopback address.
  const localCollector = publicUrl?.protocol === 'http:' && loopback.has(publicUrl.hostname) &&
    req.url?.startsWith('/api/collector/') && [...loopback].some((host) => req.headers.host === host + ':' + localPort);
  if (!localCollector && !allowedHosts.has(req.headers.host)) throw new UserError(403, 'Hôte non autorisé.');
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new UserError(400, 'Requête invalide.');
  const base = publicUrl ?? new URL(`http://${req.headers.host}`);
  const url = new URL(req.url, base);
  if (url.origin !== base.origin || (localCollector && !url.pathname.startsWith('/api/collector/'))) {
    throw new UserError(400, 'Requête invalide.');
  }
  const path = url.pathname;
  const get = req.method === 'GET';
  const post = req.method === 'POST';
  if (get && path === '/metrics' && metrics.enabled) {
    if (!metrics.authorized(req.headers.authorization)) throw new UserError(401, 'Accès aux métriques refusé.');
    return send(res, 200, metrics.render(lan), 'text/plain; version=0.0.4');
  }
  if (get && staticFiles.has(path)) {
    const [file, type] = staticFiles.get(path);
    const cache = file.startsWith('logos/') ? 'private, max-age=86400' : 'no-store';
    return send(res, 200, await readFile(new URL(`./public/${file}`, import.meta.url)), type, cache);
  }
  if (get && ['/auth/oidc', '/auth/oidc/callback'].includes(path)) return oidcRoute(req, res, url);

  const user = accounts.current(req);
  context.accountId = user?.id;
  const rp = passkeyRelyingParty(base);
  if (get && path === '/api/me') {
    if (user) res.setHeader('X-Scroblrr-Account', user.id);
    return send(res, 200, { user: user ? accounts.profile(user) : null,
      avatar: user && accounts.avatar(user), mail: Boolean(mail), setup: accounts.firstSetup(), oidc: Boolean(oidc), passkeys: Boolean(rp) });
  }
  if (post && path === '/api/password/forgot') {
    if (!mail) throw new UserError(503, 'La récupération par e-mail est indisponible.');
    accounts.throttle(req, 'password-forgot', 8);
    const { username } = await input(req);
    send(res, 202, { accepted: true });
    return queueEmailLink('recovery', accounts.byLogin(username));
  }
  if (post && (path === '/api/password/reset' || path === '/api/email/verify')) {
    accounts.throttle(req, 'account-email-link', 20);
    const { token, password } = await input(req);
    await accounts.redeemEmailLink(path === '/api/password/reset' ? 'recovery' : 'verification', token, password);
    return send(res, 200, { ok: true });
  }
  if (post && path.startsWith('/api/passkeys/sign-in/')) {
    if (!rp) throw new UserError(404, 'La connexion par passkey est indisponible sur cette adresse.');
    accounts.throttle(req, 'passkey-sign-in', 40);
    const body = await input(req, 16384);
    if (path === '/api/passkeys/sign-in/options') return send(res, 200, await passkeys.authenticationOptions(req, res, rp));
    if (path === '/api/passkeys/sign-in/verify') return send(res, 200, await passkeys.authenticate(req, res, rp, body));
    throw new UserError(404, 'Page introuvable.');
  }
  if (post && path === '/api/login') return send(res, 200, await accounts.login(req, res, await input(req)));
  if (post && path === '/api/setup') {
    accounts.throttle(req, 'setup', 10);
    const { username, password } = await input(req);
    const created = await accounts.addLocal(username, password, { setup: true });
    await migrateLegacy();
    return send(res, 201, await accounts.signIn(req, res, created));
  }
  if (post && ['/api/collector/pairing', '/api/collector/watches', '/api/collector/players', '/api/collector/artwork'].includes(path)) {
    return receive(req, res, context, path);
  }
  if (!user) throw new UserError(401, 'Connecte-toi à Scroblrr.');
  // An older tab may still show the previous profile after a different sign-in.
  const expected = req.headers['x-scroblrr-account'];
  if (expected !== undefined && expected !== user.id) throw new UserError(401, 'Le compte actif a changé.');
  if (get && path === '/api/events') return updates.subscribe(req, res, user.id);
  if (post && path === '/api/pairing') {
    accounts.throttle(req, `pairing:${user.id}`, 30);
    return send(res, 200, pairing.request(user, await input(req)));
  }
  if (post && path === '/api/oidc/link') {
    if (!oidc) throw new UserError(404, 'La connexion OIDC est indisponible.');
    if (user.provider !== 'local') throw new UserError(403, 'La liaison est réservée aux comptes locaux.');
    if (user.oidcIdentity) throw new UserError(409, 'Ce compte est déjà lié à OpenID Connect.');
    const { password } = await input(req);
    await accounts.confirmPassword(req, user, password);
    const { location, transaction } = await oidc.start({ link: true });
    accounts.beginOidc(req, res, transaction, user);
    return send(res, 200, { url: location.href });
  }
  if (get && path === '/api/profile') return send(res, 200, accounts.preferences(user));
  if (post && path === '/api/profile') return send(res, 200, await accounts.updatePreferences(req, user, await input(req)));
  if (post && path === '/api/email/request-verification') {
    await input(req);
    if (!mail) throw new UserError(503, 'L’envoi d’e-mails est indisponible.');
    if (user.provider !== 'local' || !user.email) throw new UserError(400, 'Enregistre d’abord une adresse e-mail.');
    accounts.throttle(req, `email-verification:${user.id}`, 5);
    send(res, 202, { accepted: true });
    return queueEmailLink('verification', user);
  }
  if (path.startsWith('/api/passkeys/') || path === '/api/passkeys') {
    if (!rp) throw new UserError(404, 'Les passkeys sont indisponibles sur cette adresse.');
    if (get && path === '/api/passkeys') return send(res, 200, passkeys.ownedCredentials(rp, user));
    if (post) {
      accounts.throttle(req, `passkey-management:${user.id}`, 30);
      const body = await input(req, 16384);
      if (path === '/api/passkeys/register/options') return send(res, 200, await passkeys.registrationOptions(req, res, rp, user, body));
      if (path === '/api/passkeys/register/verify') return send(res, 201, await passkeys.register(req, res, rp, user, body));
      if (path === '/api/passkeys/remove') return send(res, 200, await passkeys.remove(req, rp, user, body.id));
    }
    throw new UserError(404, 'Page introuvable.');
  }
  if (get && path === '/api/collector/artwork') {
    const artwork = await playback.getArtwork(user, url.searchParams.get('device'), url.searchParams.get('key'));
    if (!artwork) throw new UserError(404, 'Image indisponible.');
    const unchanged = req.headers['if-none-match'] === artwork.etag;
    res.writeHead(unchanged ? 304 : 200, { 'Content-Type': artwork.type, 'Cache-Control': 'private, no-cache',
      'X-Content-Type-Options': 'nosniff', ETag: artwork.etag });
    return res.end(unchanged ? undefined : artwork.bytes);
  }
  if (post && path === '/api/collector/key') {
    const { revoke } = await input(req);
    if (revoke !== undefined && typeof revoke !== 'boolean') throw new UserError(400, 'Action sur la clé invalide.');
    accounts.throttle(req, `collector-key:${user.id}`, 30);
    return send(res, revoke ? 200 : 201, await collectors.setKey(user, revoke));
  }
  if (post && path === '/api/logout') {
    await input(req);
    await accounts.logout(req, res);
    updates.change(user.id);
    return send(res, 200, { ok: true });
  }
  if (post && path === '/api/password') {
    const body = await input(req);
    return send(res, 200, await accounts.changePassword(req, res, user, body));
  }
  if ((get || post) && path === '/api/users') {
    if (!user.admin) throw new UserError(403, 'Cette action est réservée à l’administration.');
    if (post) {
      const { username, password } = await input(req);
      await accounts.addLocal(username, password);
    }
    return send(res, 200, { users: accounts.all().map(accounts.profile) });
  }
  if (!path.startsWith('/api/') || (!get && !post)) throw new UserError(404, 'Page introuvable.');
  const service = await workspace(user);
  if (get && path === '/api/series') return send(res, 200, service.series());
  if (get && path === '/api/library') {
    accounts.throttle(req, 'library:' + user.id, 180);
    const query = url.searchParams.get('q')?.trim() ?? '';
    const page = Number(url.searchParams.get('page') ?? '1');
    const repeats = url.searchParams.get('repeats') ?? '0';
    if (query.length > 200 || !Number.isInteger(page) || page < 1 || page > 1000000 || !['0', '1'].includes(repeats)) {
      throw new UserError(400, 'Recherche invalide.');
    }
    return send(res, 200, service.library(query, repeats === '1', page));
  }
  if (get && (path === '/api/activity' || path === '/api/diagnostic')) {
    accounts.throttle(req, 'activity:' + user.id, 90);
    const report = service.activity(playback.timeline(user));
    if (path === '/api/activity') return send(res, 200, report);
    res.setHeader('Content-Disposition', 'attachment; filename="scroblrr-diagnostic.json"');
    return send(res, 200, diagnostic(report, playback.waiting(user), service.health(), user.admin ? backupHealth() : undefined));
  }
  if (get && path === '/api/health') {
    return send(res, 200, { ...service.health(), ...playback.health(user), lan: user.admin ? lan : undefined,
      backup: user.admin ? backupHealth() : undefined, smtp: Boolean(mail), oidc: Boolean(oidc) });
  }
  if (get && path === '/api/poster') {
    const image = await service.poster(url.searchParams.get('id'));
    if (!image) return send(res, 204, '', 'text/plain');
    return send(res, 200, image.bytes, image.type, 'private, no-store');
  }
  if (get && path === '/api/media') {
    accounts.throttle(req, 'media:' + user.id, 60);
    return send(res, 200, await service.details(url.searchParams.get('id')));
  }
  if (get && path === '/api/statistics/year') {
    accounts.throttle(req, 'year:' + user.id, 30);
    return send(res, 200, service.annual(url.searchParams.get('year'), url.searchParams.get('zone')));
  }
  if (get && path === '/api/statistics') {
    const month = url.searchParams.get('month');
    const calendar = month === null ? {} : service.calendar(month, url.searchParams.get('zone'));
    return send(res, 200, { ...service.statistics(), ...calendar });
  }
  if (get && path === '/api/statistics/series') {
    accounts.throttle(req, 'statistics-series:' + user.id, 30);
    const offset = url.searchParams.get('offset') ?? '0';
    if (!/^\d{1,7}$/.test(offset)) throw new UserError(400, 'Page invalide.');
    return send(res, 200, await service.seriesProgress(Number(offset)));
  }
  if (get && path === '/api/status') {
    const source = url.searchParams.get('history');
    const pageParam = url.searchParams.get('page');
    const page = Number(pageParam ?? '1');
    if ((source !== null || pageParam !== null) && (!['all', 'local', 'simkl'].includes(source) ||
        (pageParam !== null && !/^[1-9]\d*$/.test(pageParam)) || !Number.isSafeInteger(page))) {
      throw new UserError(400, 'Page d’historique invalide.');
    }
    const status = service.status(source === null ? undefined : { source, page, filters: historyFilters(url.searchParams) });
    const events = status.historyPage?.items ?? status.events;
    const players = playback.view(user).map((player) => ({
      ...player, ignoredId: service.ignoredRule(player.tracking)?.id,
    }));
    return send(res, 200, { ...status, automatic: {
      waiting: playback.waiting(user),
      alertEmailAvailable: Boolean(mail && user.emailVerified && user.email), players, collector: collectors.enabled(user), managedCollector: collectors.managed(user),
      provisionedCollector: collectors.provisioned(user), automaticCollector: collectors.automatic(user), catalog: status.catalog,
      pairing: pairing.view(user),
      ...playback.catalogStatus(user, events),
    } });
  }
  if (!post) throw new UserError(404, 'Page introuvable.');
  const body = await input(req);
  if (path === '/api/connections/test') accounts.throttle(req, path + ':' + user.id, 24);
  if (path === '/api/history' && body.action === 'identify') accounts.throttle(req, 'identify:' + user.id, 12);
  if (path === '/api/private') accounts.throttle(req, path + ':' + user.id, 30);
  if (['/api/history', '/api/push', '/api/dashboard', '/api/notifications'].includes(path)) accounts.throttle(req, path + ':' + user.id, 60);
  if (path === '/api/ignored') {
    accounts.throttle(req, 'ignored:' + user.id, 60);
    return send(res, 200, await service.changeIgnored(body, () => playback.view(user)));
  }
  if (path === '/api/notifications' && body.enabled && (!mail || !user.emailVerified || !user.email)) {
    throw new UserError(409, 'Une adresse vérifiée et un serveur SMTP sont nécessaires.');
  }
  return send(res, 200, await service.route(path, body));
}

async function openWorkspaces() {
  await migrateLegacy();
  const corrections = [];
  for (const user of accounts.all()) {
    const service = await workspace(user);
    for (const item of service.pendingCorrections()) corrections.push(item);
  }
  importedTimes = undefined;
  return corrections;
}

const playback = await openPlaybackMonitor({ config: await playbackConfig(), file: join(dataDir, 'playback.json'),
  pendingCorrections: await openWorkspaces(),
  onChange: updates.change,
  hideTimeline: (owner, id, media, batch) => timelineFilters.get(owner)?.(id, media, batch) ?? true,
  isPrivate: (owner, at, since) => privacy.get(owner)?.(at, since) ?? false,
  archivedExits: (since) => recentExits(backupDirectory, credentialKey, since, logger),
  crunchyrollPreview, shutdownSignal,
  canalPreview: createCanalPreviewCatalog({ logger }),
  getOwner: accounts.localUser, findOwner: accountById, logger,
  findIdentifiedWatches: async (owner, ids) => (await workspace(owner)).identifiedWatches(ids),
  resolve: async (media, owner) => (await workspace(owner)).resolveMedia(media),
  record: async (owner, observation, allowUnidentified, correction) =>
    (await workspace(owner)).recordPlayback(observation, allowUnidentified, correction) });
const mediaServers = await mediaServerConfig();
const backupHealth = startBackups(dataDir, credentialKey, logger, shutdownSignal);
function handleRequest(req, res, ownerId) {
  if (shutdownSignal.aborted) {
    res.setHeader('Connection', 'close');
    return send(res, 503, { error: 'Le service est en cours d’arrêt.' });
  }
  const path = req.url?.split('?', 1)[0];
  const route = loggedRoutes.has(path) ? path : 'other';
  const context = { requestId: randomUUID(), method: req.method, route };
  const started = performance.now();
  const report = (name, status, event = 'http.request') => logger.log(name, event, {
    ...context, status, elapsedMs: Math.round(performance.now() - started),
  });
  res.once('finish', () => {
    const status = res.statusCode;
    if (path === '/health' && status === 200) return;
    const level = status >= 500 ? 'error' : status >= 400 ? (status === 404 ? 'debug' : 'warn') :
      routineRoutes.has(route) ? 'trace' : req.method === 'POST' && route !== 'other' ? 'info' : 'debug';
    report(level, status);
  });
  res.once('close', () => { if (!res.writableFinished) report('debug', undefined, 'http.disconnected'); });
  const result = ownerId ? receive(req, res, context, path, ownerId) : serve(req, res, context);
  result.catch((error) => {
    const status = error instanceof UserError ? error.status : error instanceof SimklError ? 502 : 500;
    if (status >= 500) logger.log('error', 'http.handler_failed', { ...context, status, ...errorFields(error) });
    if (!res.headersSent) send(res, status, { error: message(error) });
  });
}
const server = http.createServer({ requestTimeout: 15000 }, (req, res) => handleRequest(req, res));

async function checkAlerts() {
  for (const user of accounts.all()) {
    if (shutdownSignal.aborted) return;
    try {
      const service = await workspace(user);
      // A private dashboard hides current playback. Keep its existing incidents open until tracking resumes.
      if (service.isPrivate()) continue;
      const notify = await service.refreshAlerts(playback.interruptedReaders(user), playback.waiting(user));
      const owner = accountById(user.id);
      if (notify && mail && owner?.emailVerified && owner.email) await mail.sendAlert(owner.email);
    } catch (error) {
      logger.log('error', 'alert.check_failed', { accountId: user.id, ...errorFields(error) });
    }
  }
  if (!shutdownSignal.aborted) setTimeout(checkAlerts, 15000).unref();
}

server.listen(port, bind, () => {
  logger.log('info', 'service.started', { port, accounts: workspaces.size, mediaServers: mediaServers.length,
    oidc: Boolean(oidc), smtp: Boolean(mail) });
  playback.start();
  if (lan) {
    void runLan({ dataDir, users: accounts.all, username: process.env.SCROBLRR_LAN_OWNER,
      health: lan, handle: handleRequest, signal: shutdownSignal, logger }).catch((error) => {
      logger.log('error', 'lan.failed', errorFields(error));
    });
  }
  setTimeout(checkAlerts, 15000).unref();
  startMediaServers(mediaServers, accounts.localUser, playback, logger, shutdownSignal);
});

function stop(signal) {
  if (shutdownSignal.aborted) return;
  logger.log('info', 'service.stopping', { signal });
  shutdown.abort();
  server.close();
  void playback.flush().catch((error) => {
    process.exitCode = 1;
    logger.log('error', 'service.flush_failed', errorFields(error));
  });
  // Active sockets and file writes keep Node alive. Leave time before Docker's forced stop.
  setTimeout(() => {
    logger.log('error', 'service.shutdown_timeout');
    setTimeout(() => process.exit(1), 250);
    void logger.flush().then(() => process.exit(1));
  }, 8000).unref();
  process.once('beforeExit', async (code) => {
    logger.log('info', 'service.stopped', { code });
    await logger.flush();
  });
}

process.on('SIGTERM', stop);
process.on('SIGINT', stop);

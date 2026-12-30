import { createHash } from 'node:crypto';
import { errorFields, silentLogger } from './logger.js';
import { artworkLimit } from './playback.js';
import { readJsonResponse, readResponseBytes, settingSecret } from './storage.js';

const platforms = new Map([['plex', 'Plex'], ['jellyfin', 'Jellyfin'], ['emby', 'Emby'], ['kodi', 'Kodi']]);
const localOwnerPattern = /^[a-z0-9][a-z0-9_.-]{2,63}$/;
const tokenVariablePattern = /^STREAMRR_SOURCE_[A-Z0-9_]{1,64}_TOKEN$/;
const passwordVariablePattern = /^STREAMRR_SOURCE_[A-Z0-9_]{1,64}_PASSWORD$/;
const tokenPattern = /^[A-Za-z0-9._~+\/=-]{1,2048}$/;
const playbackStates = new Set(['playing', 'paused', 'buffering']);
const pollDelay = 10000;
const maxPlayersPerSource = 4;
const artworkRetryDelay = 60000;
const artworkTypes = new Set(['image/jpeg', 'image/png']);
const kodiPlayerTypes = new Set(['video', 'audio', 'picture']);
const kodiVideoFields = ['title', 'showtitle', 'season', 'episode'];
const kodiArtworkPattern = /^image:\/\/(?:[a-z]+@)?(?:[a-z0-9._~!'()*+-]|%[a-f0-9]{2})+\/$/i;
const text = (value) => typeof value === 'string' ? value.trim().slice(0, 200) : undefined;
const identifier = (value) => Number.isSafeInteger(value) && value >= 0 ? String(value) :
  typeof value === 'string' && value.length && value.length <= 200 && value === value.trim() ? value : undefined;
const digest = (fields, length = 32) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, length);
const seconds = (value, units) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value / units : undefined;

function profileId(value) {
  const id = identifier(value);
  if (id && /^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.test(id)) return id.replaceAll('-', '').toLowerCase();
  return id;
}

function mediaServerUrl(value) {
  const parsed = typeof value === 'string' && URL.parse(value);
  if (!parsed || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Media server URLs must be HTTP(S) base URLs without credentials, queries, or fragments');
  }
  return parsed.href.replace(/\/+$/, '');
}

async function sourceAuthentication(setting, readSecret) {
  if (setting.type === 'kodi') {
    const { login, passwordEnv } = setting;
    if (typeof login !== 'string' || !login || login.length > 200 || /[:\x00-\x1f\x7f]/.test(login) ||
        typeof passwordEnv !== 'string' || !passwordVariablePattern.test(passwordEnv)) {
      throw new Error('Kodi sources require login and passwordEnv');
    }
    const password = await readSecret(passwordEnv);
    if (typeof password !== 'string' || !password || password.length > 2048 || /[\x00-\x1f\x7f]/.test(password)) {
      throw new Error('The Kodi password is missing or invalid');
    }
    return { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}` };
  }
  const { tokenEnv } = setting;
  if (typeof tokenEnv !== 'string' || !tokenVariablePattern.test(tokenEnv)) throw new Error('Media server sources require tokenEnv');
  const token = await readSecret(tokenEnv);
  if (typeof token !== 'string' || !tokenPattern.test(token)) throw new Error('A media server token is missing or invalid');
  return { token };
}

export async function mediaServerConfig(raw = process.env.STREAMRR_MEDIA_SERVERS ?? '[]', readSecret = settingSecret) {
  let settings;
  try { settings = JSON.parse(raw); }
  catch { throw new Error('STREAMRR_MEDIA_SERVERS must contain valid JSON'); }
  if (!Array.isArray(settings) || settings.length > 8) throw new Error('STREAMRR_MEDIA_SERVERS must be an array of up to eight sources');
  const sources = [];
  const unique = new Set();
  for (const setting of settings) {
    const { type, url, profile, owner } = setting ?? {};
    if (!platforms.has(type) || typeof owner !== 'string' || !localOwnerPattern.test(owner)) {
      throw new Error('Each media server source requires a supported type and a local account owner');
    }
    if (type !== 'kodi' && (typeof profile !== 'string' || !identifier(profile) || (type === 'plex' && !/^\d+$/.test(profile)))) {
      throw new Error('Plex, Jellyfin, and Emby sources require a profile ID');
    }
    if (type === 'kodi' && profile !== undefined) throw new Error('Kodi sources are assigned by instance; omit profile');
    const base = mediaServerUrl(url);
    const accountProfile = type === 'kodi' ? undefined : type === 'plex' ? profile : profileId(profile);
    const sourceId = digest([type, base, accountProfile]);
    if (unique.has(sourceId)) throw new Error('Each media server profile or Kodi instance may be assigned only once');
    unique.add(sourceId);
    const credentials = await sourceAuthentication(setting, readSecret);
    sources.push({ type, base, profile: accountProfile, owner, sourceId, ...credentials });
  }
  return sources;
}

function plexPlayback(entry, profile) {
  if (identifier(entry?.User?.id) !== profile) return;
  const state = entry.Player?.state;
  const player = identifier(entry.Player?.machineIdentifier);
  if (!player || !playbackStates.has(state) || !text(entry.title)) return;
  const type = entry.type === 'movie' ? 'movie' : entry.type === 'episode' ? 'episode' : 'other';
  const tmdb = type === 'movie' && Array.isArray(entry.Guid) ?
    entry.Guid.map((guid) => /^tmdb:\/\/([1-9]\d{0,11})$/.exec(text(guid?.id))?.[1]).find(Boolean) : undefined;
  return { player, label: text(entry.Player?.title), state, artworkItem: identifier(entry.ratingKey),
    artworkVersion: text(entry.thumb), attributes: {
    media_title: text(entry.title), media_content_id: identifier(entry.ratingKey), media_content_type: type,
    media_series_title: type === 'episode' ? text(entry.grandparentTitle) : undefined,
    media_season: type === 'episode' ? entry.parentIndex : undefined,
    media_episode: type === 'episode' ? entry.index : undefined,
    media_duration: seconds(entry.duration, 1000), media_position: seconds(entry.viewOffset, 1000), media_year: entry.year,
    media_tmdb_id: tmdb,
  } };
}

function libraryPlayback(entry, profile) {
  if (profileId(entry?.UserId) !== profile) return;
  const item = entry.NowPlayingItem;
  const player = identifier(entry.DeviceId);
  if (!player || !text(item?.Name)) return;
  const type = item.Type === 'Movie' ? 'movie' : item.Type === 'Episode' ? 'episode' : 'other';
  return { player, label: text(entry.DeviceName), state: entry.PlayState?.IsPaused === true ? 'paused' : 'playing',
    artworkItem: identifier(item.Id), artworkVersion: text(item.ImageTags?.Primary), attributes: {
    media_title: text(item.Name), media_content_id: identifier(item.Id), media_content_type: type,
    media_series_title: type === 'episode' ? text(item.SeriesName) : undefined,
    media_season: type === 'episode' ? item.ParentIndexNumber : undefined,
    media_episode: type === 'episode' ? item.IndexNumber : undefined,
    media_duration: seconds(item.RunTimeTicks, 10000000), media_position: seconds(entry.PlayState?.PositionTicks, 10000000),
    media_year: item.ProductionYear, media_tmdb_id: type === 'movie' ? identifier(item.ProviderIds?.Tmdb ?? item.ProviderIds?.tmdb) : undefined,
  } };
}

function sessionEntries(body, isPlex) {
  if (!isPlex && Array.isArray(body)) return body;
  if (isPlex) {
    const container = body?.MediaContainer;
    if (Array.isArray(container?.Metadata)) return container.Metadata;
    if (container?.size === 0 && container.Metadata === undefined) return [];
  }
  throw new Error('Media server returned an invalid sessions response');
}

function sourceCredentials(source) {
  if (source.type === 'kodi') return { Authorization: source.authorization };
  return source.type === 'plex' ? { 'X-Plex-Token': source.token, 'X-Plex-Client-Identifier': source.sourceId } :
    source.type === 'jellyfin' ? { Authorization: `MediaBrowser Client="streamrr", Device="streamrr", DeviceId="${source.sourceId}", Version="0.1.0", Token="${source.token}"` } :
    { 'X-Emby-Token': source.token };
}

function kodiArtworkReference(value) {
  return typeof value === 'string' && value.length <= 2048 && kodiArtworkPattern.test(value);
}

function artworkResource(type, item, version) {
  if (typeof item !== 'string') return undefined;
  if (type === 'kodi') return kodiArtworkReference(item) ? '/image/' + encodeURIComponent(item) : undefined;
  if (type === 'plex') {
    if (!/^\d{1,20}$/.test(item)) return undefined;
    const thumb = `/library/metadata/${item}/thumb`;
    const stamped = typeof version === 'string' && version.startsWith(thumb + '/') &&
      /^\d{1,20}$/.test(version.slice(thumb.length + 1));
    const query = new URLSearchParams({ width: '320', height: '320', url: stamped ? version : thumb });
    return `/photo/:/transcode?${query}`;
  }
  if (!/^[a-z0-9_-]{1,128}$/i.test(item)) return undefined;
  const query = new URLSearchParams({ maxWidth: '320', maxHeight: '320', quality: '80', format: type === 'jellyfin' ? 'Jpg' : 'jpg' });
  return `/Items/${item}/Images/Primary?${query}`;
}

export async function readMediaServerArtwork(source, item, version, request = fetch) {
  const resource = artworkResource(source.type, item, version);
  if (!resource) return undefined;
  const response = await request(source.base + resource, {
    headers: { Accept: 'image/jpeg, image/png', ...sourceCredentials(source) },
    redirect: 'error', signal: AbortSignal.timeout(4000),
  });
  const type = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (!response.ok || !artworkTypes.has(type)) {
    await response.body?.cancel();
    return undefined;
  }
  return { type, bytes: await readResponseBytes(response, artworkLimit) };
}

function kodiSeconds(time) {
  if (!time || typeof time !== 'object') return undefined;
  const { hours, minutes, seconds, milliseconds } = time;
  if (![hours, minutes, seconds, milliseconds].every((part) => Number.isSafeInteger(part) && part >= 0) ||
      minutes > 59 || seconds > 59 || milliseconds > 999) return undefined;
  return hours * 3600 + minutes * 60 + seconds + milliseconds / 1000;
}

function kodiItemIdentity(item) {
  return digest([identifier(item.id), text(item.type), text(item.title) || text(item.label),
    text(item.showtitle), identifier(item.season), identifier(item.episode)]);
}

async function kodiPlayback(source, request) {
  const signal = AbortSignal.timeout(6000);
  async function rpc(method, params) {
    const response = await request(source.base + '/jsonrpc', { method: 'POST', redirect: 'error', signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...sourceCredentials(source) },
      body: JSON.stringify({ jsonrpc: '2.0', method, id: method, ...(params && { params }) }),
    });
    const data = await readJsonResponse(response, 256 * 1024);
    if (data?.jsonrpc !== '2.0' || data.id !== method || data.error || !Object.hasOwn(data, 'result')) {
      throw new Error('Kodi returned an invalid playback response');
    }
    return data.result;
  }

  const active = await rpc('Player.GetActivePlayers');
  if (!Array.isArray(active)) throw new Error('Kodi did not return a player list');
  const players = active.filter((player) => Number.isSafeInteger(player?.playerid) && player.playerid >= 0 && kodiPlayerTypes.has(player.type));
  if (players.length > 3) throw new Error('Kodi returned too many players');
  return Promise.all(players.map(async ({ playerid, type }) => {
    const properties = type === 'video' ? kodiVideoFields : ['title'];
    const { item } = await rpc('Player.GetItem', { playerid,
      properties: type === 'video' ? [...properties, 'year', 'uniqueid'] : properties });
    const status = await rpc('Player.GetProperties', { playerid, properties: ['speed', 'time', 'totaltime'] });
    const { item: latest } = await rpc('Player.GetItem', { playerid, properties: [...properties, 'art', 'thumbnail'] });
    const player = String(playerid);
    const identity = item && kodiItemIdentity(item);
    // A next episode may start while Kodi is answering the current position query.
    if (!identity || !latest || identity !== kodiItemIdentity(latest) || !Number.isFinite(status?.speed)) {
      return { player, state: 'unavailable' };
    }
    const mediaType = item.type === 'movie' ? 'movie' : item.type === 'episode' ? 'episode' : 'other';
    const state = status.speed === 0 ? 'paused' : status.speed === 1 ? 'playing' : 'buffering';
    const art = latest.art;
    const artworkItem = [art?.thumb, latest.thumbnail, art?.poster, art?.['tvshow.poster']].find(kodiArtworkReference);
    return { player, state, artworkItem, artworkVersion: identity, attributes: {
      media_title: text(item.title) || text(item.label), media_content_id: identifier(item.id), media_content_type: mediaType,
      media_series_title: mediaType === 'episode' ? text(item.showtitle) : undefined,
      media_season: mediaType === 'episode' ? item.season : undefined, media_episode: mediaType === 'episode' ? item.episode : undefined,
      media_year: item.year, media_tmdb_id: mediaType === 'movie' ? identifier(item.uniqueid?.tmdb) : undefined,
      media_position: kodiSeconds(status.time), media_duration: kodiSeconds(status.totaltime),
    } };
  }));
}

async function mediaServerPlayback(source, request) {
  if (source.type === 'kodi') return kodiPlayback(source, request);
  const isPlex = source.type === 'plex';
  const resource = isPlex ? '/status/sessions' : '/Sessions';
  const response = await request(source.base + resource, { headers: { Accept: 'application/json', ...sourceCredentials(source) },
    redirect: 'error', signal: AbortSignal.timeout(6000) });
  const reported = sessionEntries(await readJsonResponse(response, 4 * 1024 * 1024), isPlex);
  const parse = isPlex ? plexPlayback : libraryPlayback;
  return reported.map((entry) => parse(entry, source.profile)).filter(Boolean);
}

export async function readMediaServer(source, request = fetch) {
  const reported = await mediaServerPlayback(source, request);
  const platform = platforms.get(source.type);
  const players = new Map();
  for (const { player, label, state, attributes, artworkItem, artworkVersion } of reported) {
    const device = `${source.type}-${digest([source.sourceId, player])}`;
    if (players.has(device)) continue;
    const artworkKey = artworkResource(source.type, artworkItem, artworkVersion) &&
      digest([source.sourceId, artworkItem, artworkVersion], 64);
    players.set(device, { device, label: label || platform, artworkKey, artworkItem, artworkVersion, playback: { state,
      attributes: { ...attributes, app_id: `streamrr:${source.type}`, app_name: platform } } });
  }
  return players;
}

export function mediaServerReader(source, read = readMediaServer) {
  let previous = new Map();
  return async function poll() {
    let active;
    try { active = await read(source); }
    catch {
      const unreachable = [...previous.values()].map(({ device, label }) => ({ device, label, playback: { state: 'unavailable' } }));
      previous.clear();
      return { observations: unreachable, available: false };
    }
    const existing = [...previous.keys()].filter((device) => active.has(device));
    const incoming = [...active.keys()].filter((device) => !previous.has(device)).sort();
    const selected = [...existing, ...incoming].slice(0, maxPlayersPerSource);
    const idle = [...previous.values()].filter(({ device }) => !active.has(device))
      .map(({ device, label }) => ({ device, label, playback: { state: 'idle' } }));
    previous = new Map(selected.map((device) => [device, active.get(device)]));
    return { observations: [...idle, ...previous.values()], available: true };
  };
}

export function startMediaServers(sources, getOwner, playback, logger = silentLogger, shutdownSignal) {
  for (const source of sources) {
    const poll = mediaServerReader(source);
    const artworkAttempts = new Map();
    let available;

    function updateArtwork(owner, { device, artworkKey: key, artworkItem, artworkVersion }) {
      if (!key) {
        artworkAttempts.delete(device);
        return;
      }
      const last = artworkAttempts.get(device);
      if (!playback.needsArtwork(owner, device, key) || (last?.key === key && Date.now() < last.retryAt)) return;
      artworkAttempts.set(device, { key, retryAt: Date.now() + artworkRetryDelay });
      void readMediaServerArtwork(source, artworkItem, artworkVersion).then((image) => {
        if (image) playback.storeArtwork(owner, { device, key, ...image });
      }).catch((error) => logger.log('debug', 'source.artwork_failed', { device, platform: platforms.get(source.type), ...errorFields(error) }));
    }

    async function cycle() {
      if (shutdownSignal?.aborted) return;
      try {
        const owner = getOwner(source.owner);
        if (!owner) return;
        const result = await poll();
        if (shutdownSignal?.aborted) return;
        if (result.available !== available) {
          logger.log(result.available ? 'debug' : 'warn', 'source.status_changed', {
            accountId: owner.id, platform: platforms.get(source.type), available: result.available,
          });
        }
        available = result.available;
        for (const observation of result.observations) {
          if (playback.push(owner, observation)) updateArtwork(owner, observation);
        }
      } finally {
        if (!shutdownSignal?.aborted) setTimeout(() => void cycle().catch(reportError), pollDelay).unref();
      }
    }
    function reportError(error) {
      logger.log('error', 'source.poll_failed', { platform: platforms.get(source.type), ...errorFields(error) });
    }
    void cycle().catch(reportError);
  }
}

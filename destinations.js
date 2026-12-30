import { readJsonResponse, readResponseBytes } from './storage.js';

function deliveryError(response, message) {
  const error = new Error(message);
  error.status = response.status;
  if (response.status === 429) {
    const header = response.headers.get('Retry-After') ?? '';
    const delay = /^\d{1,8}$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    error.retryDelay = Number.isFinite(delay) ? Math.max(1000, delay) : 60000;
  }
  return error;
}

export function floppyPayload(event) {
  const { tmdb, imdb, tvdb } = event.ids;
  const ids = Object.fromEntries(Object.entries({ tmdb, imdb, tvdb }).filter(([, value]) => value));
  return { action: 'stop', media_type: event.episode ? 'episode' : 'movie', ids, title: event.title,
    manual: !event.automated, completed: true, played_at: event.watchedAt,
    ...(event.episode && { season_number: event.episode.season, episode_number: event.episode.number }) };
}

function floppyEndpoint(base, path) {
  const endpoint = new URL(`${base.replace(/\/+$/, '')}/api/v1/${path}/`);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Invalid Floppy URL');
  }
  return endpoint;
}

export async function testFloppy({ url, key }) {
  const response = await fetch(floppyEndpoint(url, 'user/preferences'), {
    redirect: 'error', signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json', 'X-API-Key': key },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw deliveryError(response, 'Floppy preferences unavailable');
  }
  const { preferences } = await readJsonResponse(response, 128 * 1024);
  return Boolean(preferences && typeof preferences === 'object' && !Array.isArray(preferences));
}

export async function sendFloppy(base, key, event) {
  const endpoint = floppyEndpoint(base, 'scrobble');
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', 'X-API-Key': key, 'Idempotency-Key': event.id },
    body: JSON.stringify(floppyPayload(event)),
  });
  if (!response.ok) throw deliveryError(response, `Floppy HTTP ${response.status}`);
  if ((await readJsonResponse(response, 65536))?.detail !== 'accepted') {
    throw Object.assign(new Error('Floppy did not record the watch'), { code: 'invalid_tracker_response' });
  }
}

export async function checkFloppy(base, key, event) {
  const { episode, ids: { tmdb } } = event;
  if (!/^[1-9]\d{0,11}$/.test(tmdb) || (episode && (!Number.isSafeInteger(episode.season) || episode.season < 0 ||
      !Number.isSafeInteger(episode.number) || episode.number < 1))) return;
  const item = episode ? `tv/tmdb/${tmdb}/${episode.season}/${episode.number}` : `movie/tmdb/${tmdb}`;
  const endpoint = floppyEndpoint(base, 'media/' + item + '/history');
  endpoint.searchParams.set('limit', '50');
  const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Accept: 'application/json', 'X-API-Key': key } });
  if (!response.ok) {
    await response.body?.cancel();
    throw deliveryError(response, 'Floppy history unavailable');
  }
  const data = await readJsonResponse(response, 512 * 1024);
  if (!Array.isArray(data?.results)) return;
  const matching = data.results.filter((row) => (episode ? row?.entry_type === 'episode' : ['movieplay', 'movie'].includes(row?.entry_type)) &&
    typeof row.end_date === 'string' && Date.parse(row.end_date) === Date.parse(event.watchedAt) &&
    (!row.external_id || row.external_id === event.id || row.external_id === 'scrobble-completion-v1:' + event.id));
  if (matching.length === 1) return 'verified';
  // An older server may only return a movie tracker, a partial page or a rounded timestamp.
  if (data.count === 0 && data.results.length === 0) return 'missing';
}

export function yamtrackPayload(event) {
  const Item = { Type: event.episode ? 'Episode' : 'Movie', Name: event.title, UserData: { Played: true } };
  if (event.episode) {
    Item.SeriesName = event.title;
    Item.ParentIndexNumber = event.episode.season;
    Item.IndexNumber = event.episode.number;
    return { Event: 'Stop', Item, Series: { ProviderIds: { Tmdb: event.ids.tmdb } } };
  }
  Item.ProviderIds = { Tmdb: event.ids.tmdb };
  return { Event: 'Stop', Item };
}

export function validYamtrackToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,256}$/.test(value);
}

async function postYamtrack(base, token, payload, timeout) {
  const endpoint = `${base}/webhook/jellyfin/${encodeURIComponent(token)}`;
  const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(deliveryError(response, 'Yamtrack rejected the webhook'), {
      rejected: [400, 401, 403, 404, 405].includes(response.status),
    });
  }
  return response;
}

export async function testYamtrack({ url, token }) {
  // Yamtrack authenticates the webhook before ignoring events unrelated to playback.
  const response = await postYamtrack(url, token, { Event: 'Test' }, 8000);
  return response.status === 204 || (response.status === 200 &&
    (!response.body || (await readResponseBytes(response, 1024)).length === 0));
}

export async function sendYamtrack(base, token, event) {
  await postYamtrack(base, token, yamtrackPayload(event), 20000);
}

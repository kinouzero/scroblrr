import { readJsonResponse } from './storage.js';

const base = 'https://api.simkl.com';
export const simklWriteInterval = 1200;

export class SimklError extends Error {
  constructor(status, code, retryAfter) {
    const message = {
      invalid_client: 'Identifiant SIMKL invalide. Vérifie que ton application utilise AUTH V2.',
      invalid_grant: 'Ta connexion SIMKL a expiré. Connecte à nouveau ton compte.',
      expired_token: 'Le code a expiré. Demande un nouveau code.',
    }[code];
    super(message ?? `SIMKL a renvoyé une erreur (${status}).`);
    this.status = status;
    this.code = code;
    if (status === 429) {
      const seconds = /^\d{1,5}$/.test(retryAfter ?? '') ? Number(retryAfter) : 60;
      this.retryDelay = code === 'rate_limit' ? simklWriteInterval : Math.max(simklWriteInterval, seconds * 1000);
    }
  }
}

export async function request(clientId, path, { params, token, form, body } = {}) {
  const url = new URL(path, base);
  const testing = path === '/users/settings';
  url.search = new URLSearchParams({ ...params, client_id: clientId, 'app-name': 'streamrr', 'app-version': '0.1.0' });
  const headers = { 'User-Agent': 'streamrr/0.1.0', Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  const response = await fetch(url, {
    method: form || body ? 'POST' : 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(testing ? 8000 : 20000),
    body: form ? new URLSearchParams({ ...form, client_id: clientId }) : body && JSON.stringify(body),
  });
  if (testing) {
    if (response.ok) return readJsonResponse(response, 128 * 1024);
    await response.body?.cancel();
    throw new SimklError(response.status, undefined, response.headers.get('Retry-After'));
  }
  const data = await (response.ok && path === '/sync/watched' ?
    readJsonResponse(response, 4 * 1024 * 1024) : response.json()).catch(() => null);
  if (!response.ok) throw new SimklError(response.status, data?.error, response.headers.get('Retry-After'));
  return data;
}

// Query only the item submitted by this account. Never fetch the user's library.
export async function checkSimkl(authorized, event, mapped) {
  if (event.episode && (event.type === 'anime' || event.platform === 'Crunchyroll') && !mapped) return;
  const episode = mapped?.episode ?? event.episode;
  const item = { type: mapped || event.type === 'anime' ? 'anime' : episode ? 'show' : 'movie',
    ids: mapped ? { simkl: mapped.id } : event.ids,
    ...(episode && { season: episode.season, episode: episode.number }) };
  const data = await authorized('/sync/watched', { body: [item],
    ...(episode && { params: { extended: episode.season === 0 ? 'episodes,specials' : 'episodes' } }) });
  if (!Array.isArray(data) || data.length !== 1) return;
  const [entry] = data;
  if (!Number.isSafeInteger(entry?.simkl) || entry.simkl < 1 || typeof entry.result !== 'boolean' ||
      entry.error != null || (entry.seasons != null && !Array.isArray(entry.seasons)) ||
      (entry.ids != null && (typeof entry.ids !== 'object' || Array.isArray(entry.ids))) ||
      (mapped && mapped.id !== entry.simkl) || (entry.ids?.simkl && entry.ids.simkl !== entry.simkl) ||
      Object.entries(item.ids).some(([key, value]) => entry.ids?.[key] != null && String(entry.ids[key]) !== String(value))) return;
  if (entry.result === false && entry.list === null && entry.last_watched_at === null && !entry.seasons?.length) {
    return 'missing';
  }
  let date = entry.last_watched_at;
  if (episode) {
    if (!Array.isArray(entry.seasons)) return;
    const seasons = entry.seasons.filter((row) => row?.number === episode.season);
    if (seasons.length !== 1 || !Array.isArray(seasons[0].episodes)) return;
    const episodes = seasons[0].episodes.filter((row) => row?.number === episode.number);
    if (episodes.length !== 1) return;
    const [match] = episodes;
    if (!entry.result && match.watched === false && match.last_watched_at === null) return 'missing';
    if (match.watched !== true) return;
    date = match.last_watched_at;
  }
  if (!entry.result || typeof date !== 'string' || !Number.isFinite(Date.parse(date))) return;
  // SIMKL can round timestamps to seconds. A prior watch alone cannot resolve a lost write.
  if (Math.floor(Date.parse(date) / 1000) === Math.floor(Date.parse(event.watchedAt) / 1000) ||
      event.targets.simkl === 'unchanged') return 'verified';
}

export async function resolveAnimeEpisode(authorized, event) {
  const { tvdb, tmdb } = event.ids;
  if (!tvdb || !tmdb || !event.episode) return;
  const results = await authorized('/search/id', { params: { tvdb } });
  if (!Array.isArray(results)) return;
  const valid = (id) => Number.isSafeInteger(id) && id > 0;
  const sameSeries = (ids) => String(ids?.tvdb) === tvdb && String(ids?.tmdb) === tmdb;
  const sameEpisode = (item) => item?.season === event.episode.season && item.episode === event.episode.number;
  const candidates = new Set(results.filter((item) => item?.type === 'anime').map((item) => item.ids?.simkl).filter(valid));
  // SIMKL can use one ID per season. Bound the traversal and never accept a partial match.
  const limit = 8;
  if (candidates.size > limit) return;
  let match;
  for (const id of candidates) {
    const show = await authorized(`/anime/${id}`, { anonymous: true });
    if (show?.type !== 'anime' || show.ids?.simkl !== id) return;
    if (!sameSeries(show.ids)) continue;
    for (const relation of Array.isArray(show.relations) ? show.relations : []) {
      if (relation?.is_direct !== true || !sameSeries(relation.ids)) continue;
      if (!valid(relation.ids.simkl)) return;
      candidates.add(relation.ids.simkl);
      if (candidates.size > limit) return;
    }
    const seasons = show.mapped_tvdb_seasons;
    if (Array.isArray(seasons) && seasons.length && seasons.every(valid) && !seasons.includes(event.episode.season)) continue;
    const episodes = await authorized(`/anime/episodes/${id}`, { anonymous: true });
    if (!Array.isArray(episodes)) return;
    for (const entry of episodes) {
      if (entry?.aired !== true || !sameEpisode(entry.tvdb)) continue;
      const season = entry.season ?? 1;
      if (match || !valid(season) || !valid(entry.episode) || (entry.tmdb && !sameEpisode(entry.tmdb))) return;
      match = { id, episode: { season, number: entry.episode } };
    }
  }
  return match;
}

export function tokens(clientId, data) {
  if (!data?.access_token || !data.refresh_token || !Number.isFinite(data.expires_in) || data.expires_in <= 0 ||
      !data.scope?.split(/\s+/).includes('media:write')) throw new Error('SIMKL n’a pas accordé l’accès en lecture et écriture.');
  return { clientId, access: data.access_token, refresh: data.refresh_token, expiresAt: Date.now() + data.expires_in * 1000 };
}

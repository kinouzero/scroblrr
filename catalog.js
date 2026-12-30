import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { errorFields, silentLogger } from './logger.js';
import { loadJson, readJsonResponse, readResponseBytes, saveJson, settingSecret, UserError } from './storage.js';

const exact = (value) => typeof value === 'string' ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const episodeTitle = (media) => exact(media.episodeTitle?.replace(/^s\s*\d+\s*:?\s*e\s*\d+\s*[:\-–]?\s*/i, ''));
const durationMatches = (runtime, played) => Number.isFinite(runtime) && runtime > 0 && Math.abs(runtime - played) <= Math.min(600, runtime * 0.2);
const wikidata = 'https://www.wikidata.org';
const tvmaze = 'https://api.tvmaze.com';
const cinemeta = 'https://v3-cinemeta.strem.io';
const runtimeUnits = new Map([['Q11574', 1], ['Q7727', 60], ['Q25235', 3600]]);
const imdbId = (id) => typeof id === 'string' && /^tt\d{7,10}$/.test(id);
const numericExternalId = (id) => typeof id === 'string' && /^[1-9]\d{0,11}$/.test(id);
const cacheLimit = 256;
const publicCacheLifetime = 24 * 60 * 60 * 1000;
const identityLifetime = 30 * publicCacheLifetime;
const digest = (fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const primeVideo = 'https://www.primevideo.com';
const disneyPlus = 'https://www.disneyplus.com';
export const disneyContentIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export const episodeRefreshInterval = 5 * 60000;
export const canalContentId = (id) => typeof id === 'string' && /^[1-9]\d{0,11}_\d{1,8}$/.test(id);
const canalTitle = (value) => typeof value === 'string' && value.trim().length <= 200 ? value.trim() : '';

async function disneyEpisode(fetcher, media, region) {
  const { disneyContentId: id, episode: { season, number } } = media;
  const prefix = `/en-${region.toLowerCase()}/browse/entity-`;
  const signal = AbortSignal.timeout(6000);
  const get = (url) => fetcher(url, { redirect: 'manual', signal, headers: { Accept: 'text/html' } });
  const page = async (response) => {
    const html = (await readResponseBytes(response, 3 * 1024 * 1024)).toString('utf8');
    const payload = /<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/i.exec(html)?.[1];
    const blocks = payload && JSON.parse(payload).props?.pageProps?.stitchDocument?.mainContent;
    return Array.isArray(blocks) && blocks.find((block) => block?._type === 'Episodes');
  };
  function matches(block) {
    if (!block || typeof block.seriesTitle !== 'string' || !exact(block.seriesTitle) || block.seriesTitle.length > 200) return false;
    const lists = [block.episodes, ...(Array.isArray(block.seoSeasons) ? block.seoSeasons.map((item) => item?.episodes) : [])];
    const labels = new Set(lists.flatMap((list) => Array.isArray(list) ? list : [])
      .filter((item) => item?._id === id && typeof item.title === 'string').map((item) => item.title));
    if (labels.size !== 1) return false;
    const marker = /^(?:(?:season|s)\s*)?(\d{1,4})\s*:\s*e\s*(\d{1,6})\s+(.+)$/i.exec([...labels][0]);
    if (Number(marker?.[1]) !== season || Number(marker?.[2]) !== number || marker[3].length > 200) return false;
    return { title: block.seriesTitle.trim(), episodeTitle: marker[3].trim() };
  }
  try {
    let url = new URL(prefix + id, disneyPlus);
    let response = await get(url);
    if ([301, 302, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location') ?? '';
      await response.body?.cancel();
      url = new URL(location, disneyPlus);
      if (url.origin !== disneyPlus || url.username || url.password || url.search || url.hash ||
          !url.pathname.startsWith(prefix) || !disneyContentIdPattern.test(url.pathname.slice(prefix.length))) return false;
      response = await get(url);
    }
    const block = await page(response);
    const match = matches(block);
    if (match) return match;
    if (!Array.isArray(block?.seasons)) return false;
    const choices = block.seasons.filter((item) => typeof item?.id === 'string' && disneyContentIdPattern.test(item.id) &&
      typeof item.name === 'string' && Number(/^(?:(?:season|s)\s+)?(\d{1,4})$/i.exec(item.name)?.[1]) === season);
    if (choices.length !== 1) return false;
    url.searchParams.set('season', choices[0].id);
    const selected = await page(await get(url));
    return selected?.selectedSeasonId === choices[0].id && exact(selected.seriesTitle) === exact(block.seriesTitle) && matches(selected);
  } catch {
    return false;
  }
}

export function createCanalPreviewCatalog({ fetcher = fetch, clock = Date.now, logger = silentLogger } = {}) {
  const entries = new Map();
  let active = 0;
  let retryAt = 0;

  async function resolve(id) {
    const url = new URL(`/h/${id}`, 'https://www.canalplus.com');
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(6000),
      headers: { Accept: 'text/html' } });
    if (response.status === 429) retryAt = clock() + 15 * 60 * 1000;
    const html = (await readResponseBytes(response, 3 * 1024 * 1024)).toString('utf8');
    const payload = /window\.REACT_QUERY_STATE\s*=\s*(\{[^\r\n]*\});\s*(?:\r?\n|<\/script>)/.exec(html)?.[1];
    if (!payload) return;
    const state = JSON.parse(payload);
    if (!Array.isArray(state?.queries)) return;
    const pages = state.queries.flatMap((query) => {
      const data = query?.state?.data;
      return data ? [data, ...(Array.isArray(data.pages) ? data.pages : [])] : [];
    });
    const titles = new Set(pages.map((page) => page?.detail)
      .filter((detail) => detail?.contentID === id).map((detail) => canalTitle(detail.title)).filter(Boolean));
    const episodes = new Map();
    for (const page of pages) {
      for (const item of Array.isArray(page?.episodes?.contents) ? page.episodes.contents : []) {
        if (item?.contentID !== id || !canalTitle(item.title) || !canalContentId(item.brandID) ||
            !Number.isInteger(item.seasonNumber) || item.seasonNumber < 0 || item.seasonNumber > 1000 ||
            !Number.isInteger(item.episodeNumber) || item.episodeNumber < 1 || item.episodeNumber > 100000) continue;
        const candidate = { episodeTitle: canalTitle(item.editorialTitle) || canalTitle(item.title),
          episode: { season: item.seasonNumber, number: item.episodeNumber } };
        episodes.set(JSON.stringify([item.brandID, candidate]), candidate);
      }
    }
    if (titles.size !== 1 || episodes.size !== 1) return;
    return { title: [...titles][0], ...episodes.values().next().value };
  }

  function prefetch(id) {
    if (!canalContentId(id)) return;
    const entry = entries.get(id);
    if (entry?.pending || entry?.expires > clock()) return entry.pending;
    if (active >= 4 || retryAt > clock()) return;
    entries.delete(id);
    if (entries.size >= 128) entries.delete(entries.keys().next().value);
    active++;
    const pending = resolve(id).catch((error) =>
      logger.log('debug', 'catalog.canal_preview_unavailable', errorFields(error))).then((result) => {
      entries.set(id, { result, expires: clock() + (result ? publicCacheLifetime : 60000) });
      return result;
    }).finally(() => { active--; });
    entries.set(id, { pending });
    return pending;
  }

  return { prefetch, lookup: (id) => entries.get(id)?.result, pending: (id) => entries.get(id)?.pending };
}

export function createCrunchyrollPreviewCatalog({ fetcher = fetch, clock = Date.now, logger = silentLogger, file } = {}) {
  const lifetime = 6 * 60 * 60 * 1000;
  const verificationLifetime = 7 * 86400000;
  const shelves = new Set(['nouveaux épisodes chaque semaine', 'top 10', 'top 10 en france', 'ajoutés récemment', 'à la une']);
  const maxEpisodes = 2500;
  const partial = new Map();
  const named = new Map();
  let activeSeries = 0;
  let refreshedAt;
  const maxRetryDelay = 30 * 60000;
  const initialRetryDelay = 2 * 60000;
  let episodes = [];
  let expires = 0;
  let limitedUntil = 0;
  let refreshAt = 0;
  let retryDelay = 0;
  let loading;

  function validEpisodes(items) {
    return Array.isArray(items) && items.length > 0 && items.length <= maxEpisodes && items.every((item) =>
      typeof item?.name === 'string' && typeof item.title === 'string' && item.title.length <= 200 &&
      Number.isFinite(item.duration) && item.duration >= 60 && Number.isInteger(item.episode?.season) &&
      item.episode.season >= 0 && item.episode.season <= 1000 && Number.isInteger(item.episode.number) &&
      item.episode.number >= 1 && item.episode.number <= 100000);
  }

  const cached = file && loadJson(file, {}).then((saved) => {
    // Older snapshots do not include the additional shelves and cannot establish uniqueness.
    const now = clock();
    if (saved?.version !== 3 || !Number.isSafeInteger(saved.at) || saved.at > now) return;
    if (saved.at + verificationLifetime > now && validEpisodes(saved.episodes)) {
      episodes = saved.episodes;
      expires = saved.at + lifetime;
      return;
    }
    // A partial snapshot can only seed a fresh selection, never answer a lookup.
    if (!Array.isArray(saved.pages) || saved.pages.length > 50 || !Number.isSafeInteger(saved.retryDelay) ||
        saved.retryDelay < initialRetryDelay || saved.retryDelay > maxRetryDelay ||
        !Number.isSafeInteger(saved.limitedUntil) || saved.limitedUntil < 0 || saved.limitedUntil > 8640000000000000) return;
    limitedUntil = saved.limitedUntil;
    refreshAt = Math.max(limitedUntil, saved.at + saved.retryDelay);
    if (saved.at + lifetime <= now) return;
    retryDelay = saved.retryDelay;
    let total = 0;
    for (const page of saved.pages) {
      if (typeof page?.path !== 'string' || !/^\/-\/fr\/detail\/[A-Z0-9]{26}$/.test(page.path) ||
          !Number.isSafeInteger(page.expires) || page.expires <= now || page.expires > saved.at + lifetime ||
          !validEpisodes(page.items)) continue;
      total += page.items.length;
      if (total > maxEpisodes) break;
      partial.set(page.path, { items: page.items, expires: page.expires });
    }
  }).catch((error) => logger.log('debug', 'catalog.crunchyroll_cache_unavailable', errorFields(error)));

  async function saveSelection(snapshot) {
    if (file) await saveJson(file, { version: 3, ...snapshot })
      .catch((error) => logger.log('debug', 'catalog.crunchyroll_cache_write_failed', errorFields(error)));
  }

  async function retrySelection(total) {
    const at = clock();
    retryDelay = Math.min(maxRetryDelay, retryDelay ? retryDelay * 2 : initialRetryDelay);
    refreshAt = Math.max(limitedUntil, at + retryDelay);
    logger.log('debug', 'catalog.crunchyroll_preview_incomplete', { loaded: partial.size, total, retryAt: refreshAt });
    await saveSelection({ at, retryDelay, limitedUntil, pages: Array.from(partial, ([path, page]) => ({ path, ...page })) });
  }

  async function getPage(path) {
    if (clock() < limitedUntil) throw new CatalogRateLimitError(limitedUntil);
    const url = new URL(path, primeVideo);
    const request = () => fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(6000), headers: { Accept: 'text/html' } });
    let response = await request();
    if ([502, 503, 504].includes(response.status) && !response.headers.has('Retry-After')) {
      await response.body?.cancel();
      await delay(400);
      if (clock() < limitedUntil) throw new CatalogRateLimitError(limitedUntil);
      response = await request();
    }
    if (response.status === 429 || (response.status >= 500 && response.headers.has('Retry-After'))) {
      const after = response.headers.get('Retry-After') ?? '';
      const delay = /^\d{1,8}$/.test(after) ? Number(after) * 1000 : Date.parse(after) - clock();
      limitedUntil = Math.max(limitedUntil, clock() + Math.max(15 * 60 * 1000, Number.isFinite(delay) ? delay : 0));
      refreshAt = Math.max(refreshAt, limitedUntil);
    }
    const html = (await readResponseBytes(response, 3 * 1024 * 1024)).toString('utf8');
    const payload = /<script\b[^>]*\bid="dv-web-page-hydration-data"[^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1];
    return payload && JSON.parse(payload).init?.preparations?.body;
  }

  async function search(title) {
    const url = new URL('/-/fr/search', primeVideo);
    url.searchParams.set('phrase', title);
    const page = await getPage(url);
    if (!Array.isArray(page?.containers) || page.hasFailed) throw new Error('Public series search unavailable');
    return page.containers.flatMap((shelf) => Array.isArray(shelf?.entities) ? shelf.entities : []);
  }

  async function channelPage() {
    const results = await search('Crunchyroll');
    const links = new Set(results.filter((item) => exact(item?.title) === 'crunchyroll' && typeof item.link?.url === 'string')
      .map((item) => item.link.url.split('?')[0])
      .filter((path) => /^\/-\/fr\/channel\/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(path)));
    if (links.size !== 1) throw new Error('Public Crunchyroll channel unavailable');
    const page = await getPage([...links][0]);
    if (page?.hasFailed) throw new Error('Public Crunchyroll selection unavailable');
    return page;
  }

  function seasonUrl(link) {
    if (typeof link !== 'string' || !/^\/-\/fr\/detail\/[A-Z0-9]{26}(?:\?|$)/.test(link)) return;
    const url = new URL(link, primeVideo);
    const context = url.searchParams.get('jic');
    url.search = '';
    url.hash = '';
    if (context?.length <= 512) url.searchParams.set('jic', context);
    return url;
  }

  function seasonEpisodes(page) {
    const headers = Object.values(page?.atf?.state?.detail?.headerDetail ?? {});
    const [header] = headers.filter(({ parentTitle, seasonNumber }) =>
      typeof parentTitle === 'string' && parentTitle.trim().length <= 200 && parentTitle.trim() &&
      Number.isInteger(seasonNumber) && seasonNumber >= 0 && seasonNumber <= 1000);
    if (!header || headers.length !== 1) return [];
    const items = Object.values(page?.btf?.state?.detail?.detail ?? {});
    if (items.length > maxEpisodes) return [];
    return items.flatMap(({ title, episodeNumber, duration }) => {
      const name = exact(title);
      if (!name || !Number.isInteger(episodeNumber) || episodeNumber < 1 || episodeNumber > 100000 ||
          !Number.isFinite(duration) || duration < 60) return [];
      return [{ name, duration, title: header.parentTitle.trim(), episode: { season: header.seasonNumber, number: episodeNumber } }];
    });
  }

  // A named series has its own search path, independent of the current channel selection.
  async function fetchSeries({ series, season }) {
    await cached;
    const results = await search(series);
    const matches = new Map();
    for (const item of results) {
      if (item?.entityType !== 'TV Show' || exact(item.displayTitle || item.title) !== exact(series)) continue;
      const link = seasonUrl(item.link?.url);
      if (!link) return [];
      matches.set(link.pathname, link);
    }
    if (matches.size !== 1) return [];
    const first = await getPage([...matches.values()][0]);
    const episodes = seasonEpisodes(first);
    if (!episodes.length || exact(episodes[0].title) !== exact(series)) return [];
    const current = episodes[0].episode.season;
    if (current === season) return episodes;
    const links = Object.values(first?.atf?.state?.seasons ?? {}).flat()
      .filter((item) => item?.sequenceNumber !== current && (season === undefined || item?.sequenceNumber === season));
    if (links.length > 4 || (season !== undefined && links.length !== 1)) return [];
    const items = season === undefined ? episodes : [];
    for (const entry of links) {
      const url = seasonUrl(entry?.seasonLink);
      if (!url || !Number.isInteger(entry.sequenceNumber)) return [];
      const more = seasonEpisodes(await getPage(url));
      if (!more.length || more[0].episode.season !== entry.sequenceNumber || exact(more[0].title) !== exact(series) ||
          items.length + more.length > maxEpisodes) return [];
      items.push(...more);
    }
    return items;
  }

  const seriesKey = ({ series, season }) => JSON.stringify([exact(series), season]);
  function prefetchSeries(query) {
    const key = seriesKey(query);
    const entry = named.get(key);
    if (entry?.pending || entry?.expires > clock()) return entry.pending;
    if (activeSeries >= 2 || limitedUntil > clock()) return;
    activeSeries++;
    named.delete(key);
    if (named.size >= 32) {
      for (const [key, value] of named) {
        if (value.pending) continue;
        named.delete(key);
        break;
      }
    }
    const pending = fetchSeries(query).catch((error) => {
      logger.log('debug', 'catalog.series_search_unavailable', errorFields(error));
    }).then((items) => {
      activeSeries--;
      named.set(key, { items, expires: clock() + (items ? episodeRefreshInterval : 60000) });
    });
    named.set(key, { pending });
    return pending;
  }

  function needsRefresh(query) {
    const now = clock();
    if (now < refreshAt) return false;
    if (now >= expires || retryDelay) return true;
    if (!query) return false;
    return refreshedAt === undefined || (now - refreshedAt >= episodeRefreshInterval && !matchEpisode(query));
  }

  function prefetch(query) {
    if (query?.series && query.series.length <= 200 && exact(query.series)) return prefetchSeries(query);
    if (loading || !needsRefresh(query)) return loading;
    loading = (async () => {
      await cached;
      if (!needsRefresh(query)) return;
      const page = await channelPage();
      const seasons = new Map();
      for (const shelf of page?.containers ?? []) {
        if (!shelves.has(exact(shelf?.title))) continue;
        const paths = new Set();
        for (const item of shelf.entities ?? []) {
          const url = item?.entityType === 'TV Show' && seasonUrl(item.link?.url);
          if (!url) continue;
          seasons.set(url.pathname, url.href);
          paths.add(url.pathname);
          if (paths.size > 40 || seasons.size > 50) throw new Error('Public Crunchyroll selection exceeds the season limit');
        }
      }
      if (!seasons.size) throw new Error('Public Crunchyroll selection unavailable');
      // Reuse successful pages on retry, but only publish a complete selection.
      for (const [path, entry] of partial) {
        if (!seasons.has(path) || entry.expires <= clock()) partial.delete(path);
      }
      const paths = [...seasons.keys()].filter((path) => !partial.has(path));
      for (let offset = 0; offset < paths.length; offset += 4) {
        await Promise.allSettled(paths.slice(offset, offset + 4).map(async (path) => {
          const items = seasonEpisodes(await getPage(seasons.get(path)));
          if (items.length) partial.set(path, { items, expires: clock() + lifetime });
        }));
        if ([...partial.values()].reduce((count, page) => count + page.items.length, 0) > maxEpisodes) {
          partial.clear();
          throw new Error('Public Crunchyroll selection exceeds the episode limit');
        }
        if (clock() < refreshAt) break;
      }
      if (partial.size !== seasons.size) return retrySelection(seasons.size);
      const pages = [...partial.values()];
      partial.clear();
      retryDelay = 0;
      refreshedAt = clock();
      episodes = pages.flatMap(({ items }) => items);
      expires = Math.min(...pages.map((page) => page.expires));
      await saveSelection({ at: expires - lifetime, episodes });
    })().catch((error) => {
      logger.log('debug', 'catalog.crunchyroll_preview_unavailable', errorFields(error));
      if (retryDelay || clock() < limitedUntil) return retrySelection();
      refreshAt = Math.max(refreshAt, clock() + 60 * 1000);
    }).finally(() => { loading = undefined; });
    return loading;
  }

  function matchEpisode({ episodeTitle, duration, series, season, number }, entries = episodes) {
    const name = exact(episodeTitle);
    if (!name || (!series && name.length < 15) || !Number.isFinite(duration)) return undefined;
    const matches = entries.filter((item) => item.name === name && Math.abs(item.duration - duration) <= 30 &&
      (!series || exact(series) === exact(item.title)) &&
      (season === undefined || item.episode.season === season) && (number === undefined || item.episode.number === number));
    if (matches.length !== 1) return undefined;
    return { title: matches[0].title, episode: matches[0].episode };
  }

  function lookup(query) {
    const entry = query.series && named.get(seriesKey(query));
    if (entry?.pending) return;
    if (entry?.expires > clock() && entry.items) return matchEpisode(query, entry.items);
    if (!retryDelay && clock() < expires && (!loading || refreshedAt !== undefined)) return matchEpisode(query);
  }

  // Requires account-local evidence or independent catalog verification.
  function retainedMatch(query) {
    const now = clock();
    const entry = query.series && named.get(seriesKey(query));
    if (entry?.pending || (entry?.expires > now && entry.items)) return;
    if (!retryDelay && now >= expires && now < expires - lifetime + verificationLifetime) {
      return matchEpisode(query);
    }
  }

  async function ensureReady(query) {
    await prefetch(query);
    if (clock() < limitedUntil) throw new CatalogRateLimitError(Math.max(refreshAt, limitedUntil));
    if (query?.series) {
      const entry = named.get(seriesKey(query));
      if (entry?.expires > clock() && entry.items) return;
      throw new Error('Public series search unavailable');
    }
    if (retryDelay) throw new CatalogIncompleteError(refreshAt);
    if (clock() >= expires) throw new Error('Public Crunchyroll selection unavailable');
  }

  async function verifies(media) {
    if (media.platform !== 'Crunchyroll' || !media.episode) return false;
    const query = { episodeTitle: media.episodeTitle, series: media.title, duration: media.duration,
      season: media.episode.season, number: media.episode.number };
    if (!lookup(query)) await prefetch(query);
    // A previous complete selection may corroborate a known native episode during an outage.
    // Matching by title alone remains limited to the six-hour lookup window.
    return Boolean(lookup(query) || (media.nativeEpisode && media.providerContentId && media.title &&
      media.episodeLookup && retainedMatch(query)));
  }

  return { cached, prefetch, lookup, verifies, ensureReady, retainedMatch, available: () => clock() < expires };
}

export class CatalogIncompleteError extends Error {
  constructor(retryAt) {
    super('Public Crunchyroll selection incomplete');
    this.retryAt = retryAt;
  }
}

export class CatalogRateLimitError extends Error {
  constructor(retryAt) {
    super('Public catalog rate limited');
    this.retryAt = retryAt;
  }
}

function cachedResolver(resolve, { clock = Date.now, lifetime = Infinity, cache = new Map(), keyFor = JSON.stringify, persist,
  limit = cacheLimit } = {}) {
  const active = new Map();
  return async (input) => {
    const key = keyFor(input);
    const cached = cache.get(key);
    if (cached?.expires > clock()) return cached.result;
    if (cached) cache.delete(key);
    if (active.has(key)) return active.get(key);
    const request = resolve(input).then(async (result) => {
      if (result && !(Array.isArray(result) && !result.length)) {
        if (cache.size >= limit) cache.delete(cache.keys().next().value);
        cache.set(key, { result, expires: clock() + lifetime });
        if (persist) await persist();
      }
      return result;
    }).finally(() => active.delete(key));
    active.set(key, request);
    return request;
  };
}

async function openMappingCache(file, clock, logger, lifetime, decode) {
  if (!file) return {};
  const saved = await loadJson(file, {}).catch((error) => {
    logger.log('warn', 'catalog.cache_read_failed', errorFields(error));
    return {};
  });
  const now = clock();
  const rows = saved && typeof saved === 'object' && !Array.isArray(saved) ? Object.entries(saved) : [];
  const cache = new Map();
  for (const [key, entry] of rows.slice(-cacheLimit)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(entry?.expires) ||
        entry.expires <= now || entry.expires > now + lifetime) continue;
    const result = decode(entry.result);
    if (result) cache.set(key, { result, expires: entry.expires });
  }
  let writing = Promise.resolve();
  let warned = false;
  return {
    cache,
    persist() {
      writing = writing.then(() => saveJson(file, Object.fromEntries([...cache].filter(([, entry]) => entry.expires > clock())))).catch((error) => {
        if (!warned) logger.log('warn', 'catalog.cache_write_failed', errorFields(error));
        warned = true;
      });
      return writing;
    },
  };
}

function seriesMappings(values) {
  if (!Array.isArray(values) || !values.length || values.length > 5 ||
      !values.every((item) => numericExternalId(item?.tmdb) && (imdbId(item?.imdb) || numericExternalId(item?.tvmaze)))) return;
  return values.map(({ imdb, tmdb, tvmaze: maze, tvdb }) => ({
    imdb: imdbId(imdb) ? imdb : undefined, tmdb, tvmaze: numericExternalId(maze) ? maze : undefined,
    tvdb: numericExternalId(tvdb) ? tvdb : undefined,
  }));
}

function identityMapping(result) {
  if (numericExternalId(result?.tmdb)) return { tmdb: result.tmdb, ...(numericExternalId(result.tvdb) &&
    { tvdb: result.tvdb, ...(result.anime === true && { anime: true }) }) };
}

function rememberIdentities(resolve, mapping, language, clock) {
  // Persist verified public identifiers only. Hash the playback context, including native ID and conflicting metadata.
  const remembered = cachedResolver(async (media) => identityMapping(await resolve(media)), {
    ...mapping, clock, lifetime: identityLifetime,
    keyFor: (media) => digest([1, language, media.platform, media.providerContentId, exact(media.title), media.year,
      media.episode?.season, media.episode?.number, episodeTitle(media), media.duration]),
  });
  return (media) => !media.unclassified && !media.episodeHint && !media.mediaKindUnknown && media.platform &&
    (media.episode || !(media.episodeLookup || media.nativeEpisode)) &&
    typeof media.providerContentId === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(media.providerContentId) &&
    Number.isFinite(media.duration) && media.duration >= 60 ? remembered(media) : resolve(media);
}

function plainText(value, limit) {
  if (typeof value !== 'string') return '';
  return value.slice(0, limit * 4).replace(/<[^<>]*>/g, ' ').replace(/&(?:amp|nbsp|quot|#39);/g, (entity) =>
    ({ '&amp;': '&', '&nbsp;': ' ', '&quot;': '"', '&#39;': "'" })[entity])
    .replace(/[<>]/g, '').replace(/\s+/gu, ' ').trim().slice(0, limit);
}

function genreNames(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.slice(0, 16).map((value) => plainText(value, 64)).filter(Boolean))];
}

function availableEpisodes(items, now, schedule = false) {
  const keyed = new Map();
  for (const { season, number, name, airdate, airstamp } of items) {
    if (!season) continue;
    const key = season + ':' + number;
    if (keyed.has(key)) return []; // Conflicting episode numbers cannot support a progress summary.
    const dateOnly = !airstamp;
    const stamp = dateOnly ? airdate : airstamp;
    const valid = typeof stamp === 'string' && (dateOnly ? /^\d{4}-\d\d-\d\d$/ :
      /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/).test(stamp);
    const at = valid ? Date.parse(stamp) : NaN;
    // Validate the source calendar date before applying an offset. Date.parse rolls February 31 into March.
    const date = valid && stamp.slice(0, 10);
    const dated = Number.isFinite(at) && new Date(date).toISOString().slice(0, 10) === date;
    keyed.set(key, { season, number, title: plainText(name, 200), available: dated && at <= now,
      ...(schedule && dated && { at, dateOnly }) });
  }
  return [...keyed.values()].sort((a, b) => a.season - b.season || a.number - b.number);
}

function claimValues(entity, property) {
  return (entity.claims?.[property] ?? []).filter(({ rank }) => rank !== 'deprecated').map(({ mainsnak }) => mainsnak?.datavalue?.value);
}

function uniqueClaim(entity, property, valid) {
  const values = [...new Set(claimValues(entity, property).filter(valid))];
  return values.length === 1 ? values[0] : undefined;
}

function createPublicResolver(fetcher, language, clock, wikidataContact, seriesCache, logger, crunchyrollPreview) {
  const localLanguage = language.split('-')[0];
  const languages = [...new Set([localLanguage, 'en'])];
  const aliasLanguages = [...new Set([...languages, 'ja', 'fr'])];
  const retryAt = new Map();
  const providers = {};
  const cacheOptions = { clock, lifetime: publicCacheLifetime };
  const defaultUserAgent = 'streamrr/0.1.0 (public catalog lookup)';
  const wikiUserAgent = wikidataContact ? `streamrr/0.1.0 (${wikidataContact})` : defaultUserAgent;
  async function get(origin, path, params) {
    const provider = origin === wikidata ? 'wikidata' : origin === cinemeta ? 'cinemeta' : 'tvmaze';
    const scheduled = retryAt.get(origin) ?? 0;
    if (scheduled > clock()) throw new CatalogRateLimitError(scheduled);
    const url = new URL(path, origin);
    url.search = new URLSearchParams(params);
    let response;
    try {
      response = await fetcher(url, { headers: { Accept: 'application/json', 'User-Agent': origin === wikidata ? wikiUserAgent : defaultUserAgent },
        redirect: 'manual', signal: AbortSignal.timeout(8000) });
    } catch (error) {
      providers[provider] = { at: clock(), state: 'unavailable' };
      throw error;
    }
    providers[provider] = { at: clock(), state: response.status === 429 ? 'limited' :
      response.ok || [301, 404].includes(response.status) ? 'ok' : 'unavailable' };
    logger.log('trace', 'catalog.provider_response', { provider, httpStatus: response.status });
    if (response.status === 429) {
      const now = clock();
      const retryAfter = response.headers.get('Retry-After') ?? '';
      const deadline = /^\d{1,8}$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
      const next = Number.isFinite(deadline) ? Math.max(now + 1000, deadline) : now + 60000;
      const resumeAt = Math.max(retryAt.get(origin) ?? 0, next);
      retryAt.set(origin, resumeAt);
      await response.body?.cancel();
      logger.log('warn', 'catalog.provider_rate_limited', { provider, retryAt: resumeAt });
      throw new CatalogRateLimitError(resumeAt);
    }
    return response;
  }
  async function json(origin, path, params) {
    const response = await get(origin, path, params);
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return;
      throw new Error('Public catalog unavailable');
    }
    return readJsonResponse(response, 8 * 1024 * 1024);
  }
  function invalidWikiResponse() {
    providers.wikidata = { at: clock(), state: 'unavailable' };
    throw new Error('Incomplete Wikidata response');
  }
  async function wiki(params) {
    const data = await json(wikidata, '/w/api.php', { ...params, format: 'json' });
    // The API also reports failures (including maxlag) in successful HTTP responses.
    if (!data || data.error || data.errors) invalidWikiResponse();
    return data;
  }

  const metadataCache = new Map();
  const metadataByImdb = cachedResolver(async ({ type, imdb }) => {
    if (!imdbId(imdb)) return;
    const { meta } = await json(cinemeta, '/meta/' + type + '/' + imdb + '.json') ?? {};
    if (meta?.type !== type || meta.imdb_id !== imdb || !validId(meta.moviedb_id)) return;
    const videos = type === 'series' && Array.isArray(meta.videos) ? meta.videos : [];
    if (videos.length > 10000) return;
    return { name: typeof meta.name === 'string' && meta.name.length <= 200 ? meta.name : undefined,
      tmdb: String(meta.moviedb_id), tvdb: validId(meta.tvdb_id) ? meta.tvdb_id : undefined,
      runtime: Number(/^(\d{1,4}) min$/.exec(meta.runtime)?.[1]) * 60, year: Number(meta.year),
      synopsis: plainText(meta.description, 1500), genres: genreNames(meta.genres),
      episodes: videos.filter((item) => Number.isInteger(item?.season) && validId(item.episode))
        .map(({ season, episode, released, title }) => [season, episode,
          typeof released === 'string' ? Date.parse(released) : NaN, plainText(title, 200)]) };
  }, { ...cacheOptions, cache: metadataCache, limit: 64 });

  function seriesMetadata(imdb, { season, number }) {
    const query = { type: 'series', imdb };
    const key = JSON.stringify(query);
    const saved = metadataCache.get(key);
    // Let newly released episodes refresh sooner than stable series metadata.
    if (saved && clock() - (saved.expires - publicCacheLifetime) >= episodeRefreshInterval &&
        !saved.result.episodes.some(([s, n]) => s === season && n === number)) metadataCache.delete(key);
    return metadataByImdb(query);
  }

  async function wikiEntities(ids, props = 'labels|aliases|claims') {
    const items = [...new Set(ids.filter((id) => typeof id === 'string' && /^Q[1-9]\d*$/.test(id)))];
    if (!items.length) return [];
    const data = await wiki({ action: 'wbgetentities', ids: items.join('|'), props, languages: aliasLanguages.join('|') });
    if (items.some((key) => !data.entities?.[key] || typeof data.entities[key] !== 'object' ||
        Object.hasOwn(data.entities[key], 'missing'))) invalidWikiResponse();
    return items.map((key) => data.entities[key]);
  }

  const localized = (values) => values?.[localLanguage]?.value || values?.en?.value;
  // Posters and details share only the public fields needed by both lookups.
  const identifiers = cachedResolver(async ({ property, id }) => {
    const hits = await wiki({ action: 'query', list: 'search', srnamespace: '0', srlimit: '3',
      srsearch: 'haswbstatement:' + property + '=' + id });
    if (hits?.continue || hits?.query?.search?.length !== 1) return;
    const [entity] = await wikiEntities([hits.query.search[0].title], 'descriptions|claims');
    if (!entity || uniqueClaim(entity, property, numericExternalId) !== id) return;
    return { imdb: uniqueClaim(entity, 'P345', imdbId), maze: uniqueClaim(entity, 'P8600', numericExternalId),
      synopsis: plainText(localized(entity.descriptions), 1500),
      genreIds: claimValues(entity, 'P136').map((genre) => genre?.id).slice(0, 12) };
  }, cacheOptions);

  function hasTitle(entity, title) {
    const labels = Object.values(entity.labels ?? {});
    const aliases = Object.values(entity.aliases ?? {}).flat();
    return [...labels, ...aliases].some(({ value }) => exact(value) === title) ||
      claimValues(entity, 'P1476').some((value) => aliasLanguages.includes(value?.language) && exact(value.text) === title);
  }

  async function localizedEpisodeTitle(id, title) {
    if (!validId(id)) return 'unknown';
    const results = await wiki({ action: 'query', list: 'search', srsearch: `haswbstatement:P11294=${id}`, srnamespace: '0', srlimit: '5' });
    if (results?.continue || !Array.isArray(results?.query?.search)) return 'conflict';
    const entities = await wikiEntities((results?.query?.search ?? []).map(({ title }) => title));
    const linked = entities.filter((entity) => claimValues(entity, 'P11294').includes(String(id)));
    if (!linked.length) return 'unknown';
    const [entity] = linked;
    if (linked.length !== 1 || claimValues(entity, 'P11294').some((value) => value !== String(id))) return 'conflict';
    if (hasTitle(entity, title)) return 'match';
    const hasLocalTitle = entity.labels?.[localLanguage]?.value || entity.aliases?.[localLanguage]?.length ||
      claimValues(entity, 'P1476').some((value) => value?.language === localLanguage && exact(value.text));
    return hasLocalTitle ? 'conflict' : 'unknown';
  }

  const lookupShow = cachedResolver(async (query) => {
    const lookup = await get(tvmaze, '/lookup/shows', query);
    await lookup.body?.cancel();
    // Only an explicit absence permits the TVDB fallback. Reject malformed redirects separately.
    if (lookup.status === 404) return null;
    if (lookup.status !== 301) throw new Error('TVmaze show lookup unavailable');
    const target = new URL(lookup.headers.get('Location') ?? '', tvmaze);
    if (target.origin !== tvmaze || !/^\/shows\/[1-9]\d*$/.test(target.pathname) || target.search || target.hash) return undefined;
    return target.pathname;
  }, cacheOptions);
  const tvmazePath = (imdb) => lookupShow({ imdb });

  const seriesInfo = cachedResolver(async (path) => {
    const show = await json(tvmaze, path);
    if (!show) return;
    return { year: Number(show.premiered?.slice(0, 4)), imdb: show.externals?.imdb, tvdb: String(show.externals?.thetvdb),
      anime: path === '/shows/' + show.id && show.type === 'Animation' && Array.isArray(show.genres) && show.genres.includes('Anime') };
  }, cacheOptions);
  const premiereYear = async (path) => (await seriesInfo(path))?.year;

  const episodeCache = new Map();
  const scheduleLifetime = 6 * 3600000;
  const episodeList = cachedResolver(async (path) => {
    const response = await get(tvmaze, `${path}/episodes`, { specials: '1' });
    if (response.status === 404) {
      await response.body?.cancel();
      return [];
    }
    const items = JSON.parse((await readResponseBytes(response, 4 * 1024 * 1024)).toString('utf8'));
    if (!Array.isArray(items) || items.length > 10000) return [];
    return items.filter((item) => Number.isInteger(item?.season) && item.season >= 0 && item.season <= 1000 &&
      Number.isInteger(item.number) && item.number > 0 && item.number <= 100000 && typeof item.name === 'string' &&
      (!item.type || item.type === 'regular'))
      .map(({ id, season, number, name, runtime, airstamp, airdate }) => ({ id, season, number, name, runtime, airstamp, airdate }));
  }, { ...cacheOptions, cache: episodeCache, keyFor: (path) => path, lifetime: scheduleLifetime, limit: 96 });

  function playbackEpisodes(path, title, { season, number }) {
    // A schedule can predate today's release. Refresh on a miss without polling on each player signal.
    const saved = episodeCache.get(path);
    if (saved && clock() - (saved.expires - scheduleLifetime) >= episodeRefreshInterval &&
        !saved.result.some((item) => exact(item.name) === title && (season === undefined || item.season === season) &&
          (number === undefined || item.number === number))) episodeCache.delete(path);
    return episodeList(path);
  }

  const getDisneyEpisode = cachedResolver((media) => disneyEpisode(fetcher, media, language.split('-')[1]), {
    ...cacheOptions, keyFor: ({ disneyContentId, episode }) => JSON.stringify([disneyContentId, episode.season, episode.number]),
  });

  async function verifyBroadcastSlot(series, path, media, item, imdbPath) {
    const slot = item.runtime * 60;
    if (!validId(item.id) || (item.type && item.type !== 'regular') || !Number.isFinite(slot) ||
        media.duration >= slot || slot - media.duration > Math.min(20 * 60, slot / 3)) return false;
    // Some TVmaze shows have a TVDB reference but no IMDb reference. Never override a conflicting lookup.
    if (imdbPath !== null && imdbPath !== path) return false;
    if (await lookupShow({ thetvdb: series.tvdb }) !== path) return false;
    const data = await seriesMetadata(series.imdb, media.episode);
    const { season, number } = media.episode;
    return Boolean(data && data.tmdb === series.tmdb && String(data.tvdb) === series.tvdb &&
      (!media.year || !data.year || data.year === media.year) &&
      Math.abs(data.runtime - media.duration) <= Math.min(180, data.runtime * 0.1) &&
      data.episodes.filter(([s, n]) => s === season && n === number).length === 1);
  }

  // A schedule can lag behind a release. Only an explicit 404 permits a second source.
  async function verifyMissingEpisode(series, path, media, title) {
    if (!series?.tvdb || !series.imdb || !media.episode.season ||
        await tvmazePath(series.imdb) !== path || await lookupShow({ thetvdb: series.tvdb }) !== path) return false;
    const data = await seriesMetadata(series.imdb, media.episode);
    if (!data || data.tmdb !== series.tmdb || String(data.tvdb) !== series.tvdb ||
        (media.year && data.year !== media.year) || !durationMatches(data.runtime, media.duration) ||
        Math.abs(data.runtime - media.duration) > Math.min(180, data.runtime * 0.05)) return false;
    const episodes = data.episodes.filter(([s, n]) => s === media.episode.season && n === media.episode.number);
    if (episodes.length !== 1) return false;
    const [, , released, name] = episodes[0];
    return released <= clock() && (!title || exact(name) === title);
  }

  async function verifyEpisodePath(path, media, title, { series, corroboratingImdb, original } = {}) {
    if (media.year && await premiereYear(path) !== media.year) return false;
    const { season, number } = media.episode;
    const item = await json(tvmaze, `${path}/episodebynumber`, { season, number });
    if (item === undefined) return verifyMissingEpisode(series, path, media, title);
    const runtime = Number(item?.runtime) * 60;
    if (item?.season !== season || item.number !== number) return false;
    const anime = series?.imdb && media.platform === 'Crunchyroll' && crunchyrollPreview && validId(item.id);
    const canCheckSlot = series?.tvdb && series.imdb && media.providerContentId && title;
    const exactTitle = title && exact(item.name) === title;
    const matchesRuntime = durationMatches(runtime, media.duration);
    if (anime || (canCheckSlot && exactTitle && !matchesRuntime)) {
      const imdbPath = await tvmazePath(series.imdb);
      const verified = anime && (imdbPath === path || (imdbPath === null && canCheckSlot)) &&
        await crunchyrollPreview.verifies(media);
      if (verified && imdbPath === path) return true;
      if (canCheckSlot && (verified || (exactTitle && !matchesRuntime)) &&
          await verifyBroadcastSlot(series, path, media, item, imdbPath)) return true;
    }
    if (original || !matchesRuntime) {
      if (media.platform !== 'Disney+' || !corroboratingImdb || !disneyContentIdPattern.test(media.disneyContentId ?? '') ||
          typeof item.name !== 'string' || await tvmazePath(corroboratingImdb) !== path) return false;
      const provider = original || await getDisneyEpisode(media);
      if (!provider || exact(provider.episodeTitle) !== exact(item.name)) return false;
      const show = await json(tvmaze, path);
      return exact(provider.title) === exact(show?.name);
    }
    if (!title) {
      return Boolean(corroboratingImdb && Math.abs(runtime - media.duration) <= Math.min(180, runtime * 0.05) &&
        await tvmazePath(corroboratingImdb) === path);
    }
    if (exactTitle) return true;
    const localized = await localizedEpisodeTitle(item.id, title);
    if (localized === 'match') return true;
    if (localized !== 'unknown' || !corroboratingImdb || !validId(item.id) ||
        Math.abs(runtime - media.duration) > Math.min(180, runtime * 0.07)) return false;
    const confirmed = await tvmazePath(corroboratingImdb) === path;
    if (confirmed) logger.log('debug', 'catalog.localized_episode_confirmed_by_identifiers', { season, episode: number });
    return confirmed;
  }

  async function verifyEpisode(candidate, media, uniqueSeries) {
    const title = episodeTitle(media);
    const direct = candidate.tvmaze && `/shows/${candidate.tvmaze}`;
    // A native episode identity can distinguish remakes even when both schedules use the same time slot.
    if (!uniqueSeries && media.platform === 'Disney+' && disneyContentIdPattern.test(media.disneyContentId ?? '')) {
      const original = await getDisneyEpisode(media);
      if (original) return Boolean(direct && candidate.imdb &&
        await verifyEpisodePath(direct, media, title, { corroboratingImdb: candidate.imdb, original }));
    }
    const corroboratingImdb = uniqueSeries && (localLanguage !== 'en' || !title) ? candidate.imdb : undefined;
    if (direct && await verifyEpisodePath(direct, media, title, { series: uniqueSeries ? candidate : undefined, corroboratingImdb })) return true;
    const path = candidate.imdb && await tvmazePath(candidate.imdb);
    return Boolean(path && path !== direct && await verifyEpisodePath(path, media, title));
  }

  // An unqualified anime number can count regular episodes across seasons. Require
  // independent show identifiers and a matching title and runtime before converting it.
  async function absoluteEpisode(media, candidates) {
    const hint = media.episodeHint;
    if (media.platform !== 'Crunchyroll' || hint?.season !== undefined || !validId(hint?.number) ||
        hint.number > 10000 || candidates.length !== 1) return;
    const title = episodeTitle(media);
    if (!title || /^(?:(?:episode|épisode|ep|e)\s*)?\d+$/.test(title)) return;
    const [candidate] = candidates;
    if (!candidate.tvmaze || !candidate.imdb || !candidate.tvdb) return;
    const path = '/shows/' + candidate.tvmaze;
    if (await tvmazePath(candidate.imdb) !== path || (media.year && await premiereYear(path) !== media.year)) return;
    const entries = (await playbackEpisodes(path, title, hint)).filter(({ season }) => season > 0)
      .sort((a, b) => a.season - b.season || a.number - b.number);
    const target = entries[hint.number - 1];
    if (!target || target.season < 2 || !validId(target.id) ||
        !durationMatches(target.runtime * 60, media.duration)) return;
    for (const [index, item] of entries.entries()) {
      const previous = entries[index - 1] ?? { season: 0, number: 0 };
      if (!(item.season === previous.season + 1 && item.number === 1 ||
          item.season === previous.season && item.number === previous.number + 1)) return;
      if (item !== target && (item.id === target.id || exact(item.name) === title)) return;
      // Another season may contain a genuine regular episode with this number.
      if (item.number === hint.number) return;
    }
    if (exact(target.name) !== title && await localizedEpisodeTitle(target.id, title) !== 'match') return;
    return { title: media.title, tmdb: candidate.tmdb, tvdb: candidate.tvdb, absoluteNumber: hint.number,
      episodeTitle: media.episodeTitle, episode: { season: target.season, number: target.number } };
  }

  async function findEpisodeFromHints(media, candidates) {
    const { season, number } = media.episodeHint;
    if (season !== undefined && number !== undefined) {
      const episode = { season, number };
      const matches = new Set();
      for (const candidate of candidates) {
        if (await verifyEpisode(candidate, { ...media, episode }, candidates.length === 1)) {
          matches.add(candidate.tmdb);
        }
        if (matches.size > 1) return;
      }
      if (matches.size === 1) return { tmdb: [...matches][0], episode };
      return;
    }
    const title = episodeTitle(media);
    if (!title || /^(?:(?:episode|ep|e)\s*)?\d+$/.test(title)) return;
    const matches = new Map();
    for (const candidate of candidates) {
      const path = candidate.tvmaze ? `/shows/${candidate.tvmaze}` : candidate.imdb && await tvmazePath(candidate.imdb);
      if (!path || (media.year && await premiereYear(path) !== media.year)) continue;
      for (const item of await playbackEpisodes(path, title, media.episodeHint)) {
        if ((season !== undefined && season !== item.season) || (number !== undefined && number !== item.number) ||
            exact(item.name) !== title || !durationMatches(item.runtime * 60, media.duration)) continue;
        const episode = { season: item.season, number: item.number };
        matches.set(JSON.stringify([candidate.tmdb, episode]), { tmdb: candidate.tmdb, episode, episodeTitle: item.name });
        if (matches.size > 1) return;
      }
    }
    return matches.values().next().value;
  }

  async function findTitleEntities(name) {
    const title = exact(name);
    if (!title) return [];
    const searchLanguages = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(name) ? aliasLanguages : languages;
    const searches = await Promise.allSettled(searchLanguages.map((lang) => wiki({ action: 'wbsearchentities', search: name,
      language: lang, type: 'item', limit: '12' })));
    const failed = searches.filter(({ status }) => status === 'rejected');
    if (failed.length) {
      const resumeAt = Math.max(0, ...failed.map(({ reason }) => reason instanceof CatalogRateLimitError ? reason.retryAt : 0));
      if (resumeAt) throw new CatalogRateLimitError(resumeAt);
      throw failed[0].reason;
    }
    if (searches.some(({ value }) => !Array.isArray(value.search) ||
        value.search.some((item) => !/^Q[1-9]\d*$/.test(item?.id)))) invalidWikiResponse();
    const entities = await wikiEntities(searches.flatMap(({ value }) => value.search.map(({ id }) => id)));
    return entities.filter((entity) => hasTitle(entity, title));
  }

  function candidatesWithId(candidates, property, maxCandidates = 5) {
    const mappedCandidates = candidates.flatMap((entity) => {
      const tmdb = uniqueClaim(entity, property, numericExternalId);
      return tmdb ? [{ entity, tmdb }] : [];
    });
    return mappedCandidates.length <= maxCandidates ? mappedCandidates : [];
  }

  const findSeries = cachedResolver(async (title) => {
    const entities = (await findTitleEntities(title)).filter((entity) => claimValues(entity, 'P4983').some(numericExternalId));
    if (!entities.length) return;
    const candidates = candidatesWithId(entities, 'P4983');
    const mapped = candidates.flatMap(({ entity, tmdb }) => {
      const imdb = uniqueClaim(entity, 'P345', imdbId);
      const maze = uniqueClaim(entity, 'P8600', numericExternalId);
      const tvdb = uniqueClaim(entity, 'P4835', numericExternalId);
      return imdb || maze ? [{ tmdb, imdb, tvmaze: maze, tvdb }] : [];
    });
    // Missing references or too many candidates cannot establish uniqueness. Only
    // an actual absence of series claims (undefined) permits an alternate catalog.
    return mapped.length === entities.length ? mapped : [];
  }, { ...cacheOptions, ...seriesCache });

  const seriesRun = cachedResolver(async ({ title, tmdb }) => {
    const matches = (await findSeries(title) ?? []).filter((item) => item.tmdb === tmdb);
    if (matches.length !== 1) return { status: 'unknown' };
    const [match] = matches;
    const path = match.tvmaze ? '/shows/' + match.tvmaze : match.imdb && await tvmazePath(match.imdb);
    if (!path) return { status: 'unknown' };
    const show = await json(tvmaze, path);
    if (path !== '/shows/' + show?.id) return { status: 'unknown' };
    if (show.status !== 'Ended') return { status: show.status === 'Running' ? 'running' : 'unknown' };
    // Omit specials. An incomplete list cannot establish a full series.
    const entries = await json(tvmaze, path + '/episodes');
    if (!Array.isArray(entries) || !entries.length || entries.some(({ season, number }) =>
      !Number.isSafeInteger(season) || season < 1 || !Number.isSafeInteger(number) || number < 1)) return { status: 'unknown' };
    const episodes = new Set(entries.map(({ season, number }) => season + ':' + number));
    if (episodes.size !== entries.length || entries.some(({ season, number }) =>
      number > 1 && !episodes.has(season + ':' + (number - 1)) || season > 1 && !episodes.has((season - 1) + ':1'))) {
      return { status: 'unknown' };
    }
    return { status: 'ended', episodes: [...episodes] };
  }, cacheOptions);

  async function tvdbForSeries(title, tmdb, watch) {
    const candidates = await findSeries(title);
    const matches = (candidates ?? []).filter((item) => item.tmdb === tmdb);
    if (matches.length === 1 && matches[0].tvdb) return matches[0].tvdb;
    if (candidates !== undefined && matches.length !== 1) return;
    if (watch?.platform === 'Crunchyroll' && watch.episode && numericExternalId(tmdb)) {
      const verified = await matchNewAnime({ title, episode: watch.episode, duration: watch.duration }, matches[0] ?? { tmdb });
      return verified?.tvdb;
    }
  }

  // Newly released anime can appear in the provider and TVmaze catalogs before Wikidata indexes the series.
  async function matchNewAnime(media, known) {
    // A saved TMDB identity must match independently, even after the provider preview expires.
    if (!known && !await crunchyrollPreview?.verifies(media)) return;
    const results = await json(tvmaze, '/search/shows', { q: media.title });
    if (!Array.isArray(results)) return;
    const matches = results.filter((item) => item?.show?.type === 'Animation' && exact(item.show.name) === exact(media.title));
    if (matches.length !== 1) return;
    const { id, externals, premiered } = matches[0].show;
    if (!validId(id) || !validId(externals?.thetvdb) || !imdbId(externals.imdb)) return;
    if ((known?.imdb && known.imdb !== externals.imdb) || (known?.tvmaze && known.tvmaze !== String(id))) return;
    const data = await seriesMetadata(externals.imdb, media.episode);
    if (!data || (known && data.tmdb !== known.tmdb) ||
        data.tvdb !== externals.thetvdb || exact(data.name) !== exact(media.title) ||
        !durationMatches(data.runtime, media.duration)) return;
    if (media.year && (typeof premiered !== 'string' || Number(premiered.slice(0, 4)) !== media.year ||
        (data.year && data.year !== media.year))) return;
    const { season, number } = media.episode;
    if (data.episodes.filter(([s, n]) => s === season && n === number).length !== 1) return;
    const item = await json(tvmaze, '/shows/' + id + '/episodebynumber', { season, number });
    if (item?.season === season && item?.number === number && validId(item?.id)) {
      return { tmdb: data.tmdb, tvdb: String(data.tvdb) };
    }
  }

  // Only cache numbered episodes. A title can stop being unique when the selection changes.
  async function resolve(media) {
    if (!media.episode && (media.episodeLookup || media.nativeEpisode)) {
      if (media.platform !== 'Crunchyroll' || !media.episodeLookup) return;
      const query = media.episodeLookup;
      const canVerify = media.nativeEpisode && media.providerContentId && crunchyrollPreview?.retainedMatch;
      if (canVerify) {
        // The first observation can arrive before the on-disk selection or its refresh has loaded.
        await crunchyrollPreview.prefetch(query);
      }
      const known = crunchyrollPreview?.lookup?.(query);
      const candidate = known || (canVerify && crunchyrollPreview.retainedMatch(query));
      if (!candidate?.episode) {
        if (query.series && query.episodeTitle && query.number === undefined) {
          const match = await resolveIdentity({ ...media, title: query.series, episodeTitle: query.episodeTitle,
            episodeHint: { season: query.season } });
          return match && { ...match, title: query.series };
        }
        if (query.season !== undefined || !validId(query.number)) return;
        const preview = crunchyrollPreview?.lookup?.({ ...query, number: undefined });
        const title = preview?.title || query.series;
        if (!title || !query.episodeTitle) return;
        const result = await absoluteEpisode({ ...media, title, episodeTitle: query.episodeTitle,
          episodeHint: { number: query.number } }, await findSeries(title) ?? []);
        if (preview && (result?.episode.season !== preview.episode.season || result.episode.number !== preview.episode.number)) return;
        return result;
      }
      const details = { ...candidate, episodeTitle: query.episodeTitle };
      const result = await resolveIdentity({ ...media, ...details, unclassified: false });
      if (!known) {
        // A retained title is only a lead. Require both series IDs and reject a changed selection.
        if (!result?.tmdb || !result.tvdb) return;
        const current = crunchyrollPreview.lookup(query) ?? crunchyrollPreview.retainedMatch(query);
        if (current?.title !== candidate.title || current.episode.season !== candidate.episode.season ||
            current.episode.number !== candidate.episode.number) return;
      }
      return result && { ...details, ...result };
    }
    return resolveIdentity(media);
  }

  const resolveIdentity = cachedResolver(async (media) => {
    const matches = new Set();
    let tvdb;
    if (media.episodeHint && !media.episode) {
      const candidates = await findSeries(media.title) ?? [];
      const match = await findEpisodeFromHints(media, candidates);
      if (!match) return absoluteEpisode(media, candidates);
      if (match && media.platform === 'Crunchyroll') {
        const tvdb = await tvdbForSeries(media.title, match.tmdb);
        if (tvdb) return { ...match, tvdb };
      }
      return match;
    }
    if (media.episode) {
      let candidates = await findSeries(media.title);
      if (!candidates && media.platform === 'Crunchyroll') return matchNewAnime(media);
      // A localized series title may only resolve to unrelated places or films.
      if (!candidates && media.platform === 'Disney+' && disneyContentIdPattern.test(media.disneyContentId ?? '')) {
        const original = await getDisneyEpisode(media);
        if (!original || exact(original.title) === exact(media.title)) return;
        candidates = await findSeries(original.title) ?? [];
        media = { ...media, ...original };
      }
      for (const candidate of candidates ?? []) {
        if (await verifyEpisode(candidate, media, candidates.length === 1)) {
          matches.add(candidate.tmdb);
          if (media.platform === 'Crunchyroll' && candidates.length === 1) tvdb = candidate.tvdb;
          else if (candidates.length === 1 && candidate.tvdb && candidate.imdb && candidate.tvmaze) {
            // SIMKL uses its anime numbering even when an episode came from a general streaming app.
            const info = await seriesInfo('/shows/' + candidate.tvmaze);
            if (info?.anime) {
              if (info.imdb !== candidate.imdb || info.tvdb !== candidate.tvdb) return;
              return { tmdb: candidate.tmdb, tvdb: candidate.tvdb, anime: true };
            }
          }
        }
        if (matches.size > 1) return undefined;
      }
    } else {
      const candidates = await findTitleEntities(media.title);
      if (media.mediaKindUnknown && candidates.some((entity) => claimValues(entity, 'P4983').some(numericExternalId))) return;
      const movies = candidatesWithId(candidates, 'P4947');
      for (const { entity, tmdb } of movies) {
        const sameYear = !media.year || claimValues(entity, 'P577').some(({ time } = {}) => Number(time?.match(/^\+(\d{4})-/)?.[1]) === media.year);
        const durations = claimValues(entity, 'P2047');
        const sameDuration = durations.some(({ amount, unit } = {}) => {
          const runtime = Number(amount) * runtimeUnits.get(unit?.split('/').at(-1));
          return durationMatches(runtime, media.duration) &&
            (!media.mediaKindUnknown || Math.abs(runtime - media.duration) <= Math.min(180, runtime * 0.05));
        });
        if (sameYear && sameDuration) matches.add(tmdb);
        if (!durations.length && movies.length === 1 && sameYear) {
          const imdb = uniqueClaim(entity, 'P345', imdbId);
          const info = await metadataByImdb({ type: 'movie', imdb });
          if (info?.tmdb === tmdb && (!media.year || info.year === media.year) &&
              Math.abs(info.runtime - media.duration) <= Math.min(180, info.runtime * 0.05)) matches.add(tmdb);
        }
        if (matches.size > 1) return undefined;
      }
    }
    return matches.size === 1 ? { tmdb: [...matches][0], ...(tvdb && { tvdb }) } : undefined;
  }, cacheOptions);

  // Always verify the stored TMDB ID, even when two series have the same localized title.
  async function seriesIdentifiers(event) {
    const tmdb = event.ids.tmdb;
    if (seriesCache.cache) {
      const saved = seriesCache.cache.get(seriesCache.keyFor(event.title));
      const match = saved?.expires > clock() && saved.result.find((candidate) => candidate.tmdb === tmdb);
      if (match) return { imdb: match.imdb, maze: match.tvmaze };
    }
    return await identifiers({ property: 'P4983', id: tmdb }) ?? {};
  }

  async function scheduleSnapshot(event) {
    if (!numericExternalId(event.ids?.tmdb)) return { episodes: [] };
    const { imdb, maze } = await seriesIdentifiers(event);
    const path = maze ? '/shows/' + maze : imdb && await tvmazePath(imdb);
    if (!path) return { episodes: [] };
    const episodes = availableEpisodes(await episodeList(path), clock(), true);
    return { episodes, expires: episodeCache.get(path)?.expires };
  }

  const showDetails = cachedResolver(async (path) => {
    const show = await json(tvmaze, path);
    if (path !== '/shows/' + show?.id) return;
    const image = show.image?.medium;
    return { synopsis: plainText(show.summary, 1500), genres: genreNames(show.genres), path,
      image: typeof image === 'string' && image.length <= 512 ? image : undefined,
      status: show.status === 'Ended' ? 'ended' : show.status === 'Running' ? 'running' : 'unknown' };
  }, { ...cacheOptions, limit: 96 });

  async function summary(event) {
    if (!event.episode) {
      const entity = await identifiers({ property: 'P4947', id: event.ids.tmdb });
      if (!entity) return;
      const movie = await metadataByImdb({ type: 'movie', imdb: entity.imdb })
        .catch((error) => logger.log('debug', 'catalog.movie_details_unavailable', errorFields(error)));
      if (movie?.tmdb === event.ids.tmdb && movie.synopsis) return movie;
      const values = await wikiEntities(entity.genreIds, 'labels');
      return { synopsis: entity.synopsis, genres: genreNames(values.map((value) => localized(value.labels))) };
    }
    const { imdb, maze } = await seriesIdentifiers(event);
    const path = maze ? '/shows/' + maze : imdb && await tvmazePath(imdb);
    if (!path) return;
    return showDetails(path);
  }

  async function posterUrl(event) {
    const { imdb, maze } = event.episode ? await seriesIdentifiers(event) :
      await identifiers({ property: 'P4947', id: event.ids.tmdb }) ?? {};
    if (!imdb && maze) {
      const image = (await showDetails('/shows/' + maze))?.image;
      if (/^https:\/\/static\.tvmaze\.com\/uploads\/images\/medium_portrait\/\d+\/\d+\.jpg$/.test(image)) return image;
    }
    if (imdbId(imdb)) return 'https://images.metahub.space/poster/small/' + imdb + '/img';
  }
  return { public: resolve, tvdbForSeries, seriesRun, posterUrl, providers, summary, episodeList, scheduleSnapshot };
}

export async function openCatalog({ fetcher = fetch, clock = Date.now, wikidataContact = process.env.STREAMRR_WIKIDATA_CONTACT,
  seriesCacheFile, logger = silentLogger, crunchyrollPreview } = {}) {
  const language = process.env.STREAMRR_TMDB_LANGUAGE ?? 'fr-FR';
  if (!/^[a-z]{2}-[A-Z]{2}$/.test(language)) throw new Error('STREAMRR_TMDB_LANGUAGE must look like fr-FR');
  if (wikidataContact && (wikidataContact.length > 254 || !/^[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(wikidataContact))) {
    throw new Error('STREAMRR_WIKIDATA_CONTACT must be an email address');
  }
  const serverToken = await settingSecret('STREAMRR_TMDB_TOKEN');
  const seriesCache = await openMappingCache(seriesCacheFile, clock, logger, publicCacheLifetime, seriesMappings);
  seriesCache.keyFor = (title) => digest([2, language, title]);
  const identities = await openMappingCache(seriesCacheFile && seriesCacheFile + '.ids', clock, logger, identityLifetime, identityMapping);
  async function request(token, path, params) {
    const url = new URL(`/3/${path}`, 'https://api.themoviedb.org');
    url.search = new URLSearchParams({ ...params, language });
    return fetcher(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(8000) });
  }
  function resolver(token) {
    if (!token) return undefined;
    return createCatalogResolver(async (path, params) => {
      const response = await request(token, path, params);
      logger.log('trace', 'catalog.provider_response', { provider: 'tmdb', httpStatus: response.status });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error('TMDB catalogue unavailable');
      return readJsonResponse(response, 4 * 1024 * 1024);
    });
  }
  function validatedToken(value) {
    const token = typeof value === 'string' ? value.trim() : '';
    if (!/^[A-Za-z0-9_.-]{20,2048}$/.test(token)) throw new UserError(400, 'Saisis un jeton de lecture API TMDB valide.');
    return token;
  }
  async function testConnection(value = serverToken) {
    if (!value) throw new UserError(409, 'Ajoute un jeton TMDB avant de tester la connexion.');
    const response = await request(validatedToken(value), 'configuration');
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('TMDB configuration unavailable'), { status: response.status });
    }
    const data = await readJsonResponse(response, 128 * 1024);
    return typeof data?.images?.secure_base_url === 'string';
  }
  async function connect(value) {
    const token = validatedToken(value);
    const response = await request(token, 'configuration').catch(() => undefined);
    if (response?.status === 401 || response?.status === 403) throw new UserError(400, 'TMDB a refusé ce jeton.');
    if (!response?.ok) throw new UserError(502, 'TMDB est indisponible. Réessaie dans un instant.');
    return token;
  }
  const sources = createPublicResolver(fetcher, language, clock, wikidataContact, seriesCache, logger, crunchyrollPreview);
  const mediaKey = ({ event, token }) => digest([Boolean(event.episode), event.ids.tmdb, token]);
  const metadataCache = { clock, lifetime: publicCacheLifetime, limit: 96, keyFor: mediaKey };
  const tmdbDetails = cachedResolver(async ({ event, token }) => {
    const response = await request(token, (event.episode ? 'tv/' : 'movie/') + event.ids.tmdb, {});
    const data = await readJsonResponse(response, 1024 * 1024);
    if (String(data?.id) !== event.ids.tmdb || data.adult === true) return;
    const poster = data.poster_path;
    return { synopsis: plainText(data.overview, 1500),
      poster: typeof poster === 'string' && /^\/[a-zA-Z0-9_-]{1,200}\.jpg$/.test(poster) ? poster : undefined,
      genres: genreNames(Array.isArray(data.genres) ? data.genres.slice(0, 16).map((genre) => genre?.name) : []) };
  }, metadataCache);
  const summary = cachedResolver(async ({ event, token }) => {
    let fallback;
    try { fallback = await sources.summary(event); }
    catch (error) {
      if (error instanceof CatalogRateLimitError && !token) throw error;
      logger.log('debug', 'catalog.summary_unavailable', errorFields(error));
    }
    let localized;
    if (token) {
      try {
        localized = await tmdbDetails({ event, token });
      } catch (error) {
        logger.log('debug', 'catalog.localized_summary_unavailable', errorFields(error));
      }
    }
    if (!fallback && !localized) return;
    const genres = localized?.genres.length ? localized.genres : fallback?.genres ?? [];
    return { synopsis: localized?.synopsis || fallback?.synopsis || '',
      genres, status: fallback?.status ?? 'unknown', path: fallback?.path };
  }, metadataCache);

  function metadata(event, token) {
    if (!numericExternalId(event?.ids?.tmdb)) return;
    return summary({ event, token: token ?? serverToken });
  }

  async function details(event, token) {
    const info = await metadata(event, token);
    if (!info) return;
    const { path, ...result } = info;
    const items = path && await sources.episodeList(path).catch((error) =>
      logger.log('debug', 'catalog.episodes_unavailable', errorFields(error)));
    return { ...result, episodes: items ? availableEpisodes(items, clock()) : [] };
  }

  const genres = async (event, token) => (await metadata(event, token))?.genres ?? [];
  const pictures = new Map();
  const fetching = new Map();
  const lanes = [Promise.resolve(), Promise.resolve()];
  let lane = 0;
  async function download(event, token) {
    let url;
    if (token) {
      const data = await tmdbDetails({ event, token }).catch((error) =>
        logger.log('debug', 'catalog.localized_poster_unavailable', errorFields(error)));
      if (data?.poster) url = 'https://image.tmdb.org/t/p/w185' + data.poster;
    }
    url ??= await sources.posterUrl(event);
    if (!url) return;
    const target = new URL(url);
    const signal = AbortSignal.timeout(6000);
    let image = await fetcher(target, { redirect: 'manual', signal });
    if (image.status === 307 && target.origin === 'https://images.metahub.space') {
      // Only accept the provider's alternate origin with the very same verified IMDb path.
      const alternate = 'https://live.metahub.space' + target.pathname;
      await image.body?.cancel();
      if (image.headers.get('location') !== alternate) return;
      image = await fetcher(new URL(alternate), { redirect: 'error', signal });
    }
    const bytes = await readResponseBytes(image, 256 * 1024);
    const type = image.headers.get('content-type')?.split(';')[0];
    const jpeg = type === 'image/jpeg' && bytes.length >= 3 && bytes.readUIntBE(0, 3) === 0xffd8ff;
    const webp = type === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    if (jpeg || webp) return { type, bytes };
  }

  async function poster(event, token) {
    if (!numericExternalId(event?.ids?.tmdb)) return;
    const key = mediaKey({ event, token: token ?? serverToken });
    const cached = pictures.get(key);
    if (cached?.expires > clock()) return cached.picture;
    if (fetching.has(key)) return fetching.get(key);
    if (fetching.size >= 32) return;
    lane = (lane + 1) % lanes.length;
    const task = lanes[lane].then(() => download(event, token ?? serverToken)).catch((error) => {
      logger.log('debug', 'catalog.poster_unavailable', errorFields(error));
    }).then((picture) => {
      if (pictures.size >= 96) pictures.delete(pictures.keys().next().value);
      pictures.set(key, { picture, expires: clock() + (picture ? publicCacheLifetime : 600000) });
      return picture;
    }).finally(() => fetching.delete(key));
    lanes[lane] = task;
    fetching.set(key, task);
    return task;
  }
  return { connect, testConnection, resolver, shared: resolver(serverToken), scheduleSnapshot: sources.scheduleSnapshot,
    schedule: async (event) => (await sources.scheduleSnapshot(event)).episodes,
    public: rememberIdentities(sources.public, identities, language, clock),
    seriesRun: sources.seriesRun, tvdbForSeries: sources.tvdbForSeries, providers: sources.providers, poster, details, genres };
}

export function createCatalogResolver(request) {
  return cachedResolver(async (media) => {
    const type = media.episode ? 'tv' : 'movie';
    const data = await request(`search/${type}`, { query: media.title, include_adult: 'false' });
    if (data?.total_pages > 1 || !Array.isArray(data?.results)) return undefined;
    const title = exact(media.title);
    const candidates = data.results.filter((candidate) => validId(candidate.id) && !candidate.adult &&
      [candidate.name, candidate.original_name, candidate.title, candidate.original_title].some((name) => exact(name) === title) &&
      (!media.year || Number((candidate.first_air_date ?? candidate.release_date)?.slice(0, 4)) === media.year));
    if (!candidates.length || candidates.length > 5) return undefined;
    const matches = [];
    for (const candidate of candidates) {
      const episode = media.episode;
      const suffix = episode ? `/season/${episode.season}/episode/${episode.number}` : '';
      const detail = await request(`${type}/${candidate.id}${suffix}`);
      if (!detail) continue;
      if (!durationMatches(Number(detail.runtime) * 60, media.duration)) continue;
      if (episode) {
        if (detail.season_number !== episode.season || detail.episode_number !== episode.number) continue;
        if (!episodeTitle(media) || episodeTitle(media) !== exact(detail.name)) continue;
      }
      matches.push({ tmdb: String(candidate.id) });
    }
    return matches.length === 1 ? matches[0] : undefined;
  });
}

import { errorFields, silentLogger } from './logger.js';

const day = 86400000;
const limit = 64;
const key = (episode) => episode.season + ':' + episode.number;

function plan(row, episodes, now) {
  const seen = new Set(row.watchedEpisodes.split(','));
  const ordered = episodes.filter((episode) => episode.season > 0);
  const available = new Set(ordered.map(key));
  if (ordered.length !== available.size || ![...seen].every((id) => available.has(id))) return;
  const last = ordered.findLastIndex((episode) => seen.has(key(episode)));
  if (last < 0) return;
  const previous = ordered[last];
  const next = ordered[last + 1];
  const consecutive = next && (next.season === previous.season && next.number === previous.number + 1 ||
    next.season === previous.season + 1 && next.number === 1);
  // Keep the immediate successor and a bounded calendar. The public catalog owns the full episode list.
  const entries = ordered.filter((episode) => !seen.has(key(episode)) &&
    episode.at >= now - day && episode.at <= now + 90 * day).sort((a, b) => a.at - b.at);
  // A full season released today must not displace any future dates.
  const split = entries.findLastIndex((episode) => episode.at <= now) + 1;
  return { next: consecutive && next.at ? next : undefined, limited: entries.length - split > 100,
    upcoming: entries.slice(Math.max(0, split - 100), split + 100) };
}

function item(row, entry, hideSpoilers) {
  const { season, number, at, dateOnly } = entry;
  return { id: row.watchId, title: row.title, posterAvailable: true, episode: { season, number },
    at, dateOnly, ...(!hideSpoilers && entry.title && { episodeTitle: entry.title }) };
}

// Each account has one bounded, paced reader. A slow catalog never blocks watch delivery or alert checks.
export function openSeries(history, catalog, signal, logger = silentLogger,
  { hidden = () => false, isPrivate = () => false, clock = Date.now } = {}) {
  const plans = new Map();
  const queue = new Map();
  let busy = false;
  let cooldown = 0;
  let active;

  function eventFor(row) {
    return { id: row.watchId, title: row.title, ids: { tmdb: row.tmdb } };
  }

  function current() {
    if ((!catalog?.schedule && !catalog?.scheduleSnapshot) || signal?.aborted || isPrivate()) return { rows: [] };
    const { rows, more } = history.seriesPage(0, limit);
    return { rows: rows.filter((row) => !hidden(eventFor(row))), more };
  }

  function stale(row, now) {
    const saved = plans.get(row.tmdb);
    return !saved || saved.expires <= now || saved.row.title !== row.title ||
      saved.row.watchedEpisodes !== row.watchedEpisodes;
  }

  async function load(row) {
    const event = eventFor(row);
    try {
      if (signal?.aborted || isPrivate() || hidden(event)) return;
      // The queue can outlive a deletion. Recheck the cached aggregate before requesting a public listing.
      if (!history.seriesPage(0, limit).rows.some((entry) => entry.tmdb === row.tmdb && entry.watchId === row.watchId)) return;
      const { episodes, expires } = catalog.scheduleSnapshot ? await catalog.scheduleSnapshot(event) :
        { episodes: await catalog.schedule(event) };
      if (signal?.aborted || isPrivate() || hidden(event)) return;
      const now = clock();
      const data = episodes?.length ? plan(row, episodes, now) : undefined;
      const ttl = data ? 6 * 3600000 : 3600000;
      plans.set(row.tmdb, { data, row, expires: Math.min(expires ?? Infinity, now + ttl) });
    } catch (error) {
      if (signal?.aborted) return;
      const expires = error.retryAt ?? clock() + 10 * 60000;
      if (error.retryAt) cooldown = Math.max(cooldown, error.retryAt);
      logger.log('debug', 'series.schedule_unavailable', errorFields(error));
      plans.set(row.tmdb, { row, expires });
    }
  }

  function drain() {
    if (busy || !queue.size || signal?.aborted || clock() < cooldown) return;
    const [id, row] = queue.entries().next().value;
    queue.delete(id);
    busy = true;
    active = id;
    void load(row).finally(() => {
      active = undefined;
      setTimeout(() => {
        busy = false;
        drain();
      }, 1500).unref();
    });
  }

  function prepare(priority) {
    const { rows, more } = current();
    const now = clock();
    const included = new Set(rows.map((row) => row.tmdb));
    for (const id of plans.keys()) if (!included.has(id)) plans.delete(id);
    for (const id of queue.keys()) if (!included.has(id)) queue.delete(id);
    for (const row of rows) {
      if (stale(row, now)) plans.delete(row.tmdb);
      // Watching a single episode warms that series only. The calendar and opt-in
      // release checks request the remaining series independently.
      if (priority && row.tmdb !== priority && !queue.has(row.tmdb)) continue;
      if (row.tmdb !== active && !plans.has(row.tmdb)) queue.set(row.tmdb, row);
    }
    drain();
    return { rows, more };
  }

  function prefetch(event) {
    if (!event?.episode || !event.ids?.tmdb || signal?.aborted) return;
    try { if (!hidden(event)) prepare(event.ids.tmdb); }
    catch (error) { logger.log('debug', 'series.prefetch_unavailable', errorFields(error)); }
  }

  function read(hideSpoilers = false) {
    const { rows, more } = prepare();
    const now = clock();
    const continueWatching = [];
    const upcoming = [];
    let incomplete = Boolean(more);
    for (const row of rows) {
      const saved = plans.get(row.tmdb);
      if (!saved?.data) {
        if (saved) incomplete = true;
        continue;
      }
      const { next, upcoming: entries } = saved.data;
      if (saved.data.limited) incomplete = true;
      if (next && next.at <= now) continueWatching.push(item(row, next, hideSpoilers));
      for (const entry of entries) if (entry.at > now) upcoming.push(item(row, entry, hideSpoilers));
    }
    upcoming.sort((a, b) => a.at - b.at);
    return { continueWatching, upcoming: upcoming.slice(0, 100),
      loading: rows.some((row) => row.tmdb === active) || queue.size > 0 && now >= cooldown,
      incomplete: incomplete || upcoming.length > 100 || rows.length > 0 && now < cooldown, limited: Boolean(more) };
  }

  function refresh(previous = []) {
    const { rows } = prepare();
    const now = clock();
    const releases = new Map();
    // Keep an existing alert through catalog outages only while the series is followed and the episode is unseen.
    const followed = new Map(rows.map((row) => [row.tmdb, row]));
    const watched = new Map();
    for (const alert of previous) {
      if (alert.type !== 'release' || alert.closedAt || alert.at <= now - day) continue;
      const [, id, season, number] = alert.key.split(':');
      const row = followed.get(id);
      if (!row || plans.get(id)?.data) continue;
      if (!watched.has(id)) watched.set(id, new Set(row.watchedEpisodes.split(',')));
      const code = season + ':' + number;
      if (!watched.get(id).has(code)) releases.set(id + ':' + code, alert.at);
    }
    for (const row of rows) {
      for (const entry of plans.get(row.tmdb)?.data?.upcoming ?? []) {
        if (entry.at <= now && entry.at > now - day) {
          releases.set(row.tmdb + ':' + key(entry), entry.at);
        }
      }
    }
    return Array.from(releases, ([key, at]) => ({ key, at })).sort((a, b) => b.at - a.at).slice(0, 100);
  }

  return { prefetch, read, refresh };
}

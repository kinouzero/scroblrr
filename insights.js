import { UserError } from './storage.js';

const day = 86400000;
const mediaKey = (event) => (event.episode ? 'tv:' : 'movie:') + event.ids.tmdb;
const top = (entries) => [...entries.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 10);

export function annualSummary(rows, year, timeZone) {
  if (!/^(19|20|21)\d\d$/.test(year) || !timeZone || timeZone.length > 80) {
    throw new UserError(400, 'Année ou fuseau horaire invalide.');
  }
  let date, hour;
  try {
    date = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' });
    hour = new Intl.DateTimeFormat('fr-FR', { timeZone, hour: '2-digit', hourCycle: 'h23' });
  } catch { throw new UserError(400, 'Fuseau horaire invalide.'); }
  const totals = { year: Number(year), total: 0, seconds: 0, measured: 0, movies: 0, episodes: 0, classified: 0,
    hours: Array(24).fill(0), months: Array(12).fill(0) };
  const series = new Map();
  const genres = new Map();
  const missing = new Map();
  let expires = Infinity;
  for (const row of rows(Date.UTC(+year, 0) - day, Date.UTC(+year + 1, 0) + day)) {
    const local = date.format(row.watched);
    if (!local.startsWith(year + '-')) continue;
    totals.total++;
    totals.hours[Number.parseInt(hour.format(row.watched), 10)]++;
    totals.months[Number(local.slice(5, 7)) - 1]++;
    if (row.seconds != null) {
      totals.seconds += row.seconds;
      totals.measured++;
    }
    if (row.episode) {
      totals.episodes++;
      const key = row.tmdb || 'title:' + row.title.toLowerCase();
      const rank = series.get(key) ?? { name: row.title, count: 0, seconds: 0, watchId: row.id };
      rank.count++;
      rank.seconds += row.seconds ?? 0;
      series.set(key, rank);
    } else if (['movie', 'movies'].includes(row.type)) totals.movies++;
    if (row.genres) {
      expires = Math.min(expires, row.expires);
      const names = JSON.parse(row.genres);
      if (names.length) totals.classified++;
      for (const name of names) genres.set(name, { name, count: (genres.get(name)?.count ?? 0) + 1 });
    } else if (row.tmdb && missing.size < 12) {
      missing.set(row.key, row.id);
    }
  }
  return { summary: { ...totals, series: top(series), genres: top(genres) }, missing: [...missing.values()], expires };
}

export function openInsights(history, catalog, token, signal, logger) {
  let loading = false;
  let retryGenresAt = 0;
  function remember(event, values) {
    if (!event.ids?.tmdb || !Array.isArray(values)) return;
    const genres = [...new Set(values.filter((v) => typeof v === 'string' && v && v.length <= 80))].slice(0, 24);
    history.storeGenres(mediaKey(event), genres, Date.now() + (genres.length ? 30 * day : 6 * 3600000));
  }

  // Fetch only distinct titles from the requested year, serially, outside the request path.
  function enrich(ids) {
    if (!catalog?.genres || loading || !ids.length || signal?.aborted || Date.now() < retryGenresAt) return;
    loading = true;
    let index = 0;
    async function next() {
      const id = ids[index++];
      if (!id || signal?.aborted) { loading = false; return; }
      try {
        const event = history.get(id);
        if (event?.ids?.tmdb) {
          const genres = await catalog.genres(event, token());
          const current = history.get(id);
          if (current?.ids?.tmdb && mediaKey(event) === mediaKey(current)) remember(event, genres ?? []);
        }
      } catch (error) {
        logger.log('debug', 'catalog.genres_unavailable', { errorType: error.name });
        if (error.retryAt) {
          retryGenresAt = error.retryAt;
          loading = false;
          return;
        }
      }
      if (index < ids.length) setTimeout(next, 1500).unref();
      else loading = false;
    }
    void next();
  }

  function annual(year, timeZone) {
    const { summary, missing } = history.annual(year, timeZone);
    enrich(missing);
    return { ...summary, enriching: loading && missing.length > 0 };
  }

  async function details(id, targets) {
    const event = history.get(id);
    if (!event) throw new UserError(404, 'Visionnage introuvable.');
    let data;
    if (event.ids?.tmdb && catalog?.details) {
      try { data = await catalog.details(event, token()); }
      catch (error) { logger.log('debug', 'catalog.details_unavailable', { errorType: error.name }); }
    }
    const current = history.get(id);
    if (!current || current.title !== event.title || current.ids?.tmdb !== event.ids?.tmdb ||
        current.episode?.season !== event.episode?.season || current.episode?.number !== event.episode?.number) {
      throw new UserError(409, 'Le visionnage a changé.');
    }
    remember(event, data?.genres);
    const episodes = new Map();
    if (event.episode) {
      for (const { season, number, title, available } of data?.episodes ?? []) {
        episodes.set(season + ':' + number, { season, number, title, available: available !== false, watched: false });
      }
      const seen = event.ids?.tmdb ? history.episodes(event.ids.tmdb) : [event.episode];
      for (const { season, number } of seen) {
        const key = season + ':' + number;
        episodes.set(key, { ...episodes.get(key), season, number, available: true, watched: true });
      }
    }
    const seasons = new Map();
    let watchedCount = 0, totalCount = 0;
    for (const item of [...episodes.values()].sort((a, b) => a.season - b.season || a.number - b.number)) {
      if (!seasons.has(item.season)) seasons.set(item.season, { season: item.season, episodes: [] });
      seasons.get(item.season).episodes.push(item);
      if (item.available) totalCount++;
      if (item.watched) watchedCount++;
    }
    return { title: current.title, episode: current.episode, platform: current.platform, targets: targets(current),
      synopsis: data?.synopsis ?? '', genres: data?.genres ?? [], status: data?.status ?? 'unknown',
      completeCatalog: Boolean(data?.episodes?.length), seasons: [...seasons.values()], watchedCount, totalCount };
  }
  return { annual, details };
}

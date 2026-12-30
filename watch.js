import { platforms } from './media.js';
import { UserError } from './storage.js';

// Some TV apps send only a dated broadcast title, with a different label for each part.
const broadcastDate = / du (?:(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche) )?(?:(?:1er|0?[1-9]|[12]\d|3[01]) (?:janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre) |(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|1[0-2])\/)(?:19|20)\d{2}$/iu;
const broadcastPart = /(?:, *| [–—-] )(?:(?:première|deuxième|seconde|troisième|quatrième|\d{1,2}(?:re|ère|e|ème)) partie|partie \d{1,2}|l['’]émission|le replay)$/iu;

export function trackingTarget(media) {
  if (!media?.title) return;
  const series = media.episode || media.seriesTitle || media.episodeHint;
  if (!series && media.mediaKindUnknown && !media.tmdb) {
    const title = media.title.normalize('NFC').trim().replace(/\s+/gu, ' ');
    const edition = title.replace(broadcastDate, '');
    const show = edition.replace(broadcastPart, '').trim();
    if (show && edition !== title) return { kind: 'series', title: show };
  }
  if (!series && (media.nativeEpisode || media.canalLookup || (media.unclassified && !media.mediaKindUnknown))) return;
  const kind = series ? 'series' : media.mediaKindUnknown && !media.tmdb ? 'title' : 'movie';
  return { kind, title: media.title, ...(media.tmdb && { tmdb: String(media.tmdb) }) };
}

const titleKey = (title) => title.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

export function matchesTarget(rule, target) {
  if (!target || (target.kind !== rule.kind && target.kind !== 'title' && rule.kind !== 'title')) return false;
  if (rule.tmdb && target.tmdb) return rule.tmdb === target.tmdb;
  return titleKey(rule.title) === titleKey(target.title);
}

export function buildWatch(observation, destinations, allowUnidentified = false) {
  const { platform, episode, id, watchedAt } = observation;
  const title = typeof observation.title === 'string' && observation.title.trim();
  if (!title || title.length > 200 || !platforms.includes(platform) || typeof id !== 'string' ||
      !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(id)) {
    throw new UserError(400, 'Événement de visionnage invalide.');
  }
  if (episode !== undefined && (!episode || !Number.isInteger(episode.season) || episode.season < 0 || episode.season > 1000 ||
      !Number.isInteger(episode.number) || episode.number < 1 || episode.number > 100000)) {
    throw new UserError(400, 'Saison ou numéro d’épisode invalide.');
  }
  const tmdb = String(observation.tmdb ?? '');
  const tvdb = /^[1-9]\d{0,11}$/.test(String(observation.tvdb ?? '')) ? String(observation.tvdb) : undefined;
  const anime = episode && observation.anime === true && tvdb;
  if ((!allowUnidentified || tmdb) && !/^[1-9]\d{0,11}$/.test(tmdb)) throw new UserError(400, 'Identifiant TMDB requis.');
  const timestamp = typeof watchedAt === 'string' ? Date.parse(watchedAt) : NaN;
  if (typeof watchedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(watchedAt) ||
      !Number.isFinite(timestamp) || timestamp > Date.now() || new Date(timestamp).toISOString() !== (watchedAt.includes('.') ? watchedAt : watchedAt.replace(/Z$/, '.000Z'))) {
    throw new UserError(400, 'Horodatage UTC du visionnage invalide.');
  }
  const targets = Object.fromEntries(destinations.map((target) => [target, tmdb ? 'pending' : 'awaiting-id']));
  if (tmdb && episode && platform === 'Crunchyroll' && targets.simkl && !tvdb) targets.simkl = 'missing-id';
  return { id, platform, title, episode: episode && { season: episode.season, number: episode.number },
    watchedAt: new Date(timestamp).toISOString(), ids: tmdb ? { tmdb, ...(tvdb && { tvdb }) } : {},
    type: anime ? 'anime' : episode ? 'tv' : !tmdb && observation.unclassified ? 'unknown' : 'movies', targets };
}

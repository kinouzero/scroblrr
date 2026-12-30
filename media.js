export const platforms = ['Netflix', 'CANAL+', 'Disney+', 'Crunchyroll', 'Paramount+', 'Apple TV', 'Prime Video', 'Plex', 'Jellyfin', 'Emby', 'Kodi'];
export const destinations = ['simkl', 'floppy', 'yamtrack'];

export function historyPayload(item, episode, watchedAt) {
  const { id, type, animeMovie, title, year, ids } = item;
  const target = { ids: { ...ids, ...(id && { simkl: id }) }, title, year };
  if (watchedAt) target.watched_at = watchedAt;
  if (type === 'movies') return { movies: [target] };
  if (type === 'anime' && animeMovie) return { anime: [target] };
  if (!['tv', 'anime'].includes(type) || !Number.isSafeInteger(episode?.number) || episode.number <= 0 ||
      !Number.isSafeInteger(episode.season) || episode.season < 0) {
    throw new Error('Choisis un épisode précis.');
  }
  target.seasons = [{ number: episode.season, episodes: [{ number: episode.number }] }];
  return { [type === 'anime' ? 'anime' : 'shows']: [target] };
}

export function watchResult(result) {
  if (!result?.added || !result.not_found || !['movies', 'shows', 'episodes'].every(
    (key) => Number.isSafeInteger(result.added[key]) && result.added[key] >= 0,
  )) throw Object.assign(new Error('SIMKL a renvoyé un résultat inattendu. Vérifie ton historique.'), { code: 'invalid_tracker_response' });
  if (Object.values(result.not_found).some((list) => Array.isArray(list) && list.length)) {
    throw Object.assign(new Error('SIMKL n’a pas reconnu ce titre ou cet épisode.'), { code: 'tracker_media_not_found' });
  }
  return result.added.movies + result.added.shows + result.added.episodes > 0;
}

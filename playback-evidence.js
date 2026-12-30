const day = 86400000;
export const reviewWindow = 30 * day;
export const reviewLimit = 128;
const resumeWindow = 15 * 60000;
const duplicateWindow = 90000;
export const collectorLag = 120000;
// Arrival can lag observation. Keep evidence longer without widening the match itself.
export const finishRetention = duplicateWindow + collectorLag;

// An episode number, a display title, or the duration alone cannot identify a recording.
function sameVideo(a, b) {
  if (Math.abs(a.duration - b.duration) > 1 || a.episode?.season !== b.episode?.season ||
      a.episode?.number !== b.episode?.number) return false;
  if (a.tmdb && b.tmdb && a.tmdb !== b.tmdb) return false;
  if (a.platform === b.platform && a.providerContentId && b.providerContentId) {
    return a.providerContentId === b.providerContentId;
  }
  return Boolean(a.tmdb && a.tmdb === b.tmdb && !a.unclassified && !b.unclassified);
}

export function resumeOnReader(players, entity, owner, session) {
  const { sample, media } = session;
  if (!sample.playing || session.qualified || sample.position < Math.min(30, media.duration * 0.1) ||
      (!media.tmdb && !media.providerContentId)) return;
  let source, sourceEntity;
  for (const [other, player] of Object.entries(players)) {
    if (entity === other || player.owner !== owner) continue;
    const candidate = player.session;
    if (!candidate?.progress || candidate.qualified || candidate.observed < session.observed ||
        !sameVideo(media, candidate.media)) continue;
    const { at, position } = candidate.progress;
    // Transfer observed ranges only. The new reader must establish fresh, continuous progress.
    if (sample.at < at || sample.at - at > resumeWindow || Math.abs(position - sample.position) > 12 ||
        !candidate.ranges?.some(([from, to]) => to === position && to - from >= 10)) continue;
    if (!source || at > source.progress.at) {
      source = candidate;
      sourceEntity = other;
    }
  }
  if (source) return { sourceEntity, sourceId: source.id, session: { ...session, ranges: source.ranges, observed: source.observed } };
}

export function duplicateFinish(recent, item) {
  return recent.some((other) => other.owner === item.owner && (other.id === item.id ||
    (other.entity !== item.entity && Math.abs(other.at - item.at) <= duplicateWindow &&
      Math.max(other.startedAt, item.startedAt) < Math.min(other.at, item.at) && sameVideo(other.media, item.media))));
}

function keep(entries, item, limit) {
  let count = 0;
  return [item, ...entries].filter((entry) => entry.owner !== item.owner || ++count <= limit);
}

export function rememberFinish(recent, item) {
  const { owner, entity, id, startedAt, at, media } = item;
  const { tmdb, providerContentId, episode, platform, duration, unclassified } = media;
  if (!tmdb && !providerContentId) return recent;
  return keep(recent.filter((entry) => at - entry.at <= finishRetention),
    { owner, entity, id, startedAt, at, media: { tmdb, providerContentId, episode, platform, duration, unclassified } }, 32);
}

function comparable(a, b) {
  return a.owner === b.owner && a.media.platform === b.media.platform &&
    a.media.title === b.media.title && a.media.episode.season === b.media.episode.season &&
    !(a.media.tmdb && b.media.tmdb && a.media.tmdb !== b.media.tmdb) &&
    Math.abs(a.media.duration - b.media.duration) <= b.media.duration * 0.05;
}

// A merged range can include earlier passes. Validate both the current segment and the measured coverage.
export function hasContinuousTail(ranges, segmentStart, position, seconds) {
  const start = position - seconds;
  return segmentStart <= start && ranges?.some(([from, to]) => to >= position && from <= start);
}

export function creditsEvidence(session, reading, pollSeconds) {
  const last = session?.handoff ?? session?.sample;
  const media = session?.media;
  if (!media?.episode || !last?.playing || !last.movingAtCredits || session.qualified ||
      !Number.isFinite(reading.at) || reading.at < last.at || reading.at - last.at > pollSeconds * 1000 ||
      session.observed < Math.max(300, media.duration * 0.85) ||
      session.progress?.position !== last.position ||
      !hasContinuousTail(session.ranges, session.progress.from, last.position, 60)) return;
  const remaining = media.duration - last.position;
  if (remaining < 10) return;
  return { id: session.id, at: reading.at, media, remaining, observed: session.observed, startedAt: session.startedAt };
}

export function learnCredits(samples, item) {
  // A rewatch must not make one episode count as three independent observations.
  const others = samples.filter((entry) =>
    !comparable(entry, item) || entry.media.episode.number !== item.media.episode.number);
  const { platform, title, tmdb, duration, episode } = item.media;
  return keep(others, { owner: item.owner, at: item.at, remaining: item.remaining,
    media: { platform, title, tmdb, duration, episode } }, reviewLimit);
}

export function matchesCredits(samples, exit, pollSeconds) {
  const episodes = new Set();
  for (const entry of samples) {
    if (entry.media.episode.number === exit.media.episode.number || !comparable(entry, exit)) continue;
    if (Math.abs(entry.remaining - exit.remaining) > Math.min(15, pollSeconds)) continue;
    episodes.add(entry.media.episode.number);
    if (episodes.size >= 3) return true;
  }
  return false;
}

export function withoutWatch(entries, owner, id) {
  return entries?.filter((entry) => entry.owner !== owner || entry.id !== id);
}

export function addExit(exits, item) {
  return keep(withoutWatch(exits, item.owner, item.id), item, reviewLimit);
}

export function waitingFor(journal, owner, now) {
  const seen = new Set();
  const items = [];
  let blocked = 0;
  let oldestBlockedAt;
  function add(item, state, retryAt) {
    if (item.owner !== owner || seen.has(item.id)) return;
    const { id, at, media } = item;
    seen.add(id);
    const since = item.requestedAt ?? at;
    if (state !== 'unconfirmed' && now - since >= day) {
      blocked++;
      oldestBlockedAt = Math.min(oldestBlockedAt ?? since, since);
    }
    // The counters cover the whole queue. Only build the twenty most recent rows.
    if (items.length === 20 && at <= items.at(-1).at) return;
    const index = items.findIndex((entry) => entry.at < at);
    items.splice(index < 0 ? items.length : index, 0, {
      at, state, title: media.title, platform: media.platform, episode: media.episode,
      ...(retryAt > now && { retryAt }), ...(item.lookup && { reason: item.lookup }),
    });
    if (items.length > 20) items.pop();
  }
  for (const item of journal.pending) add(item, item.recorded ? 'identifying' : 'saving', item.next);
  for (const item of journal.reviews ?? []) add(item, 'review', item.next);
  for (const player of Object.values(journal.players)) {
    if (player.autoplay) add({ ...player.autoplay, owner: player.owner }, 'review');
  }
  for (const item of journal.creditExits ?? []) add(item, 'unconfirmed');
  return { count: seen.size, blocked, oldestBlockedAt, items };
}

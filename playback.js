import { createHash, randomUUID } from 'node:crypto';
import { canalContentId, CatalogIncompleteError, CatalogRateLimitError, disneyContentIdPattern, episodeRefreshInterval } from './catalog.js';
import { errorFields, silentLogger } from './logger.js';
import { loadJson, readJsonResponse, readResponseBytes, saveJson, settingSecret, UserError } from './storage.js';
import { platforms } from './media.js';
import { buildWatch, trackingTarget } from './watch.js';
import { openTimeline } from './timeline.js';
import { addExit, creditsEvidence, duplicateFinish, learnCredits, matchesCredits, rememberFinish, resumeOnReader,
  collectorLag, finishRetention, hasContinuousTail, reviewLimit, reviewWindow, waitingFor, withoutWatch } from './playback-evidence.js';

const streamingApps = new Map([
  ['netflix', 'Netflix'], ['com.netflix.netflix', 'Netflix'], ['com.netflix.ninja', 'Netflix'],
  ['canal+', 'CANAL+'], ['mycanal', 'CANAL+'], ['com.canalplus.canalplus', 'CANAL+'], ['com.canal.android.canal', 'CANAL+'],
  ['com.canalplusdistrib.mycanal.prod', 'CANAL+'],
  ['disney+', 'Disney+'], ['com.disney.disneyplus', 'Disney+'],
  ['crunchyroll', 'Crunchyroll'], ['com.crunchyroll.iphone', 'Crunchyroll'], ['com.crunchyroll.crunchyroid', 'Crunchyroll'],
  ['paramount+', 'Paramount+'], ['com.cbs.app', 'Paramount+'], ['com.cbs.ott', 'Paramount+'], ['com.cbs.ca', 'Paramount+'],
  ['prime video', 'Prime Video'], ['com.amazon.aiv.aivapp', 'Prime Video'], ['com.amazon.amazonvideo.livingroom', 'Prime Video'],
  ['apple tv', 'Apple TV'], ['apple tv+', 'Apple TV'], ['com.apple.tvwatchlist', 'Apple TV'], ['com.apple.atve.androidtv.appletv', 'Apple TV'],
  ['streamrr:plex', 'Plex'], ['streamrr:jellyfin', 'Jellyfin'], ['streamrr:emby', 'Emby'],
  ['streamrr:kodi', 'Kodi'],
]);
const boundedText = (value) => typeof value === 'string' ? value.trim().slice(0, 200) : '';
const platformKey = (value) => boundedText(value).toLowerCase();
const musicTypes = new Set(['music', 'audio', 'song', 'track', 'album']);
const musicApps = new Set([
  'spotify', 'com.spotify.client', 'com.spotify.music', 'apple music', 'com.apple.music', 'com.apple.tvmusic',
  'com.apple.android.music', 'youtube music', 'com.google.android.apps.youtube.music', 'deezer', 'deezer.android.app',
  'tidal', 'com.aspiro.tidal', 'amazon music', 'com.amazon.mp3',
]);
const numericId = (value) => /^[1-9]\d{0,11}$/.test(String(value ?? '')) ? String(value) : undefined;
const day = 24 * 60 * 60 * 1000;
const minimumCreditsCoverage = 85;
const autoplayLookupWindow = 2 * 60 * 1000;
const collectorTimeout = 25000;
const reviewDelay = (age) => age < day ? 10 * 60000 : 6 * 3600000;

const maxBufferedSnapshots = 16;
const maxPushPlayers = 32;
const haEntityPattern = /^media_player\.[a-z0-9_]+$/;
const localUsernamePattern = /^[a-z0-9][a-z0-9_.-]{2,63}$/;
const maxDiscoveredPlayers = 32;
const unavailableStates = new Set(['unknown', 'unavailable']);
const loggedStates = new Set(['playing', 'paused', 'buffering', 'idle', 'stopped', 'ended']);
const brandPatterns = new Map([
  ['apple', /\b(?:apple\s*tv|macbook|imac|mac\s*mini|iphone|ipad)/i],
  ['samsung', /\bsamsung\b/i], ['sony', /\b(?:sony|bravia)\b/i],
  ['lg', /\blg(?:electronics|webos)?\b/i], ['philips', /\bphilips\b/i],
  ['hisense', /\bhisense\b/i], ['tcl', /\btcl\b/i], ['panasonic', /\bpanasonic\b/i],
  ['sharp', /\bsharp\b/i], ['toshiba', /\btoshiba\b/i], ['xiaomi', /\b(?:xiaomi|mi\s*(?:box|tv))\b/i],
  ['nvidia', /\b(?:nvidia|shield\s*tv)\b/i], ['roku', /\broku\b/i],
  ['amazon', /\bfire\s*tv\b/i], ['google', /\b(?:chromecast|google\s*tv\s*streamer)\b/i],
]);
export const readerBrands = [...brandPatterns.keys()];

function catalogFailure(error) {
  if (error instanceof CatalogRateLimitError) return { lookup: 'rate-limited', retryAt: error.retryAt };
  if (error instanceof CatalogIncompleteError) return { lookup: 'incomplete', retryAt: error.retryAt };
  return { lookup: 'unavailable' };
}

function readerBrand(entity, label, manufacturer) {
  if (/^(?:atv|macos)-[a-f0-9]{32}$/.test(entity)) return 'apple';
  const maker = platformKey(manufacturer);
  if (maker) {
    const brand = readerBrands.find((name) => maker === name || maker.startsWith(name + ' ') || maker.startsWith(name + ','));
    if (brand) return brand;
  }
  // Desktop and Android session labels identify apps, not the hardware.
  const name = /^(?:android|windows|mpris)-/.test(entity) ? entity : [label, entity].join(' ');
  const hardware = name.replace(/[_.-]+/g, ' ');
  for (const [brand, pattern] of brandPatterns) {
    if (pattern.test(maker) || pattern.test(hardware)) return brand;
  }
}

const devicePattern = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const artworkKeyPattern = /^[a-f0-9]{64}$/;
export const artworkLimit = 96 * 1024;
const homeArtworkLimit = 512 * 1024;
const homeArtworkRetryDelay = 60000;
const imageSignatures = new Map([
  ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
  ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
]);

function validatedArtwork(type, bytes, limit) {
  const signature = imageSignatures.get(type);
  if (!signature || !Buffer.isBuffer(bytes) || bytes.length > limit ||
      !bytes.subarray(0, signature.length).equals(signature)) return undefined;
  return { type, bytes, etag: `"${createHash('sha256').update(bytes).digest('hex')}"` };
}
const nullishNumber = (value) => typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;

function mediaNumber(value, minimum, maximum) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const match = /^(?:(?:s(?:aison|eason)?|e(?:pisode)?)\s*)?(\d{1,6})$/i.exec(String(value).normalize('NFD').replace(/\p{M}/gu, '').trim());
  const number = Number(match?.[1]);
  return number >= minimum && number <= maximum ? number : undefined;
}

export function readPlayback(entity, at, appAliases = new Map()) {
  const state = entity?.state;
  if (unavailableStates.has(state)) return { status: 'unreachable' };
  if (state === 'pairing-required' || state === 'audio-output') return { status: state };
  const terminal = ['idle', 'stopped', 'ended'].includes(state);
  const idle = { status: 'idle', state, at, terminal };
  if (!terminal && !['playing', 'paused', 'buffering'].includes(state)) return idle;
  const attributes = entity.attributes ?? {};
  const app = boundedText(attributes.app_name) || boundedText(attributes.source);
  const appKeys = [attributes.app_id, app].map(platformKey);
  const type = platformKey(attributes.media_content_type);
  if (musicTypes.has(type) || type.startsWith('audio/') ||
      ((!type || type === 'other') && appKeys.some((key) => musicApps.has(key)))) return { status: 'idle' };
  const platform = appKeys
    .map((key) => appAliases.get(key) ?? streamingApps.get(key)).find(Boolean);
  const title = boundedText(attributes.media_title);
  const series = boundedText(attributes.media_series_title);
  const contentId = boundedText(attributes.media_content_id);
  const crunchyrollEpisode = platform === 'Crunchyroll' && type !== 'movie' && /^EPISODE-G[A-Z0-9]{8,13}$/.test(contentId);
  const duration = nullishNumber(attributes.media_duration);
  const raw = nullishNumber(attributes.media_position);
  const marker = /^s\s*(\d{1,4})\s*:?\s*e\s*(\d{1,6})\b/i.exec(title);
  const reportedSeason = mediaNumber(attributes.media_season, 0, 1000);
  const reportedEpisode = mediaNumber(attributes.media_episode, 1, 100000);
  const titleSeason = mediaNumber(marker?.[1], 0, 1000);
  const titleEpisode = mediaNumber(marker?.[2], 1, 100000);
  const season = reportedSeason ?? titleSeason;
  const number = reportedEpisode ?? titleEpisode;
  const contradictory = (reportedSeason !== undefined && titleSeason !== undefined && reportedSeason !== titleSeason) ||
    (reportedEpisode !== undefined && titleEpisode !== undefined && reportedEpisode !== titleEpisode);
  const isEpisode = Boolean(crunchyrollEpisode || series || ['episode', 'tvshow'].includes(type) ||
    season !== undefined || number !== undefined);
  const updated = Date.parse(attributes.media_position_updated_at);
  const offset = state === 'playing' && Number.isFinite(updated) && updated <= at ? (at - updated) / 1000 : 0;
  const validProgress = Number.isFinite(duration) && duration > 0 && duration <= 8 * 3600 &&
    Number.isFinite(raw) && raw >= 0 && raw <= duration + 15;
  const displayTitle = marker ? boundedText(title.slice(marker[0].length).replace(/^[\s:.,·–—-]+/, '')) : title;
  const nativeSubtitle = platform === 'CANAL+' && boundedText(attributes.media_subtitle);
  const episodeTitle = ((series || crunchyrollEpisode) && title !== series ? displayTitle : '') || nativeSubtitle || undefined;
  const position = Math.min(duration, raw + offset);
  const displayPosition = attributes.media_display_position;
  const displayAge = at - attributes.media_display_position_sampled_at;
  const correctedPosition = Number.isFinite(displayPosition) && displayPosition >= 0 &&
    Math.abs(displayPosition - raw) <= 1.25 && Number.isFinite(displayAge) && Math.abs(displayAge) <= 10000 ?
    displayPosition + (state === 'playing' ? Math.max(0, displayAge) / 1000 : 0) : position;
  const displayOffset = attributes.media_display_position_offset;
  const correction = Number.isFinite(displayOffset) && Math.abs(displayOffset) <= 60 ? displayOffset : 0;
  const previewPosition = Math.max(0, Math.min(duration, correctedPosition + correction));
  const preview = !terminal ? {
    title: series || (!crunchyrollEpisode && title) || undefined, episodeTitle,
    episode: !contradictory && (number !== undefined || (platform === 'CANAL+' && season !== undefined)) ? { season, number } : undefined,
    progress: validProgress ? { position: previewPosition, duration } : undefined,
    state, app: !platform && app ? app : undefined,
  } : undefined;
  const previewLookup = preview && crunchyrollEpisode &&
    displayTitle && (!series || title !== series) && (!series || season === undefined || number === undefined) &&
    !contradictory && validProgress ?
    { episodeTitle: displayTitle, duration, series, season, number } : undefined;
  const canalLookup = platform === 'CANAL+' && !contradictory && type !== 'movie' && canalContentId(contentId) &&
    (!series || season === undefined || number === undefined) ? { id: contentId, season, number } : undefined;
  const canalPreviewId = preview && canalLookup?.id;
  if (!platform || (!title && !series) || !['', 'movie', 'video', 'episode', 'tvshow'].includes(type) ||
      !validProgress || duration < 60) {
    if (terminal) return idle;
    // A card can identify a title even when its source cannot confirm a completed watch.
    const previewTarget = trackingTarget({
      title: series || title, seriesTitle: series, unclassified: isEpisode, canalLookup,
      tmdb: numericId(series ? attributes.media_series_tmdb_id : attributes.media_tmdb_id),
      mediaKindUnknown: !isEpisode && type !== 'movie',
    });
    const cleared = state === 'paused' && !title && !series && !contentId && !isEpisode && !(duration > 0) && !(raw > 0);
    return { status: platform ? 'metadata' : 'unknown-app', state, platform, preview, previewTarget, canalPreviewId,
      cleared, at: cleared || platform === 'Disney+' ? at : undefined };
  }
  const episode = isEpisode && !contradictory && series && season !== undefined && number !== undefined ?
    { season, number } : undefined;
  const episodeHint = !contradictory && !episode &&
    ((series && (episodeTitle || number !== undefined)) ||
      (!series && !marker && ['episode', 'tvshow'].includes(type) && season !== undefined && number !== undefined)) ?
    { season, number } : undefined;
  const tmdb = isEpisode ? episode && numericId(attributes.media_series_tmdb_id) : numericId(attributes.media_tmdb_id);
  const year = mediaNumber(attributes.media_year, 1870, 2100);
  // Keep the original session when the app adds episode details to a stable content ID.
  const nativeDisney = platform === 'Disney+' && disneyContentIdPattern.test(contentId);
  const nativeAppleEpisode = platform === 'Apple TV' && /^A\d{10,14}$/.test(contentId);
  const providerContentId = nativeDisney || nativeAppleEpisode || crunchyrollEpisode ||
    (platform === 'CANAL+' && canalContentId(contentId)) ||
    (platform === 'Netflix' && /^\d{6,12}$/.test(contentId)) ||
    (platform === 'Prime Video' && /^[A-Z0-9]{10,26}$/.test(contentId)) ? contentId : undefined;
  const nativeIdentity = nativeDisney || nativeAppleEpisode ? [platform, '', null, series || title, contentId, null] : undefined;
  const identity = JSON.stringify([...(nativeIdentity ?? [platform, series, episode, title, contentId, tmdb]), duration]);
  const media = { platform, title: series || title, episodeTitle: series || episodeHint ? episodeTitle : undefined,
    episode, episodeHint, duration, tmdb, year, nativeEpisode: crunchyrollEpisode || undefined, episodeLookup: previewLookup,
    canalLookup, seriesTitle: series && !episode ? series : undefined,
    mediaKindUnknown: !isEpisode && type !== 'movie' && !tmdb || undefined,
    disneyEpisode: nativeDisney && episode ? true : undefined,
    disneyContentId: nativeDisney ? contentId : undefined, ...(providerContentId && { providerContentId }),
    unclassified: !episode && (isEpisode || (type !== 'movie' && !tmdb)) };
  const status = isEpisode && !episode ? 'metadata' : media.unclassified ? 'unclassified' : 'observing';
  const sparseEpisode = (nativeDisney || nativeAppleEpisode) && media.unclassified && !isEpisode;
  return { status: terminal ? 'idle' : status, platform, preview, previewLookup, canalPreviewId, sparseEpisode, identity,
    hasContentId: Boolean(contentId), contentId: contentId || undefined, media, at,
    position, playing: state === 'playing', terminal, state, atDuration: raw >= duration };
}

function mergePlaybackRanges(ranges) {
  const merged = [];
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged.slice(-128);
}

function observedSeconds(ranges) {
  return ranges.reduce((total, [from, to]) => total + to - from, 0);
}

function startsNextEpisode(media, reading) {
  const episode = media?.episode;
  const next = reading.media?.episode;
  if (!episode || !next || media.platform !== reading.platform || media.title !== reading.media.title ||
      (media.tmdb && reading.media.tmdb && media.tmdb !== reading.media.tmdb) ||
      reading.position > Math.min(30, reading.media.duration * 0.1)) return false;
  return (next.season === episode.season && next.number === episode.number + 1) ||
    (next.season === episode.season + 1 && next.number === 1);
}

function startsDifferentTitleAfterEnd(previous, reading) {
  const last = previous?.handoff ?? previous?.sample;
  if (!last?.playing || !last.reachedEnd || previous.qualified || !reading.media) return false;
  const { media } = previous;
  const next = reading.media;
  if (media.platform !== next.platform || media.title === next.title ||
      reading.position > Math.min(30, next.duration * 0.1) ||
      !(previous.observed >= media.duration * minimumCreditsCoverage / 100)) return false;
  // A title correction or a change in the available identifiers is not a new video.
  const hasSourceIds = Boolean(last.contentId && reading.contentId);
  const hasCatalogIds = Boolean(media.tmdb && next.tmdb) && Boolean(media.episode) === Boolean(next.episode);
  if (hasSourceIds && last.contentId === reading.contentId) return false;
  if (hasCatalogIds && media.tmdb === next.tmdb) return false;
  return hasSourceIds || hasCatalogIds;
}

function needsAnimeNumbering(media, reading) {
  const next = reading.media;
  return media?.nativeEpisode && next?.nativeEpisode &&
    (media.episode || media.episodeLookup) && (next.episode || next.episodeLookup) &&
    (!media.episode || !next.episode) && reading.position <= Math.min(30, next.duration * 0.1);
}

function matchingCanalEpisode(preview, match) {
  const { season, number } = preview?.episode ?? {};
  if (match && (season === undefined || season === match.episode.season) &&
      (number === undefined || number === match.episode.number)) return match;
}

function retainTimelineIdentity(reading, session) {
  if (!reading?.hasContentId || !session || session.identity === reading.identity) return reading;
  const reference = reading.identity.slice(0, reading.identity.lastIndexOf(',') + 1);
  if (!session.identity.startsWith(reference)) return reading;
  const duration = Number(session.identity.slice(reference.length, -1));
  if (Math.abs(reading.media.duration - duration) <= 1) return { ...reading, identity: session.identity };
  return reading;
}

function retainKnownEpisode(reading, session) {
  if (!reading?.sparseEpisode || reading.identity !== session?.identity || !session.media.episode) return reading;
  const { episode, episodeTitle, tmdb, tvdb, anime, disneyEpisode } = session.media;
  const preview = reading.preview && { ...reading.preview, episode, episodeTitle };
  return { ...reading, status: reading.terminal ? reading.status : 'observing', preview,
    media: { ...reading.media, episode, episodeTitle, tmdb, tvdb, anime, disneyEpisode, unclassified: false } };
}

function applyMediaMatch(reading, match) {
  if (!match?.tmdb || !reading?.media ||
      !(match.episode ? reading.media.episodeHint || reading.media.episodeLookup : reading.media.mediaKindUnknown && !reading.media.episode)) return reading;
  const { episode, tmdb } = match;
  const episodeTitle = reading.media.episodeTitle ?? match.episodeTitle;
  const title = match.title || reading.media.title;
  if (reading.media.episodeLookup && !match.title) return reading;
  return { ...reading, status: reading.terminal ? reading.status : 'observing',
    preview: reading.preview && { ...reading.preview, title, episode, episodeTitle },
    media: { ...reading.media, title, episode, episodeTitle, tmdb, tvdb: match.tvdb, anime: match.anime, unclassified: false,
      disneyEpisode: Boolean(episode && reading.media.disneyContentId) || undefined } };
}

function strongCreditsPause(duration, position, observed) {
  return observed >= Math.max(300, duration * 0.9) && duration - position <= Math.min(180, duration * 0.1);
}

function clearedCreditsHandoff(previous, reading, pollSeconds) {
  const last = previous?.handoff ?? previous?.sample;
  if (reading.platform && reading.platform !== previous.media.platform) return;
  if (last?.cleared) return last;
  if (!last?.playing || !last.movingAtCredits || !previous.media.episode || previous.qualified ||
      (reading.at !== undefined && (reading.at < last.at || reading.at - last.at > pollSeconds * 2500)) ||
      previous.observed < Math.max(300, previous.media.duration * minimumCreditsCoverage / 100) ||
      !hasContinuousTail(previous.ranges, previous.progress?.from, last.position, 60)) return;
  return { ...last, cleared: true };
}

function finalSeconds(duration, position) {
  return duration - position <= Math.min(10, duration * 0.02);
}

function atCanalEnd(media, position) {
  return media?.platform === 'CANAL+' && media.episode && finalSeconds(media.duration, position);
}

function disneyCreditsHandoff(previous, reading, pollSeconds) {
  const media = previous?.media;
  const last = previous?.handoff ?? previous?.sample;
  if (!media?.disneyEpisode || previous.qualified || !last?.playing || !last.movingAtDisneyCredits || !Number.isFinite(reading.at) ||
      reading.at < last.at || reading.at - last.at > pollSeconds * 2500 ||
      previous.observed < media.duration * minimumCreditsCoverage / 100 ||
      !hasContinuousTail(previous.ranges, previous.progress?.from, last.position, Math.min(20, media.duration * 0.1))) return;
  return last;
}

function staleDisneyFinalFrame(previous, reading, pollSeconds) {
  const { media, sample } = previous ?? {};
  return Boolean(!previous?.qualified && media?.disneyContentId && (media.episode || media.mediaKindUnknown) &&
    reading.playing && reading.atDuration && reading.media?.disneyContentId && reading.media.disneyContentId !== media.disneyContentId &&
    sample?.playing && sample.movingAtEnd && reading.at >= sample.at && reading.at - sample.at <= pollSeconds * 1000 &&
    previous.observed >= media.duration * minimumCreditsCoverage / 100);
}

// A reader can briefly restore an old pause position while the user scrolls through credits.
// Retain the last uninterrupted stretch, without counting skipped seconds as watched.
function trackCreditsSkip(sample, last, duration, observed, ranges, segmentStart, continuous, elapsed) {
  if (observed < Math.max(600, duration * 0.8)) return;
  if (sample.playing && continuous && duration - sample.position <= Math.min(180, duration * 0.12) &&
      hasContinuousTail(ranges, segmentStart, sample.position, 120)) {
    sample.creditsRun = { at: sample.at, position: sample.position };
    return;
  }
  const run = last?.creditsRun;
  if (!run || sample.at - run.at > 45000 || !(sample.playing || sample.paused) ||
      (sample.playing && sample.position < run.position - 3)) return;
  sample.creditsRun = run;
  const advance = sample.position - last.position;
  if (sample.playing && last.paused && elapsed <= 5 && advance > 0 && advance <= 5 &&
      duration - last.position <= Math.min(90, duration * 0.06) &&
      last.position - run.position >= Math.max(20, (last.at - run.at) / 1000 + 10)) {
    sample.skippedFrom = last.position;
  } else if (sample.paused && last.playing && elapsed <= 5 && sample.position === last.skippedFrom) {
    sample.returnedAfterSkip = true;
  }
}

export function advancePlayback(previous, reading, pollSeconds) {
  reading = retainTimelineIdentity(reading, previous);
  if (staleDisneyFinalFrame(previous, reading, pollSeconds)) return { ...previous, staleFinalFrameAt: reading.at };
  const activeEpisode = previous?.media?.episode;
  const incomingEpisode = reading.media?.episode;
  const earlierDisneyEpisode = reading.atDuration && reading.media?.disneyEpisode && activeEpisode && incomingEpisode &&
    reading.media.title === previous.media.title && (incomingEpisode.season < activeEpisode.season ||
      (incomingEpisode.season === activeEpisode.season && incomingEpisode.number < activeEpisode.number));
  const keepDisneyHandoff = reading.platform === 'Disney+' &&
    (earlierDisneyEpisode || (!reading.playing && reading.media?.disneyEpisode && startsNextEpisode(previous?.media, reading)) ||
      (reading.state === 'paused' && !reading.identity)) && disneyCreditsHandoff(previous, reading, pollSeconds);
  if (keepDisneyHandoff) return { ...previous, sample: undefined, handoff: keepDisneyHandoff };
  const buffering = reading.state === 'buffering' &&
    (reading.identity ? startsNextEpisode(previous?.media, reading) || needsAnimeNumbering(previous?.media, reading) ||
      startsDifferentTitleAfterEnd(previous, reading) :
      !reading.platform || reading.platform === previous?.media?.platform);
  if (!reading.identity || buffering) {
    if (!previous?.sample && !previous?.handoff) return previous;
    const handoff = reading.cleared ? clearedCreditsHandoff(previous, reading, pollSeconds) :
      reading.state === 'idle' || buffering ? previous.handoff ?? previous.sample : undefined;
    if (!previous.sample && handoff === previous.handoff) return previous;
    return { ...previous, sample: undefined, handoff };
  }
  const sample = { position: reading.position, at: reading.at, playing: reading.playing, contentId: reading.contentId,
    paused: reading.state === 'paused' || undefined };
  const same = previous?.identity === reading.identity;
  const restarted = same && previous.qualified && sample.playing && sample.position <= reading.media.duration * 0.1;
  if (!same || restarted) return { id: randomUUID(), startedAt: sample.at, identity: reading.identity, media: reading.media, sample, ranges: [], observed: 0 };
  const last = previous.sample;
  if (last && sample.at < last.at) return previous;
  // A push notification and a poll can repeat the same whole-second position.
  if (last?.playing && sample.playing && sample.position === last.position &&
      (!reading.atDuration || last.reachedEnd)) {
    if (previous.staleFinalFrameAt !== undefined) return { ...previous, staleFinalFrameAt: undefined };
    if (!atCanalEnd(reading.media, sample.position) || sample.at <= (last.stationaryAt ?? last.at)) return previous;
    const gap = sample.at - (last.stationaryAt ?? last.at);
    const stationarySince = gap <= pollSeconds * 1500 ? last.stationarySince ?? last.at : sample.at;
    return { ...previous, sample: { ...last, stationarySince, stationaryAt: sample.at } };
  }
  const elapsed = last ? (sample.at - last.at) / 1000 : 0;
  const change = last ? sample.position - last.position : 0;
  const continuous = last?.playing && elapsed > 0 && elapsed <= pollSeconds * 2.5 && change > 0 && change <= elapsed + 3;
  let ranges = previous.ranges ?? [];
  let segmentStart = previous.progress?.from ?? last?.position;
  if (continuous) {
    // Players can round positions to whole seconds even when receipt times have subsecond precision.
    const from = change <= elapsed + 1 ? last.position : sample.position - elapsed;
    if (from > last.position) segmentStart = from;
    ranges = mergePlaybackRanges([...ranges, [from, sample.position]]);
  }
  const observed = observedSeconds(ranges);
  const { duration } = reading.media;
  const continuousTail = continuous && hasContinuousTail(ranges, segmentStart, sample.position, Math.min(30, duration * 0.1));
  const remaining = duration - sample.position;
  trackCreditsSkip(sample, last, duration, observed, ranges, segmentStart, continuous, elapsed);
  sample.movingAtEnd = Boolean(continuousTail && remaining <= Math.min(180, duration * 0.1));
  sample.movingAtCredits = Boolean(continuousTail && (reading.media.episode || reading.media.episodeHint || reading.media.nativeEpisode) &&
    remaining <= Math.min(300, duration * 0.15));
  // Some players briefly pause while closing the episode. Repeated polls must not renew this evidence.
  if (last?.creditsPauseAt !== undefined && change === 0 && elapsed <= pollSeconds * 1.5 &&
      (sample.paused || sample.playing)) {
    sample.creditsPauseAt = last.creditsPauseAt;
  } else if (sample.paused && last?.playing && elapsed <= pollSeconds && change >= 0 && change <= elapsed + 1 &&
      reading.media.episode && strongCreditsPause(duration, sample.position, observed) &&
      hasContinuousTail(ranges, segmentStart, sample.position, 60) &&
      (continuous || (change === 0 && last.movingAtCredits))) {
    sample.creditsPauseAt = sample.at;
  }
  // Some readers restore the previous pause position while closing a video.
  if (sample.playing && last?.paused && elapsed <= pollSeconds && change >= 0 && change <= pollSeconds &&
      duration - last.position <= Math.min(60, duration * 0.05)) {
    sample.resumedFrom = last.position;
  } else if (sample.playing && continuous && last.resumedFrom !== undefined) {
    sample.resumedFrom = last.resumedFrom;
  } else if (sample.paused && last?.playing && sample.position === last.resumedFrom && change < 0 && change >= -30 &&
      elapsed <= pollSeconds && duration - last.position <= Math.min(60, duration * 0.03) &&
      observed >= Math.max(300, duration * minimumCreditsCoverage / 100) &&
      hasContinuousTail(ranges, segmentStart, last.position, 12)) {
    sample.returnedToPause = true;
  }
  if (reading.media.disneyEpisode && continuous && remaining <= Math.min(420, duration * 0.15)) {
    sample.movingAtDisneyCredits = true;
  }
  sample.reachedEnd = Boolean(reading.atDuration && (sample.movingAtEnd ||
    (last?.reachedEnd && elapsed <= pollSeconds * 2.5)));
  const qualified = Boolean(previous.qualified);
  const handoff = reading.state === 'idle' ? previous.handoff ?? last : undefined;
  const progress = continuous ? { at: sample.at, position: sample.position, from: segmentStart } :
    change === 0 && previous.progress?.position === sample.position ? { ...previous.progress, from: undefined } : undefined;
  return { ...previous, media: reading.media, sample, handoff, ranges, observed, progress, qualified, staleFinalFrameAt: undefined };
}

function completionDecision(previous, current, reading, pollSeconds) {
  const media = previous?.media;
  if (!media) return { reason: 'no_previous_media' };
  if (previous.qualified) return { reason: 'already_recorded' };
  const last = previous.handoff ?? previous.sample;
  if (!Number.isFinite(reading.at)) return { reason: 'no_usable_snapshot' };
  const sameExit = reading.terminal && (!reading.identity || current?.id === previous.id) &&
    (!reading.identity || reading.position === 0 || reading.position === last?.position);
  if (last?.cleared) {
    // The title can disappear for the remaining credits. Never count that gap as watched time.
    const window = Math.min(180, media.duration - last.position + Math.min(45, pollSeconds * 3));
    if (reading.at < last.at || reading.at - last.at > window * 1000) return { reason: 'continuity_window_elapsed' };
    if (reading.playing && startsNextEpisode(media, reading)) return { reason: 'next_after_cleared_credits', complete: true };
    return { reason: 'different_media_without_end' };
  }
  if (!previous.handoff && last?.paused && reading.at >= last.at) {
    const elapsed = (reading.at - last.at) / 1000;
    const paused = (reading.at - last.creditsPauseAt) / 1000;
    const cleared = reading.cleared && (!reading.platform || reading.platform === media.platform);
    if (last.returnedAfterSkip && sameExit && elapsed <= 5 &&
        (!reading.platform || reading.platform === media.platform)) {
      return { reason: 'stopped_after_credits_skip', complete: true };
    }
    if (last.returnedToPause && (cleared || sameExit) && elapsed <= pollSeconds) {
      return { reason: 'cleared_after_credits_resume', complete: true };
    }
    if (paused <= pollSeconds && (sameExit || (reading.playing && startsNextEpisode(media, reading)))) {
      return { reason: 'episode_exit_after_credits_pause', complete: true };
    }
    if (sameExit && elapsed <= pollSeconds * 1.5 && paused <= 180 &&
        media.duration - last.position <= Math.min(60, media.duration * 0.03) && previous.observed >= media.duration * 0.95) {
      return { reason: 'episode_exit_after_held_credits', complete: true };
    }
  }
  if (!last?.playing) return { reason: 'no_previous_playing_sample' };
  // CANAL+ can hold the final frame while reporting Playing, then switch to Paused.
  if (reading.state === 'paused' && current?.id === previous.id && atCanalEnd(media, last.position) &&
      reading.position === last.position && last.stationaryAt - last.stationarySince >= pollSeconds * 2000 &&
      reading.at >= last.stationaryAt && reading.at - last.stationaryAt <= pollSeconds * 1500 &&
      previous.observed >= media.duration * 0.98 && previous.ranges?.some(([from, to]) =>
        to >= last.position - 3 && from <= last.position - Math.min(60, media.duration * 0.1))) {
    return { reason: 'canal_final_frame', complete: true };
  }
  const elapsed = (reading.at - last.at) / 1000;
  if (elapsed < 0 || elapsed > pollSeconds * 2.5) return { reason: 'continuity_window_elapsed' };
  if (reading.terminal && (!reading.identity || current.id === previous.id)) {
    if (last.reachedEnd || (current.id === previous.id && current.sample?.reachedEnd)) {
      return { reason: 'end_position_observed', complete: true };
    }
    const clearedTimeline = !previous.handoff && (!reading.identity || reading.position === 0);
    if (last.movingAtEnd && reading.state === 'ended') return { reason: 'player_reported_end', complete: true };
    if (last.movingAtEnd && clearedTimeline && last.position + Math.min(elapsed, pollSeconds) >= media.duration) {
      return { reason: 'end_position_inferred', complete: true };
    }
    if (sameExit && !previous.handoff && elapsed <= pollSeconds && last.movingAtCredits &&
        finalSeconds(media.duration, last.position) &&
        previous.observed >= media.duration * minimumCreditsCoverage / 100) {
      return { reason: 'episode_stopped_at_end', complete: true };
    }
    const idleAfterStaleFinalFrame = last.movingAtEnd && previous.staleFinalFrameAt >= last.at && reading.at >= previous.staleFinalFrameAt;
    if (reading.state === 'idle' && clearedTimeline && elapsed <= pollSeconds && (last.movingAtCredits || idleAfterStaleFinalFrame) &&
        hasContinuousTail(previous.ranges, previous.progress?.from, last.position, Math.min(60, media.duration * 0.1))) {
      if (!(previous.observed >= media.duration * minimumCreditsCoverage / 100)) {
        return { reason: 'insufficient_credits_coverage' };
      }
      return { reason: idleAfterStaleFinalFrame ? 'idle_after_stale_final_frame' : 'episode_idle_during_credits', complete: true };
    }
    return { reason: 'terminal_without_end_evidence' };
  }
  if (reading.playing && startsDifferentTitleAfterEnd(previous, reading)) {
    return { reason: 'different_title_after_end', complete: true };
  }
  if (reading.playing && startsNextEpisode(media, reading)) {
    if (reading.media.disneyEpisode && disneyCreditsHandoff(previous, reading, pollSeconds)) {
      return { reason: 'disney_next_episode_after_credits', complete: true };
    }
    if (last.movingAtCredits || last.movingAtEnd || last.reachedEnd) return { reason: 'next_episode', complete: true };
    return { reason: 'next_episode_without_credits_evidence' };
  }
  return { reason: current?.id === previous.id ? 'awaiting_end' : 'different_media_without_end' };
}

function mediaFields(media) {
  return { platform: media?.platform, season: media?.episode?.season, episode: media?.episode?.number, duration: media?.duration };
}

// Rebuild each segment independently so a program switch never creates progress across a gap.
function measuredRanges(samples, position) {
  let session;
  for (const reading of samples) {
    const current = advancePlayback(session, reading, reading.interval);
    if (completionDecision(session, current, reading, reading.interval).complete) return;
    if (session && session.id !== current?.id) {
      if (reading !== samples.at(-1)) return;
      break;
    }
    session = current;
  }
  if (session?.ranges.some(([from, to]) => Math.abs(to - position) <= 1 && to - from >= 10)) return session.ranges;
}

function resumePlayback(session, earlier) {
  if (!earlier?.length) return session;
  const ranges = mergePlaybackRanges([...earlier, ...session.ranges]);
  return { ...session, ranges, observed: observedSeconds(ranges) };
}

// Re-run the actual rules over the original samples. An earlier stop followed by a resume is not a finish.
function replayExit(samples, earlier) {
  let previous;
  let exit;
  for (const reading of samples) {
    // An untimed app switch without a media item is not a resumption of the stopped video.
    if (exit && reading.at === undefined && !reading.identity && !reading.media &&
        reading.platform && reading.platform !== previous.media.platform) continue;
    let current = advancePlayback(previous, reading, reading.interval);
    if (!previous) current = resumePlayback(current, earlier);
    const final = reading === samples.at(-1);
    const switched = previous && previous.id !== current?.id;
    if (switched && !final) return;
    // A stopped reader may repeat the same paused frame for hours. Any resume invalidates the earlier stop.
    if (exit && !switched && !((reading.terminal || reading.state === 'paused') &&
        (!reading.identity || reading.position === exit.position))) exit = undefined;
    if (!exit && (final || reading.terminal || reading.cleared)) {
      const decision = completionDecision(previous, current, reading, reading.interval);
      if (decision.complete) exit = { at: reading.at, reason: decision.reason, position: previous.sample?.position,
        observed: current?.id === previous.id ? current.observed : previous.observed };
    }
    previous = current;
  }
  return exit;
}

function playbackOutcome(previous, session, reading, decision, saved) {
  if (decision.complete) return 'confirmed';
  const last = previous?.sample ?? previous?.handoff;
  if (!last || previous.qualified || saved?.watchId === previous.id) return;
  if (!reading.terminal && !(reading.playing && reading.identity && session?.id !== previous.id)) return;
  if (last.paused) return 'paused';
  if (decision.reason === 'continuity_window_elapsed') return 'gap';
  if (last.playing) return 'unconfirmed';
}

function readConfigJson(name, fallback) {
  try { return JSON.parse(process.env[name] ?? fallback); }
  catch { throw new Error(`${name} must contain valid JSON`); }
}

function instanceUrl(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('STREAMRR_HA_URL must be an HTTP(S) URL without credentials, queries, or fragments');
  }
  return url.href.replace(/\/+$/, '');
}

export async function playbackConfig() {
  const aliases = readConfigJson('STREAMRR_APP_MAP', '{}');
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || !Object.values(aliases).every((platform) => platforms.includes(platform))) {
    throw new Error('STREAMRR_APP_MAP must be a JSON object of known streaming platforms');
  }
  const appAliases = new Map(Object.entries(aliases).map(([key, value]) => [platformKey(key), value]));
  const interval = Number(process.env.STREAMRR_HA_POLL_SECONDS ?? 12);
  if (!Number.isInteger(interval) || interval < 5 || interval > 60) throw new Error('STREAMRR_HA_POLL_SECONDS must be between 5 and 60');
  const setting = process.env.STREAMRR_HA_URL;
  const discoveryOwner = process.env.STREAMRR_HA_DISCOVERY_OWNER;
  if (!setting && !process.env.STREAMRR_HA_PLAYERS && !discoveryOwner) return { players: [], interval, appAliases };
  const token = await settingSecret('STREAMRR_HA_TOKEN');
  if (!setting || !token) throw new Error('Configure STREAMRR_HA_URL and STREAMRR_HA_TOKEN together');
  const bindings = readConfigJson('STREAMRR_HA_PLAYERS', '{}');
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw new Error('STREAMRR_HA_PLAYERS must be a JSON object');
  const players = Object.entries(bindings);
  if (players.length > 16 || players.some(([entity, owner]) =>
    !haEntityPattern.test(entity) || typeof owner !== 'string' || !localUsernamePattern.test(owner))) {
    throw new Error('Assign each Home Assistant media_player entity to one local streamrr username in STREAMRR_HA_PLAYERS');
  }
  if ((discoveryOwner && !localUsernamePattern.test(discoveryOwner)) || (!players.length && !discoveryOwner)) {
    throw new Error('Set STREAMRR_HA_DISCOVERY_OWNER to a local username or assign explicit STREAMRR_HA_PLAYERS');
  }
  return { url: instanceUrl(setting), token, players, discoveryOwner, interval, appAliases };
}

const watchKey = (owner, id) => owner + '/' + id;

// Earlier journals kept aggregate coverage but no individual samples after an exit.
// Only reconsider those exits once. A restart must never relax a new live decision.
async function recoverCredits(journal, now, archivedExits, findOwner, logger) {
  const since = now - 7 * day;
  const pending = [...journal.pending];
  const seen = new Set([...pending, ...(journal.reviews ?? [])].map((item) => watchKey(item.owner, item.id)));
  const recovered = new Set();
  const players = { ...journal.players };
  let archived = [];
  try {
    if (Object.keys(players).length) archived = await archivedExits(since);
  } catch (error) {
    logger.log('warn', 'backup.playback_unavailable', errorFields(error));
  }
  for (const item of [...(journal.missed ?? []), ...archived]) {
    if (!item || seen.has(watchKey(item.owner, item.id)) || !Number.isSafeInteger(item.at) || item.at < since || item.at > now) continue;
    seen.add(watchKey(item.owner, item.id));
    const { owner, device, id, at, title, platform, episode, position, duration, observed, reason } = item;
    const entity = `push:${owner}:${device}`;
    const player = players[entity];
    if (!player || player.owner !== owner || !findOwner(owner) || player.autoplay?.id === id ||
        (player.session?.id === id && (player.session.qualified || player.session.sample?.playing))) continue;
    if (![position, duration, observed].every(Number.isFinite) || duration < 60 || duration > 28800 ||
        position > duration || observed > duration || observed < duration * minimumCreditsCoverage / 100) continue;
    const latePause = reason === 'paused' && episode && strongCreditsPause(duration, position, observed);
    const nearEnd = reason === 'terminal_without_end_evidence' && finalSeconds(duration, position);
    if (!latePause && !nearEnd) continue;
    let media = { title, platform, duration, episode };
    if (!episode) {
      if (platform !== 'Crunchyroll') continue;
      media = { ...media, unclassified: true, episodeLookup: { episodeTitle: title, duration } };
    }
    const known = player.session?.media;
    if (episode && known?.platform === platform && known.title === title && known.duration === duration &&
        known.episode?.season === episode.season && known.episode?.number === episode.number) media = known;
    try { buildWatch({ ...media, id, watchedAt: new Date(at).toISOString() }, [], true); }
    catch (error) { if (error instanceof UserError) continue; throw error; }
    pending.push({ owner, entity, id, at, media, observedSeconds: observed, next: now, recovered: true });
    recovered.add(watchKey(owner, id));
    if (player.session?.id === id) player.session = { ...player.session, qualified: true };
    if (player.lastOutcome?.watchId === id) player.lastOutcome = { ...player.lastOutcome, outcome: 'confirmed' };
  }
  const missed = journal.missed?.filter((item) => !recovered.has(watchKey(item.owner, item.id)));
  return { ...journal, players, missed, pending, creditsReviewed: true };
}

export async function openPlaybackMonitor({ config, file, getOwner, findOwner, findIdentifiedWatches, pendingCorrections = [], archivedExits, resolve, record, read = readEntity, crunchyrollPreview,
  canalPreview, clock = Date.now, logger = silentLogger, shutdownSignal, isPrivate = () => false,
  hideTimeline = () => false, onChange = () => {} }) {
  const status = new Map();
  const pushes = new Map();
  const homeArtwork = new Map();
  const liveRecognition = new Map();
  const settings = config ?? { players: [], interval: 12, appAliases: new Map() };
  const homeAssistantTimeout = Math.max(collectorTimeout, settings.interval * 2500);
  const explicitPlayers = new Map(settings.players);
  let discovered = new Set();
  // Only wait for the local snapshot. Network refreshes must not block playback reports.
  await crunchyrollPreview?.cached;
  let journal = await loadJson(file, { players: {}, pending: [] });
  if (archivedExits && !journal.creditsReviewed) {
    journal = await recoverCredits(journal, clock(), archivedExits, findOwner, logger);
    await saveJson(file, journal);
    logger.log('info', 'playback.credits_reviewed', { pending: journal.pending.filter((item) => item.recovered).length });
  }
  const timeline = await openTimeline({ file, clock, logger, isPrivate, hideTimeline, shutdownSignal, measuredRanges });
  await timeline.replay({ journal, findOwner, evaluate: replayExit, persist: async (item, result) => {
    const { owner, entity, id, at, media } = item;
    const player = journal.players[entity];
    if (player?.owner === owner) {
      if (player.session?.id === id) player.session.qualified = true;
      if (player.autoplay?.id === id) delete player.autoplay;
      if (player.lastOutcome?.watchId === id) player.lastOutcome = { ...player.lastOutcome, at, outcome: 'confirmed', coverage: undefined };
    }
    for (const key of ['reviews', 'missed', 'creditExits']) {
      if (journal[key]) journal[key] = withoutWatch(journal[key], owner, id);
    }
    journal.pending.push({ id, owner, entity, at, media, observedSeconds: result.observed, next: clock(), recovered: true });
    await saveJson(file, journal);
    logger.log('info', 'playback.timeline_recovered', { accountId: owner, watchId: id, reason: result.reason });
  } });
  restoreCorrections(pendingCorrections);
  let journalWrites = Promise.resolve();
  const privateCutoffs = new Map();
  const privateSample = (owner, at) => isPrivate(owner) || (Number.isFinite(at) &&
    (at <= (privateCutoffs.get(owner) ?? -Infinity) || isPrivate(owner, at)));
  function deferAnime(reviews, owner, entity, handoff, at) {
    if (!handoff || at - handoff.at >= reviewWindow || reviews.filter((item) => item.owner === owner).length >= reviewLimit) return;
    reviews.push({ ...handoff, owner, entity, following: handoff.next, next: at });
  }
  async function clearPrivatePlayback(owner, until = clock()) {
    privateCutoffs.set(owner, until);
    for (const [entity, entry] of pushes) if (entry.user.id === owner) forgetReader(entity);
    await serializeJournal(async () => {
      const players = { ...journal.players };
      const reviews = [...(journal.reviews ?? [])];
      for (const [entity, player] of Object.entries(players)) {
        if (player.owner !== owner) continue;
        deferAnime(reviews, owner, entity, player.autoplay, clock());
        homeArtwork.delete(entity);
        forgetReader(entity);
        delete players[entity];
      }
      const updated = { ...journal, players, reviews };
      await saveJson(file, updated);
      journal = updated;
      onChange(owner);
    });
  }
  for (const owner of new Set(Object.values(journal.players).map((player) => player.owner))) {
    if (isPrivate(owner)) await clearPrivatePlayback(owner);
  }
  let running = false;
  let catalogWork;
  let liveLookups = 0;

  function recognizePlayingMedia(entity, reading, owner, previous) {
    if ((!reading.media?.episodeHint && !reading.media?.episodeLookup && !reading.media?.mediaKindUnknown) || reading.media.episode || reading.media.tmdb) return reading;
    if (previous?.identity === reading.identity && previous.media?.tmdb) return applyMediaMatch(reading, previous.media);
    const saved = liveRecognition.get(entity);
    if (saved?.identity === reading.identity) {
      if (saved.match) return applyMediaMatch(reading, saved.match);
      if (saved.until > clock()) return reading;
    }
    const pausedEpisode = reading.state === 'paused' && reading.position > 0 && reading.media.episodeLookup;
    if (shutdownSignal?.aborted || !(reading.playing || pausedEpisode) || liveLookups >= 2 || !resolve) return reading;
    const retry = reading.media.episodeHint || reading.media.episodeLookup ? episodeRefreshInterval : 10 * 60000;
    const attempt = { identity: reading.identity, until: clock() + retry };
    liveRecognition.set(entity, attempt);
    liveLookups++;
    void Promise.resolve().then(() => resolve(reading.media, owner)).then((match) => { attempt.match = match; })
      .catch((error) => {
        if (error instanceof CatalogRateLimitError) attempt.until = Math.max(attempt.until, error.retryAt);
        logger.log('debug', 'catalog.live_lookup_unavailable', errorFields(error));
      }).finally(() => { liveLookups--; });
    return reading;
  }

  function serializeJournal(update) {
    const operation = journalWrites.then(update);
    journalWrites = operation.catch(() => {});
    return operation;
  }

  // An unpaired discovery announcement is only useful while the device is advertising.
  function expiredReader(entry, now) {
    const age = now - entry.at;
    return age > day || (age > collectorTimeout && entry.latest?.status === 'pairing-required' &&
      entry.samples.every(({ reading }) => reading.status === 'pairing-required'));
  }

  function forgetReader(entity) {
    pushes.delete(entity);
    status.delete(entity);
    liveRecognition.delete(entity);
  }

  function bufferSample(user, body) {
    const { device, label, playback, artworkKey, observedAt } = body ?? {};
    if (privateSample(user.id, observedAt)) return;
    const at = clock();
    function reject(reason) {
      logger.log('warn', 'collector.invalid_snapshot', { accountId: user.id, reason,
        clockSkewMs: Number.isSafeInteger(observedAt) ? observedAt - at : undefined });
      return false;
    }
    if (Number.isSafeInteger(observedAt) && observedAt > at + 5000) return reject('clock_ahead');
    if (typeof device !== 'string' || !devicePattern.test(device) ||
        (label !== undefined && (typeof label !== 'string' || label.length > 200)) ||
        (artworkKey !== undefined && (typeof artworkKey !== 'string' || !artworkKeyPattern.test(artworkKey))) ||
        (observedAt !== undefined && !Number.isSafeInteger(observedAt)) ||
        !playback || typeof playback.state !== 'string' || playback.state.length > 20 ||
        (playback.attributes && (typeof playback.attributes !== 'object' || Array.isArray(playback.attributes)))) return reject('invalid_fields');
    const entity = `push:${user.id}:${device}`;
    let entry = pushes.get(entity);
    if (observedAt !== undefined &&
        (at - observedAt > collectorLag || observedAt <= (entry?.samples.at(-1)?.observedAt ?? journal.players[entity]?.observedAt ?? -Infinity))) return;
    if (!entry || expiredReader(entry, at)) {
      let count = 0;
      for (const [key, candidate] of pushes) {
        if (candidate.user.id !== user.id) continue;
        if (expiredReader(candidate, at)) forgetReader(key);
        else count++;
      }
      if (count >= maxPushPlayers) return reject('reader_limit');
      entry = { user, device, samples: [] };
      pushes.set(entity, entry);
    }
    const overflow = entry.samples.length >= maxBufferedSnapshots;
    const expired = at - entry.at > collectorTimeout;
    const discontinuity = overflow || (observedAt === undefined && expired);
    const sampledAt = Math.min(observedAt ?? at, at);
    const reading = readPlayback(playback, sampledAt, settings.appAliases);
    if (reading.previewLookup) crunchyrollPreview?.prefetch(reading.previewLookup);
    if (reading.canalPreviewId) canalPreview?.prefetch(reading.canalPreviewId);
    if (reading.status !== 'unreachable') entry.audioOutput = reading.status === 'audio-output';
    const key = reading.preview ? artworkKey : undefined;
    if (key !== entry.artworkKey || expired) entry.artwork = undefined;
    entry.artworkKey = key;
    entry.latest = reading;
    if (boundedText(label)) entry.label = boundedText(label);
    entry.manufacturer = boundedText(playback.attributes?.manufacturer) || entry.manufacturer;
    entry.at = at;
    entry.sampledAt = sampledAt;
    entry.timestamped = observedAt !== undefined;
    if (overflow) entry.samples.length = 0;
    entry.samples.push({ reading, discontinuity, observedAt });
    if (discontinuity) logger.log('warn', 'collector.continuity_lost', {
      accountId: user.id, device, reason: overflow ? 'sample_buffer_full' : 'collector_timeout',
    });
    return entry;
  }

  function push(user, body) {
    return bufferSample(user, body) !== false;
  }

  async function ingest(user, body) {
    const entry = bufferSample(user, body);
    if (entry === false) {
      if (Number.isSafeInteger(body?.observedAt) && body.observedAt > clock() + 5000) {
        throw new UserError(409, 'Horloge du lecteur en avance. Réessayer dans quelques secondes.');
      }
      return false;
    }
    if (!entry) return true; // Private, old and duplicate samples require no further work.
    if (canalPreview) {
      const lookups = new Set(entry.samples.map(({ reading }) => canalPreview.pending(reading.canalPreviewId)).filter(Boolean));
      // Wait outside the journal lock so other readers can still save their snapshots.
      if (lookups.size) await Promise.all(lookups);
    }
    const owners = new Map();
    const finished = await serializeJournal(() => saveObservations(owners, [], { pushOnly: true }));
    if (finished.length && running && !shutdownSignal?.aborted) {
      // The journal is durable. A slow account must not delay the collector's next snapshot.
      void processCompletedWatches(owners, finished).catch((error) =>
        logger.log('error', 'playback.tick_failed', errorFields(error)));
    }
    return true;
  }

  function artworkEntry(user, device, key) {
    if (isPrivate(user.id)) return;
    if (typeof device !== 'string' || !devicePattern.test(device) ||
        typeof key !== 'string' || !artworkKeyPattern.test(key)) return undefined;
    const entry = pushes.get(`push:${user.id}:${device}`);
    if (entry?.artworkKey === key && clock() - entry.at <= collectorTimeout) return entry;
  }

  function storeArtwork(user, { device, key, type, bytes }) {
    const entry = artworkEntry(user, device, key);
    if (!entry) return false;
    const artwork = validatedArtwork(type, bytes, artworkLimit);
    if (!artwork) return false;
    entry.artwork = artwork;
    return true;
  }

  function setArtwork(user, { device, key, type, data }) {
    if (typeof data !== 'string' || data.length > 4 * Math.ceil(artworkLimit / 3)) return false;
    const bytes = Buffer.from(data, 'base64');
    return bytes.toString('base64') === data && storeArtwork(user, { device, key, type, bytes });
  }

  function currentHomeArtwork(user, entity) {
    const entry = homeArtwork.get(entity);
    if (entry?.owner === user.id && clock() - entry.at <= homeAssistantTimeout) return entry;
  }

  async function getArtwork(user, device, key) {
    if (isPrivate(user.id)) return;
    if (typeof device !== 'string' || !haEntityPattern.test(device)) return artworkEntry(user, device, key)?.artwork;
    const entry = currentHomeArtwork(user, device);
    if (!entry || entry.key !== key) return undefined;
    if (entry.artwork) return entry.artwork;
    if (!entry.loading && clock() >= entry.retryAt) {
      entry.loading = fetchHomeArtwork(settings, device).then((artwork) => {
        entry.artwork = artwork;
        if (!artwork) entry.retryAt = clock() + homeArtworkRetryDelay;
      }).finally(() => { entry.loading = undefined; });
    }
    await entry.loading;
    if (entry === currentHomeArtwork(user, device)) return entry.artwork;
  }

  async function captureHomeAssistant(owners) {
    let discoveryOwner = settings.discoveryOwner && getOwner(settings.discoveryOwner);
    if (discoveryOwner && isPrivate(discoveryOwner.id)) discoveryOwner = undefined;
    if (!discoveryOwner) {
      discovered.clear();
      return Promise.all([...owners].map(async ([entity]) => {
        try { return [entity, homeAssistantReading(await read(settings, entity), clock(), settings.appAliases)]; }
        catch { return [entity, { status: 'unreachable' }]; }
      }));
    }

    let entities;
    try { entities = await readMediaPlayers(settings); }
    catch {
      for (const entity of discovered) owners.set(entity, discoveryOwner);
      return [...owners.keys()].map((entity) => [entity, { status: 'unreachable' }]);
    }
    const previous = discovered;
    const at = clock();
    const candidates = [...entities.keys()].filter((entity) => !explicitPlayers.has(entity));
    // Keep existing assignments stable even if the order of the upstream response changes.
    const selected = [...candidates.filter((entity) => previous.has(entity)),
      ...candidates.filter((entity) => !previous.has(entity)).sort()].slice(0, maxDiscoveredPlayers);
    discovered = new Set(selected);
    for (const entity of new Set([...previous, ...discovered])) owners.set(entity, discoveryOwner);
    return [...owners.keys()].map((entity) => [entity, homeAssistantReading(entities.get(entity), at, settings.appAliases)]);
  }

  async function capture() {
    const owners = new Map();
    for (const [entity, username] of explicitPlayers) {
      const owner = getOwner(username);
      if (owner && !isPrivate(owner.id)) owners.set(entity, owner);
    }
    const requestedAt = clock();
    const updates = (await captureHomeAssistant(owners)).filter((update) =>
      update && !privateSample(owners.get(update[0]).id, requestedAt));
    await serializeJournal(() => saveObservations(owners, updates));
    return owners;
  }

  async function saveObservations(owners, updates, { pushOnly = false } = {}) {
    const players = { ...journal.players };
    const at = clock();
    const batches = [];
    const frames = [];
    const decisions = [];
    const affected = new Set();
    if (!pushOnly) {
      for (const entity of homeArtwork.keys()) {
        if (!owners.has(entity)) homeArtwork.delete(entity);
      }
    }
    for (const [entity, entry] of pushes) {
      if (expiredReader(entry, at)) {
        affected.add(entry.user.id);
        forgetReader(entity);
        continue;
      }
      owners.set(entity, entry.user);
      if (entry.samples.length) {
        let last;
        for (const sample of entry.samples) {
          // Keep the first snapshot of a new episode while its exact public metadata loads.
          if (canalPreview?.pending(sample.reading.canalPreviewId)) break;
          if (sample.discontinuity) updates.push([entity, { status: 'unreachable' }]);
          updates.push([entity, sample.reading, sample.observedAt]);
          last = sample;
        }
        if (last) batches.push([entry, last]);
      }
      if (!entry.timestamped && at - entry.at > collectorTimeout &&
          (entry.samples.length || status.get(entity)?.status !== 'unreachable')) updates.push([entity, { status: 'unreachable' }]);
    }
    const pending = journal.pending.filter((item) => !item.recorded || at - (item.requestedAt ?? item.at) < reviewWindow);
    let recent = (journal.recent ?? []).filter((item) => at - item.at <= finishRetention);
    let creditSamples = (journal.creditSamples ?? []).filter((item) => at - item.at < reviewWindow);
    let creditExits = (journal.creditExits ?? []).filter((item) => at - item.at < reviewWindow);
    const reviews = (journal.reviews ?? []).filter((item) => at - item.at < reviewWindow);
    let missed = (journal.missed ?? []).filter((item) => at - item.at < day);
    let changed = missed.length !== (journal.missed?.length ?? 0) || pending.length !== journal.pending.length || reviews.length !== (journal.reviews?.length ?? 0);
    changed ||= recent.length !== (journal.recent?.length ?? 0) || creditSamples.length !== (journal.creditSamples?.length ?? 0) ||
      creditExits.length !== (journal.creditExits?.length ?? 0);
    const finished = [];
    function queueCompletion(owner, entity, completed, watchedAt, reason) {
      // Searchable watches already in history must never consume the unsaved finish buffer.
      if (pending.length >= 1000 && pending.filter((item) => !item.recorded && item.owner === owner).length >= 1000) {
        throw new UserError(503, 'Sauvegarde des visionnages momentanément indisponible.');
      }
      const item = { id: completed.id, at: watchedAt, next: at, owner, entity, media: completed.media,
        observedSeconds: completed.observed, ...(completed.recovered && { recovered: true }) };
      const finish = { ...item, startedAt: completed.startedAt };
      creditExits = withoutWatch(creditExits, owner, completed.id);
      missed = withoutWatch(missed, owner, completed.id);
      changed = true;
      affected.add(owner);
      if (duplicateFinish(recent, finish)) {
        decisions.push({ owner, id: completed.id, outcome: 'duplicate', reason });
        logger.log('debug', 'playback.duplicate_reader', { accountId: owner, watchId: completed.id });
        return;
      }
      recent = rememberFinish(recent, finish);
      decisions.push({ owner, id: completed.id, outcome: completed.recovered ? 'recovered' : 'confirmed', reason, media: completed.media });
      pending.push(item);
      finished.push(item);
      logger.log('debug', 'playback.completion_detected', {
        accountId: owner, device: pushes.get(entity)?.device ?? entity, watchId: completed.id, reason, ...mediaFields(completed.media),
      });
    }
    for (const update of updates) {
      if (!update) continue;
      const [entity, snapshot, observedAt] = update;
      const owner = owners.get(entity).id;
      if (privateSample(owner, observedAt ?? snapshot.at)) continue;
      affected.add(owner);
      if (!entity.startsWith('push:') && !explicitPlayers.has(entity) && !discovered.has(entity)) {
        homeArtwork.delete(entity);
        status.delete(entity);
        liveRecognition.delete(entity);
        if (players[entity]) {
          delete players[entity];
          changed = true;
        }
        continue;
      }
      const saved = players[entity]?.owner === owner ? players[entity] : undefined;
      let previous = saved?.session;
      // The weekly selection may have loaded since the last credits sample.
      if (previous?.media?.episodeLookup && !previous.media.episode && snapshot.identity !== previous.identity) {
        const media = numberedAnime(previous.media, owner);
        if (media) previous = { ...previous, media };
      }
      const rawReading = retainTimelineIdentity(snapshot, previous);
      const { canalPreviewId, preview, previewLookup } = rawReading;
      if (!entity.startsWith('push:')) {
        if (canalPreviewId) canalPreview?.prefetch(canalPreviewId);
        if (previewLookup) crunchyrollPreview?.prefetch(previewLookup);
      }
      const cachedCanalEpisode = canalPreviewId && canalPreview?.lookup(canalPreviewId);
      const sameMedia = previous?.identity === rawReading.identity && previous?.media?.episode ? previous.media : undefined;
      const canal = canalPreviewId && matchingCanalEpisode(preview, cachedCanalEpisode ?? sameMedia);
      const anime = crunchyrollMatch(previewLookup, sameMedia) ??
        ((previous?.identity !== rawReading.identity || !status.has(entity)) ? knownAnime(owner, rawReading.media) : undefined);
      const match = canal ?? anime;
      const verified = match && rawReading.media ? { ...rawReading, status: 'observing',
        preview: anime ? { ...preview, ...anime } : preview,
        media: { ...rawReading.media, ...(anime && sameMedia?.tmdb && { tmdb: sameMedia.tmdb, tvdb: sameMedia.tvdb }),
          title: match.title, episode: match.episode,
          episodeTitle: match.episodeTitle, unclassified: false },
      } : retainKnownEpisode(rawReading, previous);
      const reading = recognizePlayingMedia(entity, verified, owners.get(entity), previous);
      if (reading.pictureKey) {
        const picture = homeArtwork.get(entity);
        if (picture?.key === reading.pictureKey && picture.owner === owner) picture.at = at;
        else homeArtwork.set(entity, { owner, key: reading.pictureKey, at, retryAt: 0 });
      } else {
        homeArtwork.delete(entity);
      }
      const previousStatus = status.get(entity);
      const audioOutput = reading.audioOutput ?? (reading.status === 'unreachable' && previousStatus?.audioOutput);
      const label = reading.label ?? (audioOutput ? previousStatus?.label : undefined);
      status.set(entity, { status: reading.status, platform: reading.platform, preview: reading.preview,
        media: reading.media, previewTarget: reading.previewTarget, manufacturer: reading.manufacturer ?? previousStatus?.manufacturer,
        canalPreviewId, sampledAt: reading.sampledAt, lastSignalAt: reading.sampledAt ?? previousStatus?.lastSignalAt, audioOutput, label });
      let session = advancePlayback(previous, reading, settings.interval);
      if (session?.sample?.playing && (session.id !== previous?.id || !previous?.sample?.playing)) {
        if (!session.qualified && !session.observed) {
          session = resumePlayback(session, timeline.resumeRanges?.(owner, entity, reading));
        }
        const resumed = resumeOnReader(players, entity, owner, session);
        if (resumed) {
          session = resumed.session;
          const source = players[resumed.sourceEntity];
          if (source.lastOutcome?.watchId === resumed.sourceId) {
            players[resumed.sourceEntity] = { ...source, lastOutcome: undefined };
          }
          missed = withoutWatch(missed, owner, resumed.sourceId);
          creditExits = withoutWatch(creditExits, owner, resumed.sourceId);
        }
      }
      let decision = completionDecision(previous, session, reading, settings.interval);
      if (decision.reason === 'terminal_without_end_evidence' || decision.reason === 'next_episode' ||
          decision.reason === 'disney_next_episode_after_credits') {
        const evidence = creditsEvidence(previous, reading, settings.interval);
        if (evidence) {
          const item = { ...evidence, owner, entity };
          if (decision.complete) {
            creditSamples = learnCredits(creditSamples, item);
          } else if (!previous.handoff && ['stopped', 'idle'].includes(reading.state) &&
              (!reading.identity || reading.position === 0 || reading.position === previous.sample.position)) {
            if (matchesCredits(creditSamples, item, settings.interval)) {
              decision = { complete: true, reason: 'learned_episode_credits' };
            } else {
              creditExits = addExit(creditExits, item);
            }
          }
        }
      }
      const completed = decision.complete ? previous : undefined;
      const outcome = playbackOutcome(previous, session, reading, decision, saved?.lastOutcome);
      const resumed = reading.playing && !previous?.sample?.playing && session?.id &&
        saved?.lastOutcome?.watchId === session.id && saved.lastOutcome.outcome !== 'confirmed';
      const device = pushes.get(entity)?.device ?? entity;
      const frame = { now: at, owner, entity, device: pushes.get(entity)?.label ?? reading.label ?? device,
        reading, interval: settings.interval };
      const switched = session?.id !== previous?.id;
      if (previous && !previous.qualified && (previous.sample || outcome || reading.identity || session !== previous)) {
        // The primary journal advances even when the optional archive cannot commit a signal.
        if (!switched && session !== previous) session = { ...session, signalSequence: (previous.signalSequence ?? 0) + 1 };
        frames.push({ ...frame, previous, session: switched ? previous : session, switched,
          reason: outcome === 'paused' ? 'paused' : decision.reason,
          outcome: outcome && !completed ? 'unconfirmed' : undefined });
      }
      if (session && switched) {
        session = { ...session, signalSequence: 1 };
        frames.push({ ...frame, session });
      }
      if (previousStatus?.status !== reading.status) {
        logger.log(reading.status === 'unreachable' ? 'warn' : 'debug', 'playback.status_changed', {
          accountId: owner, device, previousStatus: previousStatus?.status, status: reading.status, platform: reading.platform,
        });
      }
      if (session && session.id !== previous?.id) {
        logger.log('debug', 'playback.media_changed', { accountId: owner, device, watchId: session.id,
          previousWatchId: previous?.id, ...mediaFields(session.media), position: session.sample?.position });
      }
      if (logger.enabled('trace')) {
        const last = previous?.handoff ?? previous?.sample;
        logger.log('trace', 'playback.snapshot', { accountId: owner, device,
          state: loggedStates.has(reading.state) ? reading.state : undefined, status: reading.status,
          receivedAt: reading.at, ...mediaFields(reading.media), platform: reading.platform, position: reading.position,
          watchId: session?.id, previousWatchId: previous?.id, previousPosition: last?.position, previousObserved: previous?.observed,
          nearCredits: last?.movingAtCredits, reachedEnd: last?.reachedEnd, carriedAcrossHandoff: Boolean(previous?.handoff),
          reason: decision.reason, completed: Boolean(completed) });
      }
      if (completed) {
        queueCompletion(owner, entity, session.id === completed.id ? { ...completed, observed: session.observed } : completed,
          reading.at, decision.reason);
        if (session.id === completed.id) session = { ...session, qualified: true };
      }
      const activeAt = reading.status === 'unreachable' ? saved?.activeAt : reading.playing ? reading.at : undefined;
      if (session !== previous || outcome || resumed || observedAt !== undefined || (players[entity] && !saved) ||
          (saved?.activeAt !== undefined && activeAt === undefined) || activeAt - (saved?.activeAt ?? 0) >= 30000) {
        const coverage = decision.reason === 'insufficient_credits_coverage' && Number.isFinite(previous.observed) ?
          { percent: Math.floor(previous.observed / previous.media.duration * 100), minimum: minimumCreditsCoverage } : undefined;
        const lastOutcome = outcome ? { watchId: previous.id, at: reading.at, outcome, title: previous.media.title,
          episode: previous.media.episode, coverage } : resumed ? undefined : saved?.lastOutcome;
        let autoplay = saved?.autoplay;
        const last = previous?.handoff ?? previous?.sample;
        if (crunchyrollPreview && decision.reason === 'different_media_without_end' && reading.playing && last?.movingAtCredits &&
            needsAnimeNumbering(previous.media, reading)) {
          // Keep the original transition out of the watch queue until both numbers agree.
          deferAnime(reviews, owner, entity, autoplay, at);
          autoplay = { id: previous.id, startedAt: previous.startedAt, followingId: session.id,
            observed: previous.observed, at: reading.at, media: previous.media, next: reading.media, position: reading.position };
        }
        // Preserve the actual transition, never infer a watch from a missing episode in a sequence.
        if (autoplay?.id !== previous?.id && decision.reason === 'different_media_without_end' && reading.playing &&
            (last?.movingAtCredits || last?.movingAtEnd) && previous.media.platform === reading.platform &&
            reading.position <= Math.min(30, reading.media.duration * 0.1) &&
            [previous.media, reading.media].every((item) => item.episode || item.episodeHint || item.canalLookup) &&
            (!previous.media.episode || !reading.media.episode) &&
            reviews.filter((item) => item.owner === owner).length < reviewLimit) {
          reviews.push({ id: previous.id, owner, entity, startedAt: previous.startedAt, at: reading.at, next: at, observed: previous.observed,
            media: previous.media, following: reading.media, followingId: session.id, position: reading.position });
          logger.log('debug', 'playback.review_queued', { accountId: owner, watchId: previous.id });
        }
        if (resumed) {
          missed = withoutWatch(missed, owner, session.id);
          creditExits = withoutWatch(creditExits, owner, session.id);
        }
        if (outcome && !completed) {
          missed.unshift({ owner, id: previous.id, at: reading.at, device, platform: previous.media.platform,
            title: previous.media.title, episode: previous.media.episode, position: last?.position,
            duration: previous.media.duration, observed: previous.observed, coverage,
            reason: outcome === 'paused' ? 'paused' : decision.reason });
          if (previous.observed >= previous.media.duration * minimumCreditsCoverage / 100) {
            logger.log('info', 'playback.unconfirmed_exit', { accountId: owner, device, watchId: previous.id,
              reason: missed[0].reason, position: last?.position, observed: previous.observed, ...mediaFields(previous.media) });
          }
          let kept = 0;
          missed = missed.filter((item) => item.owner !== owner || ++kept <= 20);
        }
        players[entity] = { owner, session, activeAt, observedAt: observedAt ?? saved?.observedAt, lastOutcome, autoplay };
        changed = true;
      }
    }
    if (!pushOnly) for (const [entity, player] of Object.entries(players)) {
      const handoff = player.autoplay;
      if (!handoff || isPrivate(player.owner)) continue;
      let lastOutcome = player.lastOutcome;
      if (at - handoff.at <= autoplayLookupWindow) {
        crunchyrollPreview?.prefetch(handoff.media.episodeLookup);
        crunchyrollPreview?.prefetch(handoff.next.episodeLookup);
        const media = numberedAnime(handoff.media, player.owner);
        const next = numberedAnime(handoff.next, player.owner);
        if (!media || !next) continue;
        if (startsNextEpisode(media, { media: next, platform: next.platform, position: handoff.position })) {
          queueCompletion(player.owner, entity, { ...handoff, media }, handoff.at, 'next_episode_after_lookup');
          if (lastOutcome?.watchId === handoff.id) {
            lastOutcome = { ...lastOutcome, outcome: 'confirmed', title: media.title, episode: media.episode };
          }
        }
      } else deferAnime(reviews, player.owner, entity, handoff, at);
      players[entity] = { ...player, autoplay: undefined, lastOutcome };
      changed = true;
    }
    if (!pushOnly) for (const item of creditExits) {
      if (isPrivate(item.owner) || !matchesCredits(creditSamples, item, settings.interval)) continue;
      queueCompletion(item.owner, item.entity, { ...item, recovered: true }, item.at, 'recovered_episode_credits');
      const player = players[item.entity];
      if (player?.owner === item.owner && player.lastOutcome?.watchId === item.id) {
        players[item.entity] = { ...player, lastOutcome: { ...player.lastOutcome, outcome: 'confirmed' },
          session: player.session?.id === item.id ? { ...player.session, qualified: true } : player.session };
      }
    }
    if (changed) {
      const observed = { players, pending, creditsReviewed: journal.creditsReviewed,
        ...(recent.length && { recent }), ...(creditExits.length && { creditExits }), ...(creditSamples.length && { creditSamples }),
        ...(missed.length && { missed }), ...(reviews.length && { reviews }) };
      await saveJson(file, observed, { flush: finished.length > 0 });
      journal = observed;
    }
    timeline.commit(frames, decisions);
    for (const owner of affected) onChange(owner);
    for (const [entry, last] of batches) {
      // Acknowledge the saved batch without removing snapshots received during the write.
      const end = entry.samples.indexOf(last);
      if (end !== -1) entry.samples.splice(0, end + 1);
    }
    return finished;
  }

  function observationOwner(item, owners) {
    if (isPrivate(item.owner)) return;
    const owner = owners.get(item.entity);
    return owner?.id === item.owner ? owner : findOwner?.(item.owner);
  }

  function watchObservation(item) {
    return { ...item.media, ...(item.recovered && { recovered: true }), observedSeconds: item.observedSeconds, id: item.id, watchedAt: new Date(item.at).toISOString() };
  }

  function crunchyrollMatch(query, known) {
    if (!query) return;
    const match = known?.episode ? known : crunchyrollPreview?.lookup(query);
    if (known?.episode && ((query.season !== undefined && query.season !== known.episode.season) ||
        (query.number !== undefined && query.number !== known.episode.number))) return;
    if (match) return { title: match.title, episode: match.episode, episodeTitle: query.episodeTitle };
  }

  function knownAnime(owner, media) {
    if (!media?.episode && media?.episodeLookup && crunchyrollPreview?.available?.() === false) {
      return timeline.knownEpisode?.(owner, media, crunchyrollPreview.retainedMatch?.(media.episodeLookup));
    }
  }

  function numberedAnime(media, owner) {
    if (media.episode) return media;
    const match = crunchyrollMatch(media.episodeLookup) ?? knownAnime(owner, media);
    if (match) return { ...media, ...match, unclassified: false };
  }

  function providerEpisode(media, owner) {
    if (media.episode) return;
    const canal = media.canalLookup && matchingCanalEpisode(
      { episode: media.canalLookup }, canalPreview?.lookup(media.canalLookup.id));
    if (canal) return canal;
    return crunchyrollMatch(media.episodeLookup) ?? knownAnime(owner, media);
  }

  function markIgnored(players, item) {
    const player = players[item.entity];
    if (player?.owner === item.owner && player.lastOutcome?.watchId === item.id) {
      players[item.entity] = { ...player, lastOutcome: { ...player.lastOutcome, outcome: 'ignored' } };
    }
  }

  // Each queued object represents one version of a watch for one account. A retry or edit
  // replaces it. Results for a removed or superseded version must never change its replacement.
  async function commitWatches(results) {
    if (!results.size) return;
    await serializeJournal(async () => {
      const players = { ...journal.players };
      const changes = [];
      const affected = new Set();
      const pending = [];
      for (const item of journal.pending) {
        const result = results.get(item);
        if (!result) {
          pending.push(item);
          continue;
        }
        affected.add(item.owner);
        if (result.pending) pending.push(result.pending);
        if (result.ignored) markIgnored(players, item);
        if (result.ignored || result.media) changes.push({ owner: item.owner, id: item.id,
          outcome: result.ignored ? 'ignored' : undefined, media: result.media });
      }
      if (!affected.size) return;
      const updated = { ...journal, players, pending };
      await saveJson(file, updated);
      journal = updated;
      timeline.commit([], changes);
      for (const owner of affected) onChange(owner);
    });
  }

  const saving = new Set();

  async function saveCompletedWatches(owners, items = journal.pending) {
    const batch = [];
    for (const item of items) {
      if (saving.size >= 16) break;
      if (item.recorded || saving.has(item)) continue;
      const owner = observationOwner(item, owners);
      if (!owner) continue;
      saving.add(item);
      batch.push({ owner, item });
    }
    if (!batch.length) return;
    try {
      // Workspace queues can wait for remote trackers. Keep the shared journal writable.
      const recorded = new Map();
      await Promise.all(batch.map(async ({ owner, item }) => {
        try {
          const match = providerEpisode(item.media, item.owner);
          const media = match ? { ...item.media, ...match, unclassified: false } : item.media;
          const result = await record(owner, watchObservation({ ...item, media }), !media.tmdb);
          const searchable = !media.unclassified || media.episodeHint || media.episodeLookup || media.canalLookup || media.mediaKindUnknown;
          const ignored = result === 'ignored';
          const pending = !ignored && !media.tmdb && searchable ? { ...item, media, recorded: true,
            ...(result === 'awaiting-title' && { awaitingTitle: true }) } : undefined;
          recorded.set(item, { media, ignored, pending });
        } catch (error) {
          logger.log('error', 'playback.persistence_failed', { accountId: item.owner, watchId: item.id, ...errorFields(error) });
        }
      }));
      await commitWatches(recorded);
    } finally {
      for (const { item } of batch) saving.delete(item);
    }
  }

  async function loadProviderEpisode(media, owner) {
    if (media.episode) return {};
    if (media.canalLookup) await canalPreview?.prefetch(media.canalLookup.id);
    const episode = providerEpisode(media, owner);
    if (episode || !media.episodeLookup) return { episode };
    try {
      if (crunchyrollPreview?.ensureReady) await crunchyrollPreview.ensureReady(media.episodeLookup);
      else await crunchyrollPreview?.prefetch(media.episodeLookup);
    } catch (error) {
      // A second catalog may still resolve the episode without contacting this provider.
      logger.log('debug', 'catalog.preview_unavailable', errorFields(error));
      return { error };
    }
    return { episode: providerEpisode(media, owner) };
  }

  async function reviewEpisode(media, owner) {
    if (media.episode) return media;
    const preview = await loadProviderEpisode(media, owner.id);
    const match = preview.episode ?? ((media.episodeHint || media.episodeLookup) && await resolve?.(media, owner));
    if (!match?.episode && preview.error) throw preview.error;
    const absolute = media.platform === 'Crunchyroll' && media.episodeHint?.season === undefined &&
      media.episodeHint?.number !== undefined && match?.absoluteNumber === media.episodeHint.number;
    if (!match?.episode || (media.episodeLookup && !match.title) || (media.episodeHint?.season !== undefined && media.episodeHint.season !== match.episode.season) ||
        (media.episodeHint?.number !== undefined && media.episodeHint.number !== match.episode.number && !absolute)) return;
    return { ...media, ...match, unclassified: false };
  }

  async function reviewTransitions(owners) {
    const now = clock();
    let count = 0;
    for (const item of journal.reviews ?? []) {
      if (count >= 3 || shutdownSignal?.aborted) return;
      if (item.next > now || now - item.at >= reviewWindow) continue;
      const owner = observationOwner(item, owners);
      if (!owner) continue;
      count++;
      const player = journal.players[item.entity];
      const next = player?.owner === owner.id && player.session?.id === item.followingId &&
        player.session.media.episode ? player.session.media : item.following;
      let media, following;
      let failure;
      try {
        media = await reviewEpisode(item.media, owner);
        following = await reviewEpisode(next, owner);
      } catch (error) {
        failure = catalogFailure(error);
        logger.log('debug', 'playback.review_failed', { accountId: owner.id, watchId: item.id, ...errorFields(error) });
      }
      if (shutdownSignal?.aborted) return;
      if (isPrivate(item.owner)) continue;
      const confirmed = media && following && startsNextEpisode(media, {
        media: following, platform: following.platform, position: item.position,
      });
      // Re-read under the journal lock after external lookups. Move confirmed items atomically.
      await serializeJournal(async () => {
        if (!journal.reviews?.includes(item) || clock() - item.at >= reviewWindow) return;
        const decisions = [];
        const reviews = journal.reviews.filter((candidate) => candidate !== item);
        const updated = { ...journal, reviews };
        if (!media || !following) {
          reviews.push({ ...item, media: media ?? item.media, following: following ?? item.following,
            lookup: failure?.lookup, next: failure?.retryAt ?? now + reviewDelay(now - item.at) });
        } else if (confirmed) {
          updated.missed = withoutWatch(journal.missed, item.owner, item.id);
          const finish = { ...item, media };
          const duplicate = duplicateFinish(journal.recent ?? [], finish);
          decisions.push({ owner: item.owner, id: item.id, outcome: duplicate ? 'duplicate' : 'recovered',
            reason: 'next_episode_after_lookup', media });
          if (!duplicate) {
            updated.recent = rememberFinish(journal.recent ?? [], finish);
            updated.pending = [...journal.pending, { id: item.id, owner: item.owner, entity: item.entity,
              at: item.at, next: now, media, observedSeconds: item.observed, recovered: true }];
          }
          const current = journal.players[item.entity];
          if (current?.owner === owner.id && current.lastOutcome?.watchId === item.id) {
            updated.players = { ...journal.players, [item.entity]: { ...current, lastOutcome: {
              ...current.lastOutcome, outcome: 'confirmed', title: media.title, episode: media.episode,
            } } };
          }
        }
        await saveJson(file, updated);
        journal = updated;
        timeline.commit([], decisions);
        onChange(item.owner);
      });
      if (confirmed) {
        logger.log('info', 'playback.review_confirmed', { accountId: owner.id, watchId: item.id });
        await saveCompletedWatches(owners);
      }
    }
  }

  const identifying = new Set();

  function identificationRequest(owner, watch, correction, current) {
    const now = clock();
    const limited = current?.rateLimited && current.next > now;
    // Discard native titles and episode hints after an edit, but keep the measured runtime.
    const media = !correction && current ? current.media : {
      platform: watch.platform, title: watch.title, episode: watch.episode,
      duration: watch.duration ?? current?.media.duration ?? timeline.duration?.(owner, watch.id),
      mediaKindUnknown: watch.type === 'unknown' || undefined,
    };
    return { id: watch.id, owner, entity: current?.entity, media, recorded: true,
      at: Date.parse(watch.watchedAt), requestedAt: watch.catalogRequestedAt ?? now,
      observedSeconds: watch.observedSeconds, recovered: watch.recovered,
      correction, expectedTmdb: watch.ids.tmdb, next: limited ? current.next : now,
      ...(limited && { rateLimited: true, lookup: 'rate-limited' }) };
  }

  // SQLite commits the edit before the shared file is saved. Repair only missing or stale requests.
  function restoreCorrections(corrections) {
    if (!corrections.length) return;
    const pending = new Map(journal.pending.map((item, index) => [watchKey(item.owner, item.id), index]));
    for (const { owner, watch, correction } of corrections) {
      const index = pending.get(watchKey(owner, watch.id));
      const current = journal.pending[index];
      if (current?.correction === correction) continue;
      const item = identificationRequest(owner, watch, correction, current);
      if (index === undefined) journal.pending.push(item);
      else journal.pending[index] = item;
    }
  }

  async function requestIdentification(owner, watch, correction) {
    const item = await serializeJournal(async () => {
      const current = journal.pending.find((entry) => entry.owner === owner.id && entry.id === watch.id);
      if (current && current.correction === correction) {
        if (identifying.has(current)) return;
        if (current.rateLimited && current.next > clock()) {
          throw new UserError(429, 'Le catalogue impose encore un délai avant la prochaine recherche.');
        }
      }
      const requested = identificationRequest(owner.id, watch, correction, current);
      const updated = { ...journal, pending: [requested, ...journal.pending.filter((entry) => entry !== current)] };
      try {
        await saveJson(file, updated);
      } catch (error) {
        if (!correction) throw error;
        // The account still holds a durable request. Keep it runnable even during a file outage.
        logger.log('warn', 'catalog.journal_deferred', { accountId: owner.id, watchId: watch.id, ...errorFields(error) });
      }
      journal = updated;
      return requested;
    });
    if (!item) return;
    // Run just this lookup, outside both write queues. Do not poll devices or advance other users' deadlines.
    void identifyPending(new Map(), item).catch((error) =>
      logger.log('error', 'catalog.tick_failed', errorFields(error)));
    onChange(owner.id);
  }

  async function identifyWatch(item, owner) {
    const fields = { accountId: item.owner, watchId: item.id };
    let match;
    let retryAt;
    let lookup = item.media.mediaKindUnknown && !item.media.episode && !item.media.canalLookup ?
      'title-only' : 'no-match';
    logger.log('debug', 'catalog.lookup_started', { ...fields, ...mediaFields(item.media) });
    try {
      const { episode, error } = await loadProviderEpisode(item.media, owner.id);
      if (error) ({ lookup, retryAt } = catalogFailure(error));
      const media = episode ? { ...item.media, ...episode, unclassified: false } : item.media;
      if (isPrivate(item.owner)) return;
      if (episode && item.awaitingTitle) {
        const result = await record(owner, watchObservation({ ...item, media }), true);
        if (result === 'ignored') return { ignored: true };
      }
      const identity = await resolve?.(media, owner);
      if (identity && (!media.episodeLookup || media.episode || (identity.title && identity.episode))) {
        if (item.correction) match = { tmdb: identity.tmdb, tvdb: identity.tvdb, anime: identity.anime };
        else match = episode ? { ...episode, ...identity } : identity;
      }
    } catch (error) {
      if (shutdownSignal?.aborted) return;
      ({ lookup, retryAt } = catalogFailure(error));
      logger.log('warn', 'catalog.lookup_failed', { ...fields, retryAt, ...errorFields(error) });
    }
    if (shutdownSignal?.aborted || isPrivate(item.owner)) return;
    // A supplied ID is authoritative. Only add identifiers for a matching result.
    if (item.expectedTmdb && String(match?.tmdb) !== item.expectedTmdb && !retryAt) {
      match = { tmdb: item.expectedTmdb };
    }
    if (match) {
      try {
        const result = await record(owner, { ...watchObservation(item), ...match }, false, item.correction);
        if (result === 'ignored') return { ignored: true };
        if (result === false) return {};
        return { media: { ...item.media, ...match, unclassified: false } };
      } catch (error) {
        lookup = 'save-failed';
        logger.log('error', 'catalog.persistence_failed', { ...fields, ...errorFields(error) });
      }
    }
    const now = clock();
    const next = retryAt === undefined ? now + reviewDelay(now - (item.requestedAt ?? item.at)) : Math.max(now, retryAt);
    logger.log('debug', 'catalog.retry_scheduled', { ...fields, retryAt: next });
    return { pending: { ...item, lookup, rateLimited: lookup === 'rate-limited', next } };
  }

  async function identifyPending(owners, requested) {
    if (!requested && findIdentifiedWatches) await clearIdentifiedWatches(owners);
    const at = clock();
    const results = new Map();
    const items = requested ? [requested] : journal.pending;
    try {
      for (const item of items) {
        if (shutdownSignal?.aborted || results.size >= 4) break;
        if (!item.recorded || item.next > at || identifying.has(item)) continue;
        if (items !== journal.pending && !journal.pending.includes(item)) continue;
        const owner = observationOwner(item, owners);
        if (!owner) continue;
        identifying.add(item);
        results.set(item, undefined);
        results.set(item, await identifyWatch(item, owner));
      }
      await commitWatches(results);
    } finally {
      for (const item of results.keys()) identifying.delete(item);
    }
  }

  async function clearIdentifiedWatches(owners) {
    const queued = new Map();
    const checked = new Set();
    for (const item of journal.pending) {
      if (!item.recorded || identifying.has(item)) continue;
      const owner = observationOwner(item, owners);
      if (!owner) continue;
      if (!queued.has(owner.id)) queued.set(owner.id, { owner, ids: new Set() });
      queued.get(owner.id).ids.add(item.id);
      checked.add(item);
    }
    const identified = new Map();
    for (const { owner, ids } of queued.values()) {
      try {
        const matches = await findIdentifiedWatches(owner, ids);
        if (matches.size) identified.set(owner.id, matches);
      } catch (error) {
        logger.log('error', 'catalog.reconcile_failed', { accountId: owner.id, ...errorFields(error) });
      }
    }
    if (!identified.size) return;
    await serializeJournal(async () => {
      const pending = journal.pending.filter((item) => !checked.has(item) || !identified.get(item.owner)?.has(item.id));
      if (pending.length === journal.pending.length) return;
      const observed = { ...journal, pending };
      await saveJson(file, observed);
      journal = observed;
      for (const owner of identified.keys()) onChange(owner);
    });
  }

  async function tick({ waitForCatalog = true } = {}) {
    let owners;
    try { owners = await capture(); }
    catch (error) {
      // Drain already durable finishes even when a full buffer rejects a new sample.
      await saveCompletedWatches(new Map());
      throw error;
    }
    await processCompletedWatches(owners);
    if (waitForCatalog) await catalogWork;
  }

  async function processCompletedWatches(owners, items) {
    await saveCompletedWatches(owners, items);
    if (!catalogWork && !shutdownSignal?.aborted) {
      catalogWork = identifyPending(owners).then(() => reviewTransitions(owners)).finally(() => { catalogWork = undefined; });
      void catalogWork.catch((error) => logger.log('error', 'catalog.tick_failed', errorFields(error)));
    }
  }

  function start() {
    if (running) return;
    running = true;
    async function cycle() {
      if (shutdownSignal?.aborted) return;
      try { await tick({ waitForCatalog: false }); }
      catch (error) { logger.log('error', 'playback.tick_failed', errorFields(error)); }
      finally {
        if (!shutdownSignal?.aborted) setTimeout(cycle, settings.interval * 1000).unref();
      }
    }
    void cycle();
  }

  async function flush() {
    // Persist queued observations without polling devices or manufacturing a stop signal.
    const owners = new Map();
    await serializeJournal(() => saveObservations(owners, [], { pushOnly: true }));
    await saveCompletedWatches(owners);
  }

  function view(user) {
    if (isPrivate(user.id)) return [];
    const now = clock();
    const own = settings.players.filter(([, owner]) => user.provider === 'local' && owner === user.username)
      .map(([entity]) => [entity, entity]);
    if (user.provider === 'local' && user.username === settings.discoveryOwner) {
      for (const entity of discovered) own.push([entity, entity]);
    }
    for (const [entity, entry] of pushes) {
      if (user.id === entry.user.id && !expiredReader(entry, now)) own.push([entity, entry.device]);
    }
    if (!own.length) return [];
    const unresolved = new Map();
    for (const item of journal.pending) {
      if (item.recorded && item.owner === user.id) {
        unresolved.set(item.entity, (unresolved.get(item.entity) ?? 0) + 1);
      }
    }
    return own.map(([key, entity]) => {
      const entry = pushes.get(key);
      const report = entry?.latest ?? status.get(key);
      const sampledAt = entry?.sampledAt ?? report?.sampledAt;
      const age = Number.isFinite(sampledAt) ? Math.max(0, now - sampledAt) : undefined;
      const maxAge = entry ? collectorTimeout : homeAssistantTimeout;
      const saved = journal.players[key]?.owner === user.id ? journal.players[key] : undefined;
      const stableReport = retainTimelineIdentity(report, saved?.session);
      const recognition = liveRecognition.get(key);
      const resolved = recognition?.identity === stableReport?.identity ? recognition?.match : undefined;
      const known = saved?.session?.identity === stableReport?.identity ? saved?.session?.media : undefined;
      const reading = age > maxAge ?
        { status: 'unreachable', label: report.label, audioOutput: report.audioOutput } :
        applyMediaMatch(retainKnownEpisode(stableReport, saved?.session), resolved ?? known);
      const { status: playerStatus = 'waiting', platform } = reading ?? {};
      const match = crunchyrollMatch(reading?.previewLookup, known);
      let preview = reading?.preview;
      const canal = reading?.canalPreviewId && matchingCanalEpisode(preview, canalPreview?.lookup(reading.canalPreviewId));
      if (match) preview = { ...preview, ...match };
      if (canal) {
        const nativeTitle = preview.episodeTitle;
        preview = { ...preview, ...canal, episodeTitle: nativeTitle && !/^[eé]pisode\s+\d+$/i.test(nativeTitle) ?
          nativeTitle : canal.episodeTitle };
      }
      const progressAgeMs = preview?.state === 'playing' && preview.progress ? age : undefined;
      const progressMaxAgeMs = progressAgeMs === undefined ? undefined : maxAge;
      const audioOutput = entry?.audioOutput || reading?.audioOutput || playerStatus === 'audio-output' || undefined;
      const artworkKey = entry?.artwork ? entry.artworkKey : currentHomeArtwork(user, key)?.key;
      const lastSignalAt = entry?.sampledAt ?? report?.lastSignalAt ?? saved?.observedAt;
      const lastOutcome = saved?.lastOutcome;
      const lastMedia = lastOutcome && lastOutcome.watchId === saved?.session?.id ? saved.session.media : undefined;
      const verifying = (saved?.autoplay && saved.autoplay.id === lastOutcome?.watchId &&
        now - saved.autoplay.at <= autoplayLookupWindow) || journal.reviews?.some((item) =>
        item.owner === user.id && item.entity === key && item.id === lastOutcome?.watchId);
      const label = entry?.label ?? reading?.label;
      const brand = readerBrand(entity, label, entry?.manufacturer ?? report?.manufacturer);
      const tracking = preview && !audioOutput && (trackingTarget(
        match || canal ? { ...reading.media, ...(match ?? canal) } : reading.media) ?? reading.previewTarget);
      return { entity, label, brand, status: match ? 'observing' : playerStatus, platform, preview,
        ...(tracking && { tracking }),
        progressAgeMs, progressMaxAgeMs, audioOutput,
        lastSignalAt: Number.isFinite(lastSignalAt) ? new Date(lastSignalAt).toISOString() : undefined,
        lastOutcome: lastOutcome && now - lastOutcome.at <= day ?
          { at: new Date(lastOutcome.at).toISOString(), outcome: verifying ? 'verifying' : lastOutcome.outcome,
            title: lastOutcome.title ?? lastMedia?.title, episode: lastOutcome.episode ?? lastMedia?.episode,
            coverage: lastOutcome.coverage } : undefined,
        artworkKey: preview ? artworkKey : undefined,
        unresolved: unresolved.get(key) ?? 0 };
    });
  }

  function catalogStatus(user, events) {
    const catalogRetries = {};
    const catalogDiagnostics = {};
    const status = { catalogRetries, catalogDiagnostics };
    if (isPrivate(user.id)) return status;
    const pending = new Map();
    for (const event of events) {
      if (event.catalogPending) pending.set(event.id, event);
    }
    if (!pending.size) return status;
    const now = clock();
    for (const item of journal.pending) {
      if (item.owner !== user.id || !pending.has(item.id)) continue;
      const retryAt = item.next > now ? new Date(item.next).toISOString() : undefined;
      if (item.rateLimited && retryAt) catalogRetries[item.id] = retryAt;
      if (!item.recorded) continue;
      catalogDiagnostics[item.id] = identifying.has(item) ? { state: 'identifying' } :
        { state: item.lookup ?? (item.rateLimited ? 'rate-limited' : 'queued'), retryAt };
      pending.delete(item.id);
      if (!pending.size) break;
    }
    for (const [id, { type, watchedAt }] of pending) {
      const expired = now - Date.parse(watchedAt) >= reviewWindow;
      catalogDiagnostics[id] = { state: type === 'unknown' ? 'metadata' : expired ? 'expired' : 'queued' };
    }
    return status;
  }

  function interruptedReaders(user) {
    if (isPrivate(user.id)) return [];
    const now = clock();
    return Object.entries(journal.players).filter(([entity, player]) =>
      player.owner === user.id && entity.startsWith('push:') && Number.isFinite(player.activeAt) &&
      now - player.activeAt >= 60000 && now - player.activeAt < day)
      .map(([entity]) => entity.slice(entity.lastIndexOf(':') + 1));
  }

  function waiting(user) {
    return isPrivate(user.id) ? { count: 0, blocked: 0, items: [] } : waitingFor(journal, user.id, clock());
  }

  function health(user) {
    if (isPrivate(user.id)) return { missed: [], identifying: 0, saving: 0, reviewing: 0, interrupted: [] };
    const items = journal.pending.filter((item) => item.owner === user.id);
    const now = clock();
    const checking = new Map((journal.reviews ?? []).filter((item) => item.owner === user.id && now - item.at < reviewWindow)
      .map((item) => [item.id, item.next]));
    for (const player of Object.values(journal.players)) {
      if (player.owner === user.id && player.autoplay) checking.set(player.autoplay.id, now);
    }
    const missed = (journal.missed ?? []).filter((entry) => entry.owner === user.id && now - entry.at < day)
      .map(({ owner, id, ...entry }) => ({ ...entry, retryAt: checking.get(id) }));
    return { missed, identifying: items.filter((item) => item.recorded).length, saving: items.filter((item) => !item.recorded).length,
      reviewing: checking.size,
      interrupted: interruptedReaders(user) };
  }

  return { start, tick, flush, push, ingest, view, health, waiting, requestIdentification, timeline: timeline.view, clearPrivatePlayback, interruptedReaders,
    catalogStatus, catalogRetries: (user, events) => catalogStatus(user, events).catalogRetries,
    catalogDiagnostics: (user, events) => catalogStatus(user, events).catalogDiagnostics,
    setArtwork, storeArtwork, getArtwork,
    needsArtwork: (user, device, key) => {
      const entry = artworkEntry(user, device, key);
      return Boolean(entry && !entry.artwork);
    },
  };
}

function homeAssistantReading(entity, at, aliases) {
  if (typeof entity?.state !== 'string') return { status: 'unreachable' };
  const attributes = entity.attributes ?? {};
  const label = boundedText(attributes.friendly_name) || undefined;
  const deviceClass = boundedText(attributes.device_class);
  if (deviceClass === 'speaker') {
    return { status: unavailableStates.has(entity.state) ? 'unreachable' : 'audio-output', audioOutput: true, label, sampledAt: at };
  }
  const reading = readPlayback(entity, at, aliases);
  const picture = [attributes.entity_picture_local, attributes.entity_picture]
    .find((value) => typeof value === 'string' && value.length <= 8192 && value.trim());
  const { title, episodeTitle, episode } = reading.preview ?? {};
  const pictureKey = reading.preview && picture ? createHash('sha256').update(JSON.stringify([
    picture, title, episodeTitle, episode, boundedText(attributes.media_content_id), reading.platform, reading.preview.app,
  ])).digest('hex') : undefined;
  return { ...reading, label, manufacturer: boundedText(attributes.manufacturer) || undefined,
    pictureKey, sampledAt: at, audioOutput: deviceClass ? false : undefined };
}

async function fetchHomeArtwork(config, entity) {
  try {
    const response = await fetch(`${config.url}/api/media_player_proxy/${entity}`, {
      headers: { Authorization: `Bearer ${config.token}`, Accept: 'image/jpeg, image/png' },
      redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!imageSignatures.has(type)) {
      await response.body?.cancel();
      return undefined;
    }
    return validatedArtwork(type, await readResponseBytes(response, homeArtworkLimit), homeArtworkLimit);
  } catch {
    return undefined;
  }
}

async function homeAssistantJson(config, path, maxBytes) {
  const response = await fetch(`${config.url}/api/states${path}`, {
    headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  return readJsonResponse(response, maxBytes);
}

async function readEntity(config, entity) {
  const parsed = await homeAssistantJson(config, `/${entity}`, 256 * 1024);
  if (parsed.entity_id !== entity) throw new Error('Home Assistant returned a different entity');
  return parsed;
}

async function readMediaPlayers(config) {
  const states = await homeAssistantJson(config, '', 8 * 1024 * 1024);
  if (!Array.isArray(states)) throw new Error('Home Assistant states must be an array');
  return new Map(states.filter((state) => typeof state?.entity_id === 'string' && haEntityPattern.test(state.entity_id))
    .map((state) => [state.entity_id, state]));
}

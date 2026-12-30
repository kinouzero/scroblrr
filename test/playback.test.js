import { savedHistory } from './helpers/history.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CatalogIncompleteError, createCanalPreviewCatalog, createCatalogResolver, createCrunchyrollPreviewCatalog, openCatalog } from '../catalog.js';
import { channelSearch } from './helpers/prime.js';
import { openLogger } from '../logger.js';
import { advancePlayback, openPlaybackMonitor, readPlayback } from '../playback.js';
import { openWorkspace as openAccountWorkspace } from '../workspace.js';

const credentialKey = randomBytes(32);
const openWorkspace = (file, options) => openAccountWorkspace(file, { credentialKey, accountId: 'owner', ...options });

const start = Date.parse('2024-01-01T20:00:00Z');
const entity = (media_position, attributes = {}, state = 'playing') => ({ entity_id: 'media_player.room', state,
  attributes: { app_name: 'Netflix', media_content_type: 'movie', media_title: 'Example', media_tmdb_id: 42,
    media_duration: 100, media_position, ...attributes } });

const episode = (number, position, state = 'playing', extras = {}) => entity(position, {
  app_name: 'Prime Video', media_content_type: 'tvshow', media_series_title: 'Example series',
  media_title: `Episode ${number}`, media_season: 1, media_episode: number, media_series_tmdb_id: 43, ...extras,
}, state);

test('reader logos follow the hardware rather than the playing app', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-brand-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const user = { id: 'owner' };
  const monitor = await openPlaybackMonitor({ file: join(data, 'playback.json') });
  const report = (device, label, manufacturer, state = 'idle') => {
    const attributes = { app_name: 'Apple TV', manufacturer };
    assert.ok(monitor.push(user, { device, label, playback: { state, attributes } }));
    return monitor.view(user).find((reader) => reader.entity === device).brand;
  };
  assert.equal(report('apple-tv-4k', 'Salon'), 'apple');
  assert.equal(report('atv-' + 'e'.repeat(32), 'Chambre', undefined, 'pairing-required'), 'apple');
  assert.equal(report('cast-1', 'Salon', 'Samsung Electronics'), 'samsung');
  assert.equal(report('cast-1', 'Salon', undefined, 'unavailable'), 'samsung');
  assert.equal(report('dlna-2', 'BRAVIA 4K'), 'sony');
  assert.equal(report('dlna-3', '[LG] webOS TV'), 'lg');
  assert.equal(report('android-1', 'Apple TV', 'TCL'), 'tcl');
  assert.equal(report('android-2', 'Apple TV'), undefined);
  assert.equal(report('cast-4', 'Google Cast'), undefined);
  assert.equal(report('dlna-4', 'Living room', '../../unknown'), undefined);
  assert.equal(report('tv', 'Salon', { name: 'Sony' }), undefined);
});

async function workspaceWithDeferredTracker(file, destination, options) {
  const url = 'http://127.0.0.1:1';
  const connection = destination === 'floppy' ? { floppyUrls: [url], envFloppy: { url, key: 'fixture-key' } } :
    { envYamtrack: { url, token: 'fixture-token' } };
  await writeFile(file, JSON.stringify({ deliveryAfter: { [destination]: { url, at: Date.now() + 3600000 } } }));
  return openWorkspace(file, { floppyUrls: [], ...connection, ...options });
}

async function episodeMonitor(t, recordPlayback, logger, crunchyrollPreview, canalPreview) {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-episode-'));
  t.after(() => rm(data, { recursive: true }));
  const user = { id: 'owner', username: 'owner', provider: 'local' };
  const events = [];
  let now;
  const open = () => openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now, logger, crunchyrollPreview, canalPreview,
    findOwner: (id) => id === user.id ? user : undefined,
    resolve: ({ tmdb }) => tmdb ? { tmdb } : undefined, record: async (_, observation) => {
      events.push(observation);
      await recordPlayback?.(observation);
    } });
  let monitor = await open();
  function push(seconds, playback) {
    now = start + seconds * 1000;
    assert.equal(monitor.push(user, { device: 'apple-tv', playback }), true);
  }
  return {
    events,
    push,
    async ingest(seconds, playback, observed = seconds) {
      now = start + seconds * 1000;
      assert.equal(await monitor.ingest(user, { device: 'apple-tv', playback, observedAt: start + observed * 1000 }), true);
    },
    health: (owner = user) => monitor.health(owner),
    view: () => monitor.view(user),
    tick: () => monitor.tick(),
    async restart() { monitor = await open(); },
    async send(seconds, playback) {
      push(seconds, playback);
      await monitor.tick();
    },
  };
}

test('collector finishes save independently and retry a failed write with the original watch ID', { timeout: 5000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-immediate-'));
  const file = join(data, 'playback.json');
  const shutdown = new AbortController();
  const gate = Promise.withResolvers();
  t.after(async () => {
    shutdown.abort();
    gate.resolve();
    await rm(data, { recursive: true });
  });
  let now = start;
  const attempts = [];
  const monitor = await openPlaybackMonitor({ file, clock: () => now, shutdownSignal: shutdown.signal,
    record: async (owner, watch) => {
      attempts.push([owner.id, watch.id, watch.watchedAt]);
      if (attempts.length === 1) {
        await gate.promise;
        throw new Error('Temporary write failure');
      }
    } });
  monitor.start();
  const finish = async (id) => {
    for (const pos of [80, 90, 100, null]) {
      now += 10000;
      const playback = pos === null ? { state: 'idle' } : episode(1, pos);
      assert.equal(await monitor.ingest({ id }, { device: 'tv', observedAt: now, playback }), true);
    }
  };
  await finish('one');
  await t.waitFor(() => assert.equal(attempts.length, 1));
  await finish('two');
  await t.waitFor(async () => {
    assert.deepEqual(attempts.map(([id]) => id), ['one', 'two']);
    assert.deepEqual(JSON.parse(await readFile(file)).pending.map((item) => item.owner), ['one']);
  });
  await monitor.tick();
  assert.equal(attempts.length, 2);
  gate.resolve();
  await monitor.tick();
  assert.deepEqual(attempts[2], attempts[0]);
  assert.deepEqual(JSON.parse(await readFile(file)).pending, []);
});

test('shutdown flushes buffered finishes without polling or treating a playing episode as finished', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-flush-'));
  t.after(() => rm(data, { recursive: true }));
  const file = join(data, 'playback.json');
  const user = { id: 'owner' };
  const events = [];
  let now = start;
  const monitor = await openPlaybackMonitor({ file, clock: () => now, findOwner: () => user,
    config: { players: [['media_player.tv', 'owner']], interval: 12, appAliases: new Map() },
    getOwner: () => user, read: () => assert.fail('Unexpected device poll'),
    record: (_, item) => events.push(item), resolve: () => assert.fail('Unexpected catalog lookup') });
  for (let at = 0; at <= 90; at += 10) {
    now = start + at * 1000;
    for (const device of ['ended', 'active']) {
      assert.equal(monitor.push(user, { device, playback: episode(1, at) }), true);
    }
  }
  now += 4000;
  monitor.push(user, { device: 'ended', playback: { state: 'idle' } });
  await monitor.flush();
  await monitor.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].watchedAt, new Date(now).toISOString());
  const saved = JSON.parse(await readFile(file));
  assert.equal(saved.players['push:owner:active'].session.sample.position, 90);
  assert.equal(saved.players['push:owner:active'].session.sample.playing, true);
  assert.equal(saved.players['push:owner:ended'].session.qualified, true);
});

test('a Crunchyroll native episode id qualifies a credits exit without series metadata', async (t) => {
  const playlist = { prefetch() {}, lookup: () => ({ title: 'Identified series', episode: { season: 1, number: 9 } }) };
  for (const [type, catalog, pause] of [
    ['video', playlist, false], ['video', undefined, false], ['video', playlist, true], ['movie', playlist, false],
  ]) {
    const player = await episodeMonitor(t, undefined, undefined, catalog);
    const attributes = { app_name: 'Crunchyroll', media_content_type: type, media_tmdb_id: undefined,
      media_title: 'Distinct episode title', media_content_id: 'EPISODE-GE00000001JAJP' };
    for (let seconds = 0; seconds <= 90; seconds += 10) await player.ingest(seconds, entity(seconds, attributes));
    if (pause) await player.ingest(92, entity(91, attributes, 'paused'));
    await player.ingest(94, { state: 'idle' });
    await player.restart();
    await player.tick();
    await player.ingest(100, { state: 'idle' });
    await player.tick();
    if (type === 'movie' || pause) {
      assert.deepEqual(player.events, []);
      continue;
    }
    assert.equal(player.events.length, 1);
    assert.equal(player.events[0].watchedAt, new Date(start + 94000).toISOString());
    assert.equal(player.events[0].title, catalog ? 'Identified series' : attributes.media_title);
    assert.equal(player.events[0].unclassified, !catalog);
    assert.deepEqual(player.events[0].episode, catalog ? { season: 1, number: 9 } : undefined);
  }
});

function nativeAnime(number, position, state = 'playing') {
  return entity(position, { app_name: 'Crunchyroll', media_content_type: 'video', media_tmdb_id: undefined,
    media_title: `Distinctive episode title ${number}`, media_content_id: `EPISODE-GE0000000${number}JAJP` }, state);
}

test('Crunchyroll autoplay uses the preview for both episodes even if the first lookup finishes during credits', async (t) => {
  for (const transition of ['direct', 'buffering', 'late', 'other series', 'skipped', 'unknown', 'paused', 'early']) {
    let available = transition !== 'late';
    const preview = { prefetch() {}, lookup({ episodeTitle }) {
      const number = Number(episodeTitle.at(-1));
      if (!available || (number === 2 && transition === 'unknown')) return;
      const title = number === 2 && transition === 'other series' ? 'Other show' : 'Example show';
      return { title, episode: { season: 1, number } };
    } };
    const player = await episodeMonitor(t, undefined, undefined, preview);
    const end = transition === 'early' ? 60 : 90;
    for (let at = 0; at <= end; at += 10) await player.ingest(at, nativeAnime(1, at));
    available = true;
    assert.deepEqual(player.view()[0].preview.episode, { season: 1, number: 1 });
    assert.equal(player.view()[0].status, 'observing');
    if (transition === 'paused') await player.ingest(end + 1, nativeAnime(1, end, 'paused'));
    if (transition === 'buffering') await player.ingest(end + 2, nativeAnime(2, 0, 'buffering'));
    await player.restart();
    const next = transition === 'skipped' ? 3 : 2;
    await player.ingest(end + 4, nativeAnime(next, 0));
    await player.restart();
    await player.tick();
    await player.ingest(end + 8, nativeAnime(next, 4));
    await player.tick();
    if (!['direct', 'buffering', 'late'].includes(transition)) {
      assert.deepEqual(player.events, [], transition);
      continue;
    }
    assert.equal(player.events.length, 1, transition);
    assert.equal(player.events[0].title, 'Example show');
    assert.equal(player.events[0].episodeTitle, 'Distinctive episode title 1');
    assert.deepEqual(player.events[0].episode, { season: 1, number: 1 });
    assert.equal(player.events[0].watchedAt, new Date(start + 94000).toISOString());
  }
});

test('late anime metadata recovers one observed handoff after the fast lookup window', async (t) => {
  let available = false;
  const player = await episodeMonitor(t, undefined, undefined, {
    prefetch() {}, lookup({ episodeTitle }) {
      if (available) return { title: 'Example show', episode: { season: 1, number: Number(episodeTitle.at(-1)) } };
    },
  });
  for (let at = 0; at <= 90; at += 10) await player.ingest(at, nativeAnime(1, at));
  await player.ingest(94, nativeAnime(2, 0));
  await player.tick();
  assert.equal(player.health().missed[0].reason, 'different_media_without_end');
  assert.equal(player.health().missed[0].position, 90);
  assert.deepEqual(player.health({ id: 'other' }).missed, []);
  await player.restart();
  player.push(220, nativeAnime(2, 0, 'paused'));
  await player.tick();
  assert.equal(player.health().reviewing, 1);
  assert.equal(player.events.length, 0);
  available = true;
  await player.restart();
  player.push(830, nativeAnime(2, 0, 'paused'));
  await player.tick();
  await player.tick();
  assert.equal(player.events.length, 1);
  assert.equal(player.events[0].recovered, true);
  assert.equal(player.events[0].episode.number, 1);
  assert.deepEqual(player.health().missed, []);
});

test('a credits transition follows the incomplete catalog deadline across a restart', async (t) => {
  const retryAt = start + 340000;
  let ready = false;
  const player = await episodeMonitor(t, undefined, undefined, {
    prefetch() {},
    async ensureReady() { if (!ready) throw new CatalogIncompleteError(retryAt); },
    lookup: ({ episodeTitle }) => ready ? { title: 'Example show',
      episode: { season: 1, number: Number(episodeTitle.at(-1)) } } : undefined,
  });
  for (let at = 0; at <= 90; at += 10) await player.ingest(at, nativeAnime(1, at));
  await player.ingest(94, nativeAnime(2, 0));
  await player.tick();
  await player.send(220, nativeAnime(2, 0, 'paused'));
  assert.equal(player.health().missed[0].retryAt, retryAt);
  assert.equal(player.events.length, 0);
  await player.restart();
  ready = true;
  await player.send(340, nativeAnime(2, 0, 'paused'));
  await player.tick();
  assert.deepEqual(player.events.map((item) => item.watchedAt), [new Date(start + 94000).toISOString()]);
});

test('late episode numbers confirm only a recorded continuous transition, once across restarts', async (t) => {
  for (const variant of ['continuous', 'delayed', 'skipped', 'seek', 'paused', 'different', 'expired']) {
    const data = await mkdtemp(join(tmpdir(), 'scroblrr-review-'));
    t.after(() => rm(data, { recursive: true, force: true }));
    const user = { id: 'owner' };
    let now = start;
    let available = false;
    const results = [];
    const open = () => openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now,
      findOwner: (id) => id === user.id ? user : undefined,
      resolve: async () => available ? { tmdb: '43', episode: { season: 1, number: 1 } } : undefined,
      record: async (owner, watch) => results.push(watch) });
    let monitor = await open();
    const send = async (second, playback) => {
      now = start + second * 1000;
      await monitor.ingest(user, { device: 'reader', playback, observedAt: now });
    };
    for (let second = 0; second <= 90; second += 10) {
      await send(second, episode(1, variant === 'seek' && second < 90 ? 0 : second, 'playing',
        { media_episode: undefined, media_title: 'Opening night', media_series_tmdb_id: undefined }));
    }
    if (variant === 'paused') await send(91, episode(1, 90, 'paused', { media_episode: undefined,
      media_title: 'Opening night', media_series_tmdb_id: undefined }));
    await send(94, episode(variant === 'skipped' ? 3 : 2, 0, 'playing',
      variant === 'different' ? { media_series_title: 'Different show' } : {}));
    await monitor.tick();
    assert.equal(results.length, 0);
    available = true;
    now += variant === 'expired' ? 30 * 86400000 : variant === 'delayed' ? 29 * 86400000 : 601000;
    monitor = await open();
    await monitor.tick();
    await (await open()).tick();
    assert.equal(results.length, ['continuous', 'delayed'].includes(variant) ? 1 : 0, variant);
    if (results.length) {
      assert.equal(results[0].recovered, true);
      assert.equal(results[0].watchedAt, new Date(start + 94000).toISOString());
      assert.equal(results[0].episode.number, 1);
    }
  }
});

test('a late Crunchyroll catalog response can confirm the original handoff without blocking the next session', async (t) => {
  for (const transition of ['consecutive', 'deferred', 'next-day', 'skipped', 'late-skip', 'paused', 'expired']) {
    let available = false;
    const player = await episodeMonitor(t, undefined, undefined, {
      prefetch() {},
      lookup: ({ episodeTitle }) => available ?
        { title: 'Example show', episode: { season: 1, number: Number(episodeTitle.at(-1)) } } : undefined,
    });
    for (let at = 0; at <= 90; at += 10) await player.ingest(at, nativeAnime(1, at));
    if (transition === 'paused') await player.ingest(91, nativeAnime(1, 90, 'paused'));
    const next = ['skipped', 'late-skip'].includes(transition) ? 3 : 2;
    await player.ingest(94, nativeAnime(next, 0));
    await player.tick();
    assert.deepEqual(player.events, []);
    assert.equal(player.view()[0].preview.progress.position, 0);
    assert.equal(player.view()[0].lastOutcome.outcome, transition === 'paused' ? 'paused' : 'verifying');
    await player.restart();
    available = true;
    const elapsed = transition === 'expired' ? 30 * 86400 : transition === 'next-day' ? 86400 :
      ['deferred', 'late-skip'].includes(transition) ? 130 : 12;
    const confirmed = ['consecutive', 'deferred', 'next-day'].includes(transition);
    await player.ingest(94 + elapsed, nativeAnime(next, 12));
    await player.tick();
    await player.tick();
    assert.deepEqual(player.events.map(({ episode, watchedAt }) => [episode.number, watchedAt]),
      confirmed ? [[1, new Date(start + 94000).toISOString()]] : [], transition);
    assert.equal(player.health().reviewing, 0, transition);
    assert.equal(player.view()[0].preview.episode.number, next);
    assert.equal(player.view()[0].lastOutcome?.outcome, transition === 'expired' ? undefined :
      confirmed ? 'confirmed' : transition === 'paused' ? 'paused' : 'unconfirmed');
  }
});

test('a Crunchyroll match stays with its active session when the weekly selection changes', async (t) => {
  let available = true;
  const player = await episodeMonitor(t, undefined, undefined, {
    prefetch() {},
    lookup: () => available ? { title: 'Example show', episode: { season: 1, number: 1 } } : undefined,
  });
  for (let at = 0; at <= 80; at += 10) await player.ingest(at, nativeAnime(1, at));
  available = false;
  await player.restart();
  await player.ingest(90, nativeAnime(1, 90));
  assert.equal(player.view()[0].preview.title, 'Example show');
  await player.ingest(94, { state: 'idle' });
  await player.tick();
  assert.deepEqual(player.events[0].episode, { season: 1, number: 1 });
  await player.ingest(98, nativeAnime(2, 0));
  assert.equal(player.view()[0].preview.title, undefined);
});

test('acknowledged credits and delayed autoplay survive a server restart without a duplicate watch', async (t) => {
  const player = await episodeMonitor(t);
  for (let seconds = 0; seconds <= 90; seconds += 10) await player.ingest(seconds, episode(1, seconds));
  await player.restart();
  await player.ingest(145, { state: 'buffering' }, 94);
  assert.equal(player.view()[0].status, 'unreachable');
  await player.ingest(145, episode(2, 0), 96);
  await player.restart();
  await player.ingest(145, episode(1, 90), 90);
  assert.equal(player.events.length, 0);
  await player.tick();
  assert.equal(player.events.length, 1);
  assert.equal(player.events[0].episode.number, 1);
  assert.equal(player.events[0].watchedAt, new Date(start + 96000).toISOString());
  await player.ingest(146, episode(2, 0), 96);
  await player.tick();
  assert.equal(player.events.length, 1);
});

test('an unsampled gap or a long pause cannot become a completed watch when delivery resumes', async (t) => {
  for (const paused of [false, true]) {
    const player = await episodeMonitor(t);
    for (let seconds = 0; seconds <= 90; seconds += 10) await player.ingest(seconds, episode(1, seconds));
    if (paused) await player.ingest(91, episode(1, 91, 'paused'));
    await player.restart();
    const next = paused ? 158 : 125;
    await player.ingest(175, episode(2, 0), next);
    await player.tick();
    assert.equal(player.events.length, 0);
    assert.deepEqual(player.view()[0].lastOutcome, {
      at: new Date(start + next * 1000).toISOString(), outcome: paused ? 'paused' : 'gap',
      title: 'Example series', episode: { season: 1, number: 1 }, coverage: undefined,
    });
  }
});

test('resuming the same episode clears its old exit diagnostic and allows a new decision', async (t) => {
  const player = await episodeMonitor(t);
  const extras = { media_duration: 600 };
  await player.send(0, episode(1, 200, 'playing', extras));
  await player.send(10, episode(1, 210, 'playing', extras));
  await player.send(13, { state: 'idle' });
  assert.equal(player.view()[0].lastOutcome.at, new Date(start + 13000).toISOString());
  assert.equal(player.health().missed.length, 1);
  await player.restart();
  await player.send(40, episode(1, 210, 'paused', extras));
  assert.equal(player.view()[0].lastOutcome.outcome, 'unconfirmed');
  await player.send(41, episode(1, 210, 'playing', extras));
  assert.equal(player.view()[0].lastOutcome, undefined);
  assert.equal(player.health().missed.length, 0);
  await player.send(51, episode(1, 220, 'playing', extras));
  await player.send(52, { state: 'idle' });
  assert.equal(player.view()[0].lastOutcome.at, new Date(start + 52000).toISOString());
  assert.deepEqual(player.events, []);
});

test('playback identification rejects ambiguous episodes and preserves known streaming apps', () => {
  assert.equal(readPlayback(entity(50, { app_name: 'YouTube' }), start).status, 'unknown-app');
  assert.equal(readPlayback(entity(50, { media_position: null }), start).status, 'metadata');
  assert.equal(readPlayback(entity(50, { media_content_type: 'tvshow' }), start).status, 'metadata');
  const episode = readPlayback(entity(50, { app_id: 'com.disney.disneyplus', media_content_type: 'tvshow',
    media_series_title: 'Example series', media_season: 'Saison 2', media_episode: 'Épisode 4', media_series_tmdb_id: 43 }), start);
  assert.equal(episode.platform, 'Disney+');
  assert.equal(episode.media.tmdb, '43');
  assert.deepEqual(episode.media.episode, { season: 2, number: 4 });
  for (const [appId, platform] of [
    ['com.netflix.ninja', 'Netflix'], ['com.canal.android.canal', 'CANAL+'], ['com.disney.disneyplus', 'Disney+'],
    ['com.crunchyroll.crunchyroid', 'Crunchyroll'], ['com.cbs.ott', 'Paramount+'],
    ['com.apple.atve.androidtv.appletv', 'Apple TV'], ['com.amazon.amazonvideo.livingroom', 'Prime Video'],
  ]) {
    assert.equal(readPlayback(entity(50, { app_id: appId, app_name: undefined }), start).platform, platform);
  }
  assert.equal(readPlayback(entity(50, { app_name: undefined, source: 'myCANAL' }), start).platform, 'CANAL+');
  assert.equal(readPlayback(entity(50, { app_name: 'Local renderer', source: 'HDMI 1' }), start).status, 'unknown-app');
  const desktop = readPlayback(entity(50, { media_content_type: 'other' }), start);
  assert.equal(desktop.preview.title, 'Example');
  assert.equal(desktop.identity, undefined);
});

test('music clears the playback preview without hiding the reader', () => {
  for (const [type, app] of [['music', 'Netflix'], ['audio/mpeg', 'Local Player'], ['other', 'com.spotify.music']]) {
    const reading = readPlayback(entity(50, { app_id: app, app_name: app, media_content_type: type }), start);
    assert.deepEqual(reading, { status: 'idle' });
  }
  assert.equal(readPlayback(entity(50, { app_id: 'com.spotify.music', app_name: 'Spotify',
    media_content_type: 'video' }), start).preview.title, 'Example');
  assert.equal(readPlayback(entity(50, { app_name: 'VLC', media_content_type: 'other' }), start).preview.title, 'Example');
});

test('CANAL+ fills preview details from the matching public content ID', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scroblrr-canal-preview-'));
  t.after(() => rm(dir, { recursive: true }));
  const id = '12345_50001';
  const details = { contentID: id, title: 'Example show' };
  const entry = { contentID: id, brandID: '12300_50001', title: 'Episode 8', editorialTitle: 'Guest episode',
    seasonNumber: 4, episodeNumber: 8 };
  let requests = 0;
  const fixture = (rows) => async (url, options) => {
    requests++;
    assert.equal(url.href, `https://www.canalplus.com/h/${id}`);
    assert.equal(options.redirect, 'error');
    const queries = [{ state: { data: { detail: details } } }, { state: { data: { pages: [{ episodes: { contents: rows } }] } } }];
    return new Response(`<script>window.REACT_QUERY_STATE=${JSON.stringify({ queries })};\n</script>`);
  };
  const canalPreview = createCanalPreviewCatalog({ fetcher: fixture([entry, { ...entry, contentID: '12346_50001' }]) });
  const monitor = await openPlaybackMonitor({ file: join(dir, 'playback.json'), canalPreview });
  const user = { id: 'one' };
  const reading = entity(35, { app_name: undefined, app_id: 'com.canalplusdistrib.mycanal.prod', media_content_type: 'video',
    media_title: details.title, media_subtitle: entry.title, media_content_id: id });
  assert.ok(monitor.push(user, { device: 'apple-tv', playback: reading }));
  assert.equal(monitor.view(user)[0].preview.episodeTitle, entry.title);
  await canalPreview.prefetch(id);
  assert.deepEqual(monitor.view(user)[0].preview.episode, { season: 4, number: 8 });
  assert.equal(monitor.view(user)[0].preview.episodeTitle, entry.editorialTitle);
  assert.deepEqual(monitor.view(user)[0].preview.progress, { position: 35, duration: 100 });
  await canalPreview.prefetch('../../other');
  await canalPreview.prefetch(id);
  assert.equal(requests, 1);
  assert.ok(monitor.push(user, { device: 'apple-tv', playback: { ...reading,
    attributes: { ...reading.attributes, media_season: 3 } } }));
  assert.deepEqual(monitor.view(user)[0].preview.episode, { season: 3, number: undefined });
  const conflict = createCanalPreviewCatalog({ fetcher: fixture([entry, { ...entry, episodeNumber: 9 }]) });
  await conflict.prefetch(id);
  assert.equal(conflict.lookup(id), undefined);
});

test('CANAL+ records credits exits and waits for the next episode lookup before deciding autoplay', async (t) => {
  for (const exit of ['idle', 'next-episode', 'paused']) {
    const first = '12345_50001';
    const next = '12346_50001';
    const { promise: nextPage, resolve: releaseNextPage } = Promise.withResolvers();
    const canalPreview = createCanalPreviewCatalog({ fetcher: async (url) => {
      const id = url.pathname.endsWith(first) ? first : next;
      if (id === next) await nextPage;
      const number = id === first ? 8 : 9;
      const data = { detail: { contentID: id, title: 'Example show' }, episodes: { contents: [
        { contentID: id, brandID: '12300_50001', title: `Guest episode ${number}`, seasonNumber: 4, episodeNumber: number },
      ] } };
      return new Response(`<script>window.REACT_QUERY_STATE=${JSON.stringify({ queries: [{ state: { data } }] })};\n</script>`);
    } });
    const player = await episodeMonitor(t, undefined, undefined, undefined, canalPreview);
    const reading = (position, id = first, state) => entity(position, {
      app_name: undefined, app_id: 'com.canalplusdistrib.mycanal.prod', media_content_type: 'video',
      media_title: 'Example show - Saison 4', media_content_id: id, media_tmdb_id: undefined,
    }, state);
    for (let seconds = 0; seconds <= 90; seconds += 10) await player.ingest(seconds, reading(seconds));
    if (exit === 'idle') {
      await player.ingest(94, { state: 'idle' });
    } else {
      if (exit === 'paused') await player.ingest(92, reading(88, first, 'paused'));
      const nextSnapshot = player.ingest(94, reading(0, next));
      await player.tick();
      assert.deepEqual(player.events, []);
      releaseNextPage();
      await nextSnapshot;
    }
    await player.restart();
    await player.tick();
    assert.deepEqual(player.events.map(({ watchedAt, title, episode, episodeTitle, unclassified }) =>
      ({ watchedAt, title, episode, episodeTitle, unclassified })), exit === 'paused' ? [] : [{
      watchedAt: new Date(start + 94000).toISOString(), title: 'Example show', episode: { season: 4, number: 8 },
      episodeTitle: 'Guest episode 8', unclassified: false,
    }]);
  }
});

test('confirmed watches automatically retry missing provider metadata after restart', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-provider-retry-'));
  t.after(() => rm(data, { recursive: true }));
  const owner = { id: 'owner' };
  const contentId = '23456_50001';
  const episode = { season: 4, number: 8 };
  const workspace = await openWorkspace(join(data, 'state.json'), { catalog: {
    resolver: () => undefined,
    public: (media) => media.episode?.season === episode.season && media.episode.number === episode.number ?
      { tmdb: '44' } : undefined,
  } });
  let now = Date.now() - 1500000;
  let availableSeason;
  const create = () => openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now,
    findOwner: () => owner, resolve: (media) => workspace.resolveMedia(media),
    record: (_, media, unidentified) => workspace.recordPlayback(media, unidentified),
    canalPreview: createCanalPreviewCatalog({ clock: () => now, fetcher: async (url) => {
      assert.equal(url.pathname, `/h/${contentId}`);
      if (!availableSeason) return new Response(null, { status: 503 });
      const page = { detail: { contentID: contentId, title: 'Example show' }, episodes: { contents: [
        { contentID: contentId, brandID: '23400_50001', title: 'Episode title', seasonNumber: availableSeason, episodeNumber: 8 },
      ] } };
      return new Response(`<script>window.REACT_QUERY_STATE=${JSON.stringify({ queries: [{ state: { data: page } }] })};\n</script>`);
    } }),
  });
  let monitor = await create();
  for (let position = 0; position <= 100; position += 10) {
    now += 10000;
    await monitor.ingest(owner, { device: 'apple-tv', playback: entity(position, {
      app_name: 'CANAL+', media_title: 'Example show - Saison 4', media_content_type: 'video',
      media_content_id: contentId, media_season: 4, media_tmdb_id: undefined,
    }) });
  }
  now += 1000;
  await monitor.ingest(owner, { device: 'apple-tv', playback: { state: 'idle' } });
  await monitor.tick();
  const [unidentified] = workspace.status().events;
  assert.equal(unidentified.catalogPending, true);

  availableSeason = 3;
  now += 10 * 60000;
  monitor = await create();
  await monitor.tick();
  assert.equal(workspace.status().events[0].catalogPending, true);

  availableSeason = 4;
  now += 10 * 60000;
  monitor = await create();
  await monitor.tick();
  const [identified] = workspace.status().events;
  assert.equal(workspace.status().events.length, 1);
  assert.equal(identified.id, unidentified.id);
  assert.equal(identified.title, 'Example show');
  assert.deepEqual(identified.episode, episode);
  assert.deepEqual(identified.ids, { tmdb: '44' });
});

test('CANAL+ can finish after holding its final frame before sending a pause', async (t) => {
  for (const behavior of ['final-frame', 'manual-pause', 'seek', 'stale']) {
    const player = await episodeMonitor(t);
    const reading = (position, state) => episode(10, position, state, { app_name: 'CANAL+', media_duration: 1276 });
    const initial = behavior === 'seek' ? 1195 : 5;
    for (let position = initial; position <= 1265; position += 10) await player.ingest(position, reading(position));
    await player.ingest(1268, reading(0, 'paused'));
    await player.ingest(1269, reading(1268, 'paused'));
    await player.ingest(1270, reading(1268));
    if (behavior !== 'manual-pause') {
      for (const time of [1275, 1285, 1295]) await player.ingest(time, reading(1268));
    }
    const pauseAt = behavior === 'manual-pause' ? 1271 : behavior === 'stale' ? 1325 : 1300;
    await player.ingest(pauseAt, reading(1268, 'paused'));
    await player.ingest(pauseAt + 10, reading(1268, 'paused'));
    await player.tick();
    assert.deepEqual(player.events.map(({ episode, watchedAt }) => ({ episode, watchedAt })), behavior === 'final-frame' ?
      [{ episode: { season: 1, number: 10 }, watchedAt: new Date(start + 1300000).toISOString() }] : []);
  }
});

test('Disney+ episode details do not reset playback from a title-only snapshot', () => {
  const attributes = { app_name: 'Disney+', media_content_type: '', media_tmdb_id: undefined, media_title: 'Example show',
    media_content_id: '98ba9586-1057-4e16-b9f7-af202286198b' };
  const first = readPlayback(entity(0, attributes), start);
  const second = readPlayback(entity(10, attributes), start + 10000);
  const metadata = { ...attributes, media_content_type: 'tvshow', media_series_title: 'Example show', media_title: 'Guest episode',
    media_season: 3, media_episode: 3 };
  const third = readPlayback(entity(20, metadata), start + 20000);
  const previous = advancePlayback(advancePlayback(undefined, first, 12), second, 12);
  const current = advancePlayback(previous, third, 12);
  assert.equal(current.id, previous.id);
  assert.equal(current.observed, 20);
  assert.deepEqual(current.media.episode, { season: 3, number: 3 });
  assert.equal(current.media.episodeTitle, 'Guest episode');
  const different = readPlayback(entity(0, { ...metadata, media_episode: 4,
    media_content_id: '98ba9586-1057-4e16-b9f7-af202286198c' }), start + 21000);
  assert.notEqual(different.identity, third.identity);
});

test('Disney+ keeps episode details for title-only snapshots of the same content after restart', async (t) => {
  const player = await episodeMonitor(t);
  const contentId = '98ba9586-1057-4e16-b9f7-af202286198b';
  const incomplete = { app_name: 'Disney+', media_content_type: '', media_tmdb_id: undefined, media_title: 'Example series',
    media_content_id: contentId };
  await player.ingest(0, episode(11, 0, 'playing', {
    app_name: 'Disney+', media_content_id: contentId, media_season: 13, media_title: 'Episode title',
  }));
  await player.restart();
  for (let position = 10; position <= 100; position += 10) await player.ingest(position, entity(position, incomplete));
  assert.equal(player.view()[0].status, 'observing');
  assert.equal(player.view()[0].preview.episodeTitle, 'Episode title');
  assert.deepEqual(player.view()[0].preview.episode, { season: 13, number: 11 });
  await player.ingest(101, { state: 'idle' });
  await player.tick();
  assert.equal(player.events.length, 1);
  assert.equal(player.events[0].episodeTitle, 'Episode title');
  assert.deepEqual(player.events[0].episode, { season: 13, number: 11 });
  await player.ingest(102, entity(0, { ...incomplete, media_content_id: contentId.replace(/b$/, 'c') }));
  assert.equal(player.view()[0].preview.episode, undefined);
});

test('a one-second runtime change preserves observation of the same content ahead of an idle report', async (t) => {
  for (const [platform, variation, differentId] of [['Disney+', 1, false], ['Prime Video', -1, false],
    ['Disney+', 2, false], ['Disney+', 1, true]]) {
    const player = await episodeMonitor(t);
    const id = '98ba9586-1057-4e16-b9f7-af202286198b';
    const reading = (position, duration = 1000, contentId = id) => episode(11, position, 'playing', {
      app_name: platform, media_duration: duration, media_content_id: contentId,
    });
    for (let position = 0; position <= 910; position += 10) await player.ingest(position, reading(position));
    await player.restart();
    await player.ingest(912, reading(912, 1000 + variation, differentId ? id.replace(/b$/, 'c') : id));
    await player.ingest(915, { state: 'idle' });
    await player.ingest(916, { state: 'idle' });
    await player.tick();
    assert.deepEqual(player.events.map(({ episode, watchedAt }) => ({ episode, watchedAt })), Math.abs(variation) === 1 && !differentId ?
      [{ episode: { season: 1, number: 11 }, watchedAt: new Date(start + 915000).toISOString() }] : []);
  }
});

test('an immediate idle report applies to the observed Disney+ video after an unrelated final frame', async (t) => {
  for (const handoff of ['idle', 'unrelated-start', 'delayed-idle', 'low-coverage', 'paused']) {
    const player = await episodeMonitor(t);
    const id = '98ba9586-1057-4e16-b9f7-af202286198b';
    const unclassified = { app_name: 'Disney+', media_content_type: 'video', media_tmdb_id: undefined,
      media_title: 'Observed show', media_content_id: id, media_duration: 1533 };
    const other = { app_name: 'Disney+', media_series_title: 'Other show', media_content_id: id.replace(/b$/, 'c'), media_duration: 2900 };
    const begin = handoff === 'low-coverage' ? 510 : 2;
    for (let position = begin; position <= 1382; position += 10) await player.ingest(position, entity(position, unclassified));
    if (handoff === 'paused') await player.ingest(1384, entity(1382, unclassified, 'paused'));
    await player.ingest(1387, episode(3, 2900, 'playing', other));
    await player.restart();
    if (handoff === 'unrelated-start') await player.ingest(1388, episode(4, 0, 'playing', other));
    const end = handoff === 'delayed-idle' ? 1400 : 1388 + Number(handoff === 'unrelated-start');
    await player.ingest(end, { state: 'idle' });
    await player.ingest(end + 1, { state: 'idle' });
    await player.tick();
    assert.deepEqual(player.events.map(({ title, episode, unclassified }) => ({ title, episode, unclassified })), handoff === 'idle' ?
      [{ title: 'Observed show', episode: undefined, unclassified: true }] : []);
  }
});

test('Disney+ preserves a credits transition through stale and paused media reports', async (t) => {
  for (const transition of ['next', 'next-without-stale', 'seek', 'seek-back', 'low-coverage', 'pause', 'gap', 'unrelated']) {
    const player = await episodeMonitor(t);
    const disney = (number, position, state, extra = {}) => episode(number, position, state, {
      app_name: 'Disney+', media_duration: 2800,
      media_content_id: `98ba9586-1057-4e16-b9f7-af202286198${number}`, ...extra,
    });
    const end = transition === 'seek' ? 2400 : transition === 'seek-back' ? 2470 : 2450;
    const beginning = transition === 'low-coverage' ? 500 : 0;
    for (let position = beginning; position <= end; position += 10) await player.ingest(position, disney(4, position));
    if (transition === 'seek') await player.ingest(2450, disney(4, 2450));
    if (transition === 'pause') await player.ingest(2451, disney(4, 2450, 'paused'));
    if (transition === 'seek-back') await player.ingest(2471, disney(4, 2450));
    const offset = transition === 'seek-back' ? 20 : 0;
    if (transition !== 'next-without-stale') await player.ingest(2452 + offset, disney(3, 2800));
    await player.ingest(2453 + offset, { state: 'idle' });
    await player.ingest(2454 + offset, { state: 'paused', attributes: { app_name: 'Disney+' } });
    await player.ingest(2455 + offset, disney(5, 0, 'paused'));
    await player.restart();
    const next = transition === 'unrelated' ? { media_series_title: 'Other series' } : {};
    const nextAt = transition === 'gap' ? 2481 : 2460 + offset;
    await player.ingest(nextAt, disney(5, 0, 'playing', next));
    await player.ingest(nextAt + 10, disney(5, 10, 'playing', next));
    await player.tick();
    assert.deepEqual(player.events.map(({ episode, watchedAt }) => ({ episode, watchedAt })), transition.startsWith('next') ?
      [{ episode: { season: 1, number: 4 }, watchedAt: new Date(start + 2460000).toISOString() }] : []);
  }
});

test('Crunchyroll preview resolves the series and numbering only from a unique title and runtime match', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-crunchyroll-preview-'));
  t.after(() => rm(data, { recursive: true }));
  const owner = { id: 'owner' };
  const first = `/-/fr/detail/${'A'.repeat(26)}`;
  const second = `/-/fr/detail/${'B'.repeat(26)}`;
  const title = 'Un titre d’épisode distinctif';
  const paths = [];
  let duplicate = false;
  let transient = true;
  const fetcher = async (url) => {
    assert.equal(url.origin, 'https://www.primevideo.com');
    if (url.pathname === '/-/fr/search') return channelSearch(url);
    paths.push(url.pathname);
    if (url.pathname === second && transient) {
      transient = false;
      return new Response(null, { status: 503 });
    }
    const body = url.pathname.includes('/channel/') ? {
      containers: [{ title: 'Nouveaux épisodes chaque semaine', entities: [
        { entityType: 'TV Show', link: { url: first + '?ref_=tracking' } },
        { entityType: 'TV Show', link: { url: second } },
        { entityType: 'TV Show', link: { url: '//other.example/' } },
      ] }],
    } : {
      atf: { state: { detail: { headerDetail: { show: {
        parentTitle: url.pathname === first ? 'Série de test' : 'Autre série', seasonNumber: 2,
      } } } } },
      btf: { state: { detail: { detail: { episode: {
        title: url.pathname === first || duplicate ? title : 'Un autre épisode', episodeNumber: 9, duration: 1424,
      } } } } },
    };
    assert.equal(url.searchParams.has('ref_'), false);
    return new Response(`<script id="dv-web-page-hydration-data" type="application/json">${JSON.stringify({ init: { preparations: { body } } })}</script>`);
  };
  const file = join(data, 'crunchyroll.json');
  const crunchyrollPreview = createCrunchyrollPreviewCatalog({ fetcher, file });
  const monitor = await openPlaybackMonitor({ file: join(data, 'state.json'), clock: () => start, crunchyrollPreview });
  const raw = entity(60, { app_name: 'Crunchyroll', media_content_type: 'video', media_tmdb_id: undefined,
    media_title: "Un titre d'épisode distinctif", media_duration: 1419, media_content_id: 'EPISODE-GE00000001JAJP' });
  assert.equal(monitor.push(owner, { device: 'apple-tv', playback: raw }), true);
  assert.equal(monitor.view(owner)[0].preview.title, undefined);
  assert.equal(monitor.view(owner)[0].preview.episodeTitle, raw.attributes.media_title);
  await crunchyrollPreview.prefetch();
  assert.equal(paths.length, 4);
  const { preview } = monitor.view(owner)[0];
  assert.equal(preview.title, 'Série de test');
  assert.equal(preview.episodeTitle, raw.attributes.media_title);
  assert.deepEqual(preview.episode, { season: 2, number: 9 });
  assert.deepEqual(preview.progress, { position: 60, duration: 1419 });
  assert.equal(crunchyrollPreview.lookup({ episodeTitle: title, duration: 1200 }), undefined);
  assert.equal(crunchyrollPreview.lookup({ episodeTitle: title, duration: 1424, season: 1 }), undefined);
  const media = { title: preview.title, episodeTitle: title, duration: 1424, episode: preview.episode };
  assert.equal(await crunchyrollPreview.verifies({ ...media, platform: 'Crunchyroll' }), true);
  assert.equal(await crunchyrollPreview.verifies({ ...media, platform: 'Prime Video' }), false);
  const offline = createCrunchyrollPreviewCatalog({ file, fetcher: async () => new Response(null, { status: 404 }) });
  await offline.prefetch();
  assert.deepEqual(offline.lookup({ episodeTitle: title, duration: 1424 }), { title: preview.title, episode: preview.episode });
  const explicit = readPlayback({ ...raw, attributes: { ...raw.attributes,
    media_series_title: 'Série fournie par le lecteur', media_season: 3, media_episode: 4 } }, start);
  assert.equal(explicit.previewLookup, undefined);
  assert.deepEqual(explicit.preview.episode, { season: 3, number: 4 });
  duplicate = true;
  const ambiguous = createCrunchyrollPreviewCatalog({ fetcher });
  await ambiguous.prefetch();
  assert.equal(ambiguous.lookup({ episodeTitle: title, duration: 1424 }), undefined);
});

function weeklySelection(count, responseForSeason) {
  const paths = Array.from({ length: count }, (_, i) => '/-/fr/detail/' + String(i + 1).padStart(26, '0'));
  const entities = paths.map((url) => ({ entityType: 'TV Show', link: { url } }));
  const calls = [];
  async function fetcher(url) {
    if (url.pathname === '/-/fr/search') return channelSearch(url);
    const season = paths.indexOf(url.pathname) + 1;
    calls.push(season);
    const title = season && await responseForSeason(season);
    if (title instanceof Response) return title;
    const body = !season ? { containers: [{ title: 'Nouveaux épisodes chaque semaine', entities }] } : {
      atf: { state: { detail: { headerDetail: { show: { parentTitle: 'Example show', seasonNumber: season } } } } },
      btf: { state: { detail: { detail: { item: { title, episodeNumber: 3, duration: 1440 } } } } },
    };
    return new Response(`<script id="dv-web-page-hydration-data">${JSON.stringify({ init: { preparations: { body } } })}</script>`);
  }
  return { calls, fetcher };
}

test('a late Crunchyroll match enriches the original watch offline and survives a restart without another fetch', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-weekly-'));
  t.after(() => rm(data, { recursive: true }));
  const title = 'Un épisode au-delà des premiers résultats';
  const query = { episodeTitle: title, duration: 1430 };
  const media = { title, platform: 'Crunchyroll', duration: query.duration, episodeLookup: query, unclassified: true };
  const owner = { id: 'owner' };
  const id = '45773e24-9b6b-47bd-9d8b-452f76a834cc';
  const file = join(data, 'playback.json');
  const cache = join(data, 'preview.json');
  const workspace = await openWorkspace(join(data, 'state.json'), { floppyUrls: [] });
  const watchedAt = new Date(start).toISOString();
  await workspace.recordPlayback({ id, ...media, watchedAt }, true);
  await writeFile(file, JSON.stringify({ players: {}, pending: [{ id, owner: owner.id, entity: 'push:owner:tv',
    at: start, next: start, recorded: true, media }] }));
  const { calls, fetcher } = weeklySelection(39, (n) => n === 39 ? title : 'Other episode');
  const preview = () => createCrunchyrollPreviewCatalog({ file: cache, fetcher });
  const monitor = await openPlaybackMonitor({ file, clock: () => start + 600000, findOwner: () => owner,
    crunchyrollPreview: preview(), resolve: (input) => input.episode?.season === 39 ? { tmdb: '123' } : undefined,
    record: (_, input, unidentified) => workspace.recordPlayback(input, unidentified) });
  await monitor.tick();
  const events = workspace.status().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].id, id);
  assert.equal(events[0].watchedAt, watchedAt);
  assert.equal(events[0].title, 'Example show');
  assert.deepEqual(events[0].episode, { season: 39, number: 3 });
  assert.deepEqual(JSON.parse(await readFile(file)).pending, []);
  const restarted = preview();
  await restarted.prefetch();
  assert.deepEqual(restarted.lookup(query)?.episode, events[0].episode);
  assert.equal(calls.length, 40);
});

test('a day-old Crunchyroll watch retries an incomplete selection before valid pages expire', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-selection-retry-'));
  t.after(() => rm(data, { recursive: true }));
  const owner = { id: 'owner' };
  const workspace = await openWorkspace(join(data, 'state.json'), { floppyUrls: [] });
  const id = '290ed51f-b26c-4ca7-b936-4d7f293f906b';
  const title = 'Un épisode en attente de confirmation';
  const media = { title, platform: 'Crunchyroll', duration: 1440, nativeEpisode: true,
    episodeLookup: { episodeTitle: title, duration: 1440 }, unclassified: true };
  let now = start + 25 * 3600000;
  const clock = () => now;
  const retryAt = now + 120000;
  const file = join(data, 'playback.json');
  await writeFile(file, JSON.stringify({ players: {}, pending: [{ id, owner: owner.id, entity: 'push:owner:tv',
    at: start, next: now, recorded: true, awaitingTitle: true, media }] }));
  const { calls, fetcher } = weeklySelection(3, (season) => {
    if (season === 2 && now < retryAt) return new Response(null, { status: 503 });
    return season === 1 ? title : 'Another episode';
  });
  const preview = createCrunchyrollPreviewCatalog({ fetcher, clock });
  const monitor = await openPlaybackMonitor({ file, clock, findOwner: () => owner, crunchyrollPreview: preview,
    resolve: (input) => input.episode ? { tmdb: '123' } : undefined,
    record: (_, input, unidentified) => workspace.recordPlayback(input, unidentified) });
  await monitor.tick();
  assert.equal(preview.lookup(media.episodeLookup), undefined);
  assert.deepEqual(workspace.status().events, []);
  const [pending] = monitor.waiting(owner).items;
  assert.equal(pending.reason, 'incomplete');
  assert.equal(pending.retryAt, retryAt);
  const initialCalls = calls.length;
  now = retryAt - 1;
  await monitor.tick();
  assert.equal(calls.length, initialCalls);
  now = retryAt;
  await monitor.tick();
  await monitor.tick();
  assert.deepEqual(calls.slice(initialCalls).filter(Boolean), [2]);
  assert.equal(monitor.waiting(owner).count, 0);
  const events = workspace.status().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].id, id);
  assert.equal(events[0].watchedAt, new Date(start).toISOString());
  assert.equal(events[0].title, 'Example show');
  assert.deepEqual(events[0].episode, { season: 1, number: 3 });
  assert.equal(events[0].ids.tmdb, '123');
});

test('a partial Crunchyroll selection survives restart, backs off and rejects a late duplicate', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-partial-'));
  t.after(() => rm(root, { recursive: true }));
  const file = join(root, 'preview.json');
  const title = 'Une histoire racontée deux fois';
  const query = { episodeTitle: title, duration: 1440 };
  let now = start;
  let ready = false;
  const { calls, fetcher } = weeklySelection(3, (n) => {
    if (n === 3 && !ready) return new Response(null, { status: 503 });
    return n === 2 ? 'Another title' : title;
  });
  const open = () => createCrunchyrollPreviewCatalog({ file, fetcher, clock: () => now });
  let preview = open();
  await assert.rejects(preview.ensureReady(), { retryAt: start + 120000 });
  assert.equal(preview.lookup(query), undefined);
  const initialCalls = calls.length;
  now += 119999;
  preview = open();
  await assert.rejects(preview.ensureReady(), { retryAt: start + 120000 });
  assert.equal(calls.length, initialCalls);
  assert.equal(preview.lookup(query), undefined);
  now++;
  await assert.rejects(preview.ensureReady(), { retryAt: now + 240000 });
  now += 240000;
  ready = true;
  await Promise.all([preview.ensureReady(), preview.ensureReady()]);
  assert.deepEqual(calls.slice(initialCalls), [0, 3, 3, 0, 3]);
  assert.equal(preview.lookup(query), undefined);
  assert.equal(preview.lookup({ ...query, season: 3 }).episode.number, 3);
  assert.equal(preview.lookup({ ...query, season: 1 }).episode.number, 3);
});

test('a 503 Retry-After deadline applies across restarts and expired season pages must be fetched again', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-throttled-'));
  t.after(() => rm(root, { recursive: true }));
  const file = join(root, 'preview.json');
  const retryAt = start + 7 * 3600000;
  let now = start;
  const { calls, fetcher } = weeklySelection(2, (n) => {
    if (n === 2 && now < retryAt) return new Response(null, { status: 503,
      headers: { 'Retry-After': new Date(retryAt).toUTCString() } });
    return 'Available episode ' + n;
  });
  const open = () => createCrunchyrollPreviewCatalog({ file, fetcher, clock: () => now });
  await assert.rejects(open().ensureReady(), { retryAt });
  now = retryAt - 1;
  const restarted = open();
  await assert.rejects(restarted.ensureReady(), { retryAt });
  assert.deepEqual(calls, [0, 1, 2]);
  now++;
  await restarted.ensureReady();
  assert.deepEqual(calls, [0, 1, 2, 0, 1, 2]);
});

test('an incomplete Crunchyroll selection cannot hide a duplicate and only missing pages retry after throttling', async () => {
  let now = start;
  const title = 'Un titre commun à plusieurs épisodes';
  const query = { episodeTitle: title, duration: 1440 };
  const { calls, fetcher } = weeklySelection(9, (n) => {
    if (n === 4 && now === start) return new Response(null, { status: 429, headers: { 'Retry-After': '1200' } });
    return [1, 9].includes(n) ? title : 'Other episode';
  });
  const preview = createCrunchyrollPreviewCatalog({ fetcher, clock: () => now });
  await Promise.all([preview.prefetch(), preview.prefetch()]);
  assert.equal(preview.lookup(query), undefined);
  await assert.rejects(preview.ensureReady(), { retryAt: start + 1200000 });
  now += 1199000;
  await preview.prefetch();
  assert.deepEqual(calls, [0, 1, 2, 3, 4]);
  now += 1000;
  await preview.prefetch();
  assert.deepEqual(calls.slice(5), [0, 4, 5, 6, 7, 8, 9]);
  assert.equal(preview.lookup(query), undefined);
  assert.equal(preview.lookup({ ...query, season: 9 })?.episode.number, 3);
  now += 6 * 3600000;
  assert.equal(preview.lookup({ ...query, season: 9 }), undefined);
});

test('Crunchyroll rejects oversized selections instead of accepting a truncated match', async () => {
  const { calls, fetcher } = weeklySelection(41, () => 'An otherwise unique title');
  const preview = createCrunchyrollPreviewCatalog({ fetcher });
  await assert.rejects(preview.ensureReady(), /selection unavailable/);
  assert.deepEqual(calls, [0]);
});

test('posters require a matching catalog ID, share concurrent work, and reject non-images', async () => {
  const claim = (value) => ({ mainsnak: { datavalue: { value } } });
  let images = 0;
  let now = Date.now();
  const catalog = await openCatalog({ clock: () => now, fetcher: async (url, options) => {
    if (url.hostname === 'www.wikidata.org') {
      if (url.searchParams.get('action') === 'query') return Response.json({ query: { search: [{ title: 'Q42' }] } });
      return Response.json({ entities: { Q42: { labels: { fr: { value: 'Demo' } }, claims: {
        P4983: [claim('44')], P4947: [claim('45')], P345: [claim('tt2345678')],
      } } } });
    }
    if (url.hostname === 'images.metahub.space') {
      assert.equal(options.redirect, 'manual');
      return Response.redirect('https://live.metahub.space' + url.pathname, 307);
    }
    assert.equal(url.href, 'https://live.metahub.space/poster/small/tt2345678/img');
    assert.equal(options.redirect, 'error');
    images++;
    if (images === 2) return new Response('RIFF1234WEBPdata', { headers: { 'content-type': 'image/webp' } });
    return new Response(images === 1 ? Buffer.from('ffd8ff', 'hex') : 'bad image',
      { headers: { 'content-type': 'image/jpeg' } });
  } });
  const series = { title: 'Demo', ids: { tmdb: '44' }, episode: { season: 1, number: 2 } };
  const pair = await Promise.all([catalog.poster(series), catalog.poster(series)]);
  assert.equal(pair[0].bytes.toString('hex'), 'ffd8ff');
  assert.equal(pair[1], pair[0]);
  assert.equal(await catalog.poster(series), pair[0]);
  assert.equal(await catalog.poster({ ...series, ids: { tmdb: '999' } }), undefined);
  assert.equal(images, 1);
  assert.equal((await catalog.poster({ title: 'Demo', ids: { tmdb: '45' } })).type, 'image/webp');
  now += 86_400_001;
  assert.equal(await catalog.poster(series), undefined);
  assert.equal(images, 3);
});

test('a verified Crunchyroll runtime can differ from the TV broadcast slot', async () => {
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  let verified = true;
  const media = { platform: 'Crunchyroll', title: 'Anime series', episodeTitle: 'Titre français distinctif',
    duration: 1419, episode: { season: 1, number: 9 } };
  const open = async (mazePath = '/shows/6') => openCatalog({ crunchyrollPreview: { verifies: async () => verified },
    fetcher: async (url) => {
      if (url.hostname === 'www.wikidata.org') {
        if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q42' }] });
        return Response.json({ entities: { Q42: { labels: { en: { value: media.title } }, claims: {
          P4983: [claim('44')], P345: [claim('tt2345678')], P8600: [claim('6')], P4835: [claim('88')],
        } } } });
      }
      if (url.pathname === '/lookup/shows') return new Response(null, { status: 301, headers: { Location: mazePath } });
      return Response.json({ id: 120, season: 1, number: 9, name: 'Original title', runtime: 30 });
    } });
  const { public: resolve } = await open();
  assert.deepEqual(await resolve(media), { tmdb: '44', tvdb: '88' });
  assert.equal(await resolve({ ...media, episode: { season: 1, number: 8 } }), undefined);
  assert.equal(await resolve({ ...media, platform: 'Netflix' }), undefined);
  assert.equal(await (await open('/shows/7')).public(media), undefined);
  verified = false;
  assert.equal(await (await open()).public(media), undefined);
});

test('series previews display a known episode number without inventing a season or tracker identity', () => {
  const withNumber = readPlayback(entity(50, { media_series_title: 'Example series', media_title: 'Sample title',
    media_content_type: 'tvshow', media_episode: 5 }), start);
  assert.equal(withNumber.preview.episodeTitle, 'Sample title');
  assert.deepEqual(withNumber.preview.episode, { season: undefined, number: 5 });
  assert.equal(withNumber.media.episode, undefined);
  const embedded = readPlayback(entity(50, { media_series_title: 'Example series', media_title: 'S2:E5 — Sample title' }), start);
  assert.equal(embedded.preview.episodeTitle, 'Sample title');
  assert.deepEqual(embedded.preview.episode, { season: 2, number: 5 });
});

test('a configured display offset adjusts playing and paused previews without changing observed position', () => {
  const attributes = { media_duration: 3051, media_display_position_offset: 7 };
  for (const state of ['playing', 'paused']) {
    const report = readPlayback(episode(6, 888, state, attributes), start);
    assert.equal(report.preview.progress.position, 895);
    assert.equal(report.position, 888);
  }
  const nearEnd = readPlayback(episode(6, 3050, 'playing', attributes), start);
  assert.equal(nearEnd.preview.progress.position, 3051);
  assert.equal(nearEnd.atDuration, false);
  const invalid = readPlayback(episode(6, 888, 'playing', { ...attributes, media_display_position_offset: 61 }), start);
  assert.equal(invalid.preview.progress.position, 888);
});

test('fresh fractional display positions compensate for transmission time only while playing', () => {
  const attributes = {
    media_duration: 3051, media_display_position: 888.25, media_display_position_sampled_at: start - 375,
    media_display_position_offset: 6,
  };
  const paused = readPlayback(episode(6, 888, 'paused', attributes), start);
  const playing = readPlayback(episode(6, 888, 'playing', attributes), start);
  assert.equal(paused.preview.progress.position, 894.25);
  assert.equal(playing.preview.progress.position, 894.625);
  assert.equal(playing.position, 888);
  assert.equal(readPlayback(episode(6, 888, 'playing', attributes), start + 11000).preview.progress.position, 894);
});

test('a seek, interrupted polling, and time spent paused do not qualify a watch', () => {
  let progress;
  for (const [seconds, position, state] of [[0, 0, 'playing'], [10, 10, 'playing'], [20, 88, 'playing'],
    [110, 90, 'paused'], [120, 91, 'paused'], [130, 92, 'playing']]) {
    progress = advancePlayback(progress, readPlayback(entity(position, {}, state), start + seconds * 1000), 10);
  }
  assert.equal(progress.observed, 10);
  assert.equal(progress.qualified, false);
});

test('a running episode is recorded only after its reported end and terminal state', async (t) => {
  const player = await episodeMonitor(t);
  for (let seconds = 0; seconds <= 100; seconds += 10) {
    await player.send(seconds, episode(1, seconds));
    assert.equal(player.events.length, 0);
  }
  await player.send(110, episode(1, 100));
  assert.equal(player.events.length, 0);
  await player.restart();
  await player.send(115, { state: 'idle' });
  await player.send(120, { state: 'idle' });
  assert.deepEqual(player.events.map(({ episode, watchedAt }) => [episode.number, watchedAt]), [[1, '2024-01-01T20:01:55.000Z']]);
});

test('Netflix and Paramount+ native films finish on a terminal signal, never on a pause', async (t) => {
  for (const [platform, app_id] of [['Netflix', 'com.netflix.netflix'], ['Paramount+', 'com.cbs.ott']]) {
    const player = await episodeMonitor(t);
    const movie = (at, state) => entity(at, { app_name: platform, app_id }, state);
    for (let at = 0; at <= 90; at += 10) await player.ingest(at, movie(at));
    await player.ingest(91, movie(90, 'paused'));
    await player.tick();
    assert.equal(player.events.length, 0);
    for (let at = 70; at <= 100; at += 10) await player.ingest(at + 30, movie(at));
    await player.restart();
    await player.ingest(131, { state: 'idle' });
    await player.tick();
    await player.tick();
    assert.deepEqual(player.events.map((event) => [event.platform, event.episode, event.tmdb]), [[platform, undefined, '42']]);
  }
});

test('an ignored film and an ignored series never reach connected trackers', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-exclusions-'));
  t.after(() => rm(data, { recursive: true }));
  const file = join(data, 'state.json');
  await writeFile(file, JSON.stringify({ auth: { clientId: 'fixture', access: 'fixture-access',
    refresh: 'fixture-refresh', expiresAt: Date.now() + 3600000 } }));
  const url = 'https://tracker.invalid';
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    posts.push(new URL(input).pathname);
    return Response.json({});
  });
  const workspace = await openWorkspace(file, { floppyUrls: [url],
    envFloppy: { url, key: 'fixture' }, envYamtrack: { url, token: 'fixture-token' } });
  const player = await episodeMonitor(t, workspace.recordPlayback);
  for (const [offset, sample] of [[0, entity], [150, (at) => episode(2, at)]]) {
    await player.send(offset, sample(0));
    const { tracking, entity: device } = player.view()[0];
    await workspace.changeIgnored({ action: 'ignore', entity: device, ...tracking }, player.view);
    for (let at = 10; at <= 100; at += 10) await player.send(offset + at, sample(at));
    await player.send(offset + 105, { state: 'idle' });
  }
  assert.equal(player.events.length, 2);
  assert.deepEqual(workspace.status().events, []);
  assert.deepEqual(posts, []);
});

test('an ignored series is checked again when a localized title receives a late catalog ID', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-late-id-'));
  t.after(() => rm(data, { recursive: true }));
  const workspace = await openWorkspace(join(data, 'state.json'), { floppyUrls: [] });
  const old = { id: '236b71e6-34f0-4b54-a321-77516b85e28f', title: 'Local title', platform: 'Disney+',
    episode: { season: 1, number: 1 }, watchedAt: new Date(start).toISOString() };
  await workspace.recordPlayback(old, true);
  const tracking = { title: 'Example', kind: 'series', tmdb: '123' };
  await workspace.changeIgnored({ action: 'ignore', entity: 'tv', ...tracking }, () => [{ entity: 'tv', tracking }]);
  await workspace.recordPlayback({ ...old, tmdb: '123' }, false);
  const current = { ...old, id: '63f51e41-51e6-4289-9e45-1170c41902ab', episode: { season: 2, number: 2 },
    watchedAt: new Date().toISOString() };
  await workspace.recordPlayback(current, true);
  assert.equal(workspace.statistics().total, 2);
  await workspace.recordPlayback({ ...current, tmdb: '123' }, false);
  assert.deepEqual(workspace.status().events.map(({ id }) => id), [old.id]);
  assert.equal(workspace.statistics().total, 1);
});

test('an ignored series with late Crunchyroll numbering never creates a provisional history entry', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-ignore-preview-'));
  t.after(() => rm(data, { recursive: true }));
  const workspace = await openWorkspace(join(data, 'state.json'), { floppyUrls: [] });
  const tracking = { title: 'Example show', kind: 'series' };
  await workspace.changeIgnored({ action: 'ignore', entity: 'tv', ...tracking }, () => [{ entity: 'tv', tracking }]);
  const media = { title: 'Episode title', platform: 'Crunchyroll', duration: 1430, nativeEpisode: true,
    episodeLookup: { episodeTitle: 'Episode title', duration: 1430 }, unclassified: true };
  const id = '45773e24-9b6b-47bd-9d8b-452f76a834cc';
  const file = join(data, 'playback.json');
  await writeFile(file, JSON.stringify({ players: {}, pending: [{ id, owner: 'owner', entity: 'push:owner:tv',
    at: start, next: start, media }] }));
  let now = start;
  const monitor = await openPlaybackMonitor({ file, clock: () => now, findOwner: () => ({ id: 'owner' }),
    crunchyrollPreview: { ensureReady: async () => {}, lookup: () => now > start ?
      { title: tracking.title, episode: { season: 1, number: 3 } } : undefined },
    resolve: () => undefined, record: (_, input, unidentified) => workspace.recordPlayback(input, unidentified) });
  await monitor.tick();
  assert.equal(JSON.parse(await readFile(file)).pending.length, 1);
  assert.deepEqual(workspace.status().events, []);
  now += 600001;
  await monitor.tick();
  assert.deepEqual(JSON.parse(await readFile(file)).pending, []);
  assert.deepEqual(workspace.status().events, []);
});

test('a direct movie transition after the observed end sends only the completed movie to all trackers', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-movie-'));
  t.after(() => rm(data, { recursive: true }));
  const file = join(data, 'state.json');
  await writeFile(file, JSON.stringify({ auth: { clientId: 'fixture', access: 'fixture-access',
    refresh: 'fixture-refresh', expiresAt: Date.now() + 3600000 } }));
  const url = 'https://tracker.invalid';
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const path = new URL(input).pathname;
    const body = JSON.parse(options.body);
    posts.push([path, body.movies?.[0].ids.tmdb ?? body.ids?.tmdb ?? body.Item?.ProviderIds.Tmdb]);
    return path === '/sync/history' ? Response.json({ added: { movies: 1, shows: 0, episodes: 0 }, not_found: {} }) :
      Response.json({ detail: 'accepted' });
  });
  const workspace = await openWorkspace(file, { floppyUrls: [url],
    envFloppy: { url, key: 'fixture' }, envYamtrack: { url, token: 'fixture-token' } });
  const player = await episodeMonitor(t, workspace.recordPlayback);
  for (let at = 0; at <= 100; at += 10) await player.ingest(at, entity(at));
  await player.tick();
  assert.deepEqual(workspace.status().events, []);
  await player.restart();
  const next = { media_title: 'Second film', media_tmdb_id: 43 };
  await player.ingest(104, entity(0, next));
  await player.restart();
  await player.ingest(105, entity(0, next), 104);
  await player.ingest(110, entity(6, next));
  await player.tick();
  assert.equal(player.view()[0].preview.title, 'Second film');
  assert.deepEqual(player.events.map(({ title, watchedAt }) => [title, watchedAt]), [['Example', new Date(start + 104000).toISOString()]]);
  await t.waitFor(() => assert.deepEqual(workspace.status().events.map(({ targets }) => targets),
    [{ simkl: 'sent', floppy: 'sent', yamtrack: 'sent' }]));
  assert.deepEqual(posts.sort(), [['/api/v1/scrobble/', '42'], ['/sync/history', '42'], ['/webhook/jellyfin/fixture-token', '42']]);
});

test('a switch to a different title needs a reliable end and a distinct new start', async (t) => {
  const first = { app_name: 'Prime Video', media_content_type: 'video', media_tmdb_id: undefined, media_content_id: 'first' };
  const next = { ...first, media_title: 'Second film', media_content_id: 'second' };
  for (const scenario of ['direct', 'buffering', 'same ID', 'missing ID', 'same title', 'same TMDB', 'resumed',
    'paused', 'late', 'short viewing', 'seek', 'credits', 'other app']) {
    const player = await episodeMonitor(t);
    const original = scenario === 'same TMDB' ? { ...first, media_tmdb_id: 41 } : first;
    for (let at = scenario === 'short viewing' ? 50 : 0; at <= 90; at += 10) await player.ingest(at, entity(at, original));
    if (scenario !== 'credits') await player.ingest(scenario === 'seek' ? 91 : 100, entity(100, original));
    if (scenario === 'paused') await player.ingest(101, entity(100, original, 'paused'));
    if (scenario === 'buffering') await player.ingest(101, entity(0, next, 'buffering'));
    await player.restart();
    const changes = {
      'same ID': { media_content_id: 'first' }, 'missing ID': { media_content_id: undefined },
      'same title': { media_title: 'Example' }, 'same TMDB': { media_tmdb_id: 41 }, 'other app': { app_name: 'Netflix' },
    };
    await player.ingest(scenario === 'late' ? 150 : 104, entity(scenario === 'resumed' ? 50 : 0, { ...next, ...changes[scenario] }));
    await player.tick();
    assert.deepEqual(player.events.map(({ title }) => title), ['direct', 'buffering'].includes(scenario) ? ['Example'] : [], scenario);
  }
});

test('a late idle signal records incomplete Prime Video metadata without sending a guessed episode', async (t) => {
  const player = await episodeMonitor(t);
  for (const [seconds, position] of [[0, 80], [10, 90], [15, 95]]) {
    await player.send(seconds, episode(1, position, 'playing', { media_episode: undefined, media_title: 'Unknown episode' }));
  }
  assert.deepEqual(player.events, []);
  await player.send(20, { state: 'idle' });
  await player.send(25, { state: 'idle' });
  assert.equal(player.events.length, 1);
  assert.equal(player.events[0].platform, 'Prime Video');
  assert.equal(player.events[0].title, 'Example series');
  assert.equal(player.events[0].episode, undefined);
  assert.equal(player.events[0].unclassified, true);
});

test('a brief terminal snapshot is processed before the next title from the same polling batch', async (t) => {
  const player = await episodeMonitor(t);
  for (const [seconds, position] of [[0, 70], [10, 80], [20, 90]]) await player.send(seconds, episode(1, position));
  player.push(30, episode(1, 100, 'stopped'));
  player.push(31, episode(4, 1));
  await player.tick();
  await player.tick();
  assert.deepEqual(player.events.map(({ episode }) => episode.number), [1]);
});

test('whole-second Apple TV positions keep late playback continuous across polling jitter', async (t) => {
  const player = await episodeMonitor(t);
  const timeline = { media_duration: 3051 };
  for (const [seconds, position] of [[0, 2880], [9.989, 2890], [19.993, 2900], [29.985, 2910], [39.977, 2920]]) {
    await player.send(seconds, episode(1, position, 'playing', timeline));
  }
  assert.deepEqual(player.events, []);
  await player.send(49.993, episode(2, 1, 'playing', timeline));
  await player.send(60, episode(2, 11, 'playing', timeline));
  assert.deepEqual(player.events.map(({ episode }) => episode.number), [1]);
});

test('position jumps beyond timeline rounding do not stitch together late playback', async (t) => {
  const player = await episodeMonitor(t);
  const timeline = { media_duration: 3051 };
  for (const [seconds, position] of [[0, 2880], [10, 2892], [20, 2904], [30, 2916], [40, 2928]]) {
    await player.send(seconds, episode(1, position, 'playing', timeline));
  }
  await player.send(50, episode(2, 1, 'playing', timeline));
  assert.deepEqual(player.events, []);
});

test('a credits handoff records the previous episode four minutes before the advertised end', async (t) => {
  const player = await episodeMonitor(t);
  const timeline = { media_duration: 3000 };
  for (const [seconds, position] of [[0, 2720], [10, 2730], [20, 2740], [30, 2750], [40, 2760]]) {
    await player.send(seconds, episode(1, position, 'playing', timeline));
  }
  assert.deepEqual(player.events, []);
  await player.send(45, episode(2, 0, 'buffering', timeline));
  assert.deepEqual(player.events, []);
  await player.send(50, episode(2, 2, 'playing', timeline));
  await player.send(60, episode(2, 12, 'playing', timeline));
  assert.deepEqual(player.events.map(({ episode }) => episode.number), [1]);
});

test('a cleared idle report during the credits records an episode without autoplay', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-credits-idle-'));
  t.after(() => rm(data, { recursive: true }));
  const workspace = await openWorkspace(join(data, 'state.json'), { floppyUrls: [] });
  const player = await episodeMonitor(t, workspace.recordPlayback);
  const timeline = { media_duration: 3664 };
  for (let position = 180; position <= 3420; position += 10) {
    await player.send(position, episode(8, position, 'playing', timeline));
  }
  await player.send(3421, episode(8, 3421, 'playing', timeline));
  assert.deepEqual(workspace.status().events, []);
  await player.restart();
  await player.send(3430.311, { state: 'idle' });
  assert.deepEqual(workspace.status().events.map(({ episode }) => episode.number), [8]);
  await player.send(3440, { state: 'idle' });
  await player.send(3450, episode(9, 1, 'playing', timeline));
  assert.deepEqual(workspace.status().events.map(({ episode }) => episode.number), [8]);
});

test('the credits idle rule rejects brief viewing, a recent seek, and a delayed idle', async (t) => {
  const timeline = { media_duration: 600 };
  const cases = [
    { start: 310, last: 550, idle: 559, coverage: { percent: 40, minimum: 85 } },
    { start: 0, last: 550, seek: true, idle: 551 },
    { start: 0, last: 550, idle: 563 },
    { start: 0, last: 500, idle: 509 },
  ];
  for (const { start, last, seek, idle, coverage } of cases) {
    const player = await episodeMonitor(t);
    for (let position = start; position <= last; position += 10) {
      await player.send(position, episode(1, position, 'playing', timeline));
    }
    if (seek) await player.send(550.5, episode(1, 580, 'playing', timeline));
    await player.send(idle, { state: 'idle' });
    await player.send(idle + 5, { state: 'idle' });
    assert.deepEqual(player.events, []);
    assert.deepEqual(player.view()[0].lastOutcome?.coverage, coverage);
  }
});

test('a short pause before leaving the credits preserves continuous episode playback only once', async (t) => {
  for (const exit of ['idle', 'next', 'late', 'seek', 'early', 'brief', 'unrelated', 'resume', 'interrupted']) {
    const player = await episodeMonitor(t);
    const video = (position, state, number = 1) => episode(number, position, state, {
      app_name: 'Disney+', media_duration: 1371, media_content_id: `98ba9586-1057-4e16-b9f7-af202286198${number}`,
    });
    const end = exit === 'early' ? 1200 : 1280;
    for (let second = exit === 'brief' ? 100 : 7; second < end; second += 10) {
      await player.ingest(second, video(second));
    }
    await player.ingest(end, video(end, 'paused'));
    assert.deepEqual(player.events, []);
    if (exit === 'seek') await player.ingest(end + 1, video(end + 40, 'paused'));
    if (exit === 'interrupted') await player.ingest(end + 1, { state: 'unavailable' });
    if (exit === 'resume') await player.ingest(end + 1, video(end));
    if (exit === 'late') await player.ingest(end + 10, video(end, 'paused'));
    await player.restart();
    const at = end + (exit === 'late' ? 14 : 2);
    const next = exit === 'next' ? 2 : exit === 'unrelated' ? 3 : undefined;
    await player.ingest(at, next ? video(0, 'playing', next) : { state: 'idle' });
    await player.ingest(at + 1, next ? video(1, 'playing', next) : { state: 'idle' });
    await player.tick();
    const expected = ['next', 'idle'].includes(exit);
    assert.deepEqual(player.events.map(({ episode }) => episode.number), expected ? [1] : [], exit);
    if (expected) assert.deepEqual(player.health().missed, []);
  }
});

test('a terminal report can retain the episode position in the final seconds', async (t) => {
  for (const exit of ['idle', 'stopped', 'cleared', 'rewind', 'delayed', 'seek', 'movie', 'insufficient']) {
    const player = await episodeMonitor(t);
    const video = (position, state) => entity(position, { app_name: 'Crunchyroll', media_duration: 1397,
      media_content_type: exit === 'movie' ? 'movie' : 'video', media_content_id: 'EPISODE-GE00000001JAJP',
      media_tmdb_id: undefined }, state);
    for (let second = exit === 'insufficient' ? 309 : 149; second <= 1389; second += 10) {
      if (exit === 'seek' && second > 1300 && second < 1389) continue;
      await player.ingest(second, video(second));
    }
    const state = exit === 'idle' ? 'idle' : 'stopped';
    await player.ingest(exit === 'delayed' ? 1410 : 1390, exit === 'cleared' ? { state } :
      video(exit === 'rewind' ? 910 : 1389, state));
    await player.tick();
    assert.equal(player.events.length, ['idle', 'stopped', 'cleared'].includes(exit) ? 1 : 0, exit);
  }
});

test('duplicate playing snapshots preserve the observed credits before autoplay', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-duplicate-credits-'));
  t.after(() => rm(data, { recursive: true }));
  const entries = [];
  const logger = openLogger({ level: 'trace', output: (line) => entries.push(JSON.parse(line)) });
  const workspace = await openWorkspace(join(data, 'state.json'), { floppyUrls: [], logger, accountId: 'owner' });
  const player = await episodeMonitor(t, workspace.recordPlayback, logger);
  const timeline = { media_duration: 3000 };
  for (const seconds of [0, 10, 20, 30, 40]) {
    await player.send(seconds, episode(1, 2720 + seconds, 'playing', timeline));
  }
  player.push(40.2, episode(1, 2760, 'playing', timeline));
  player.push(40.5, episode(1, 2760, 'playing', timeline));
  await player.tick();
  assert.deepEqual(player.events, []);
  await player.send(50, episode(2, 1, 'playing', timeline));
  await player.send(60, episode(2, 11, 'playing', timeline));
  assert.deepEqual(player.events.map(({ episode }) => episode.number), [1]);
  assert.deepEqual(workspace.status({ source: 'local', page: 1 }).historyPage.items.map(({ episode }) => episode.number), [1]);
  const completion = entries.find(({ event }) => event === 'playback.completion_detected');
  assert.equal(completion.reason, 'next_episode');
  const snapshot = entries.find(({ event, completed }) => event === 'playback.snapshot' && completed);
  assert.equal(snapshot.previousWatchId, completion.watchId);
  assert.equal(snapshot.previousPosition, 2760);
  const recorded = entries.find(({ event }) => event === 'watch.recorded');
  assert.equal(recorded.watchId, completion.watchId);
  assert.equal(recorded.accountId, completion.accountId);
  assert.doesNotMatch(JSON.stringify(entries), /Example series|Episode 1/);
});

test('brief buffering with an empty timeline preserves credits only for the next episode', async (t) => {
  const timeline = { media_duration: 3000 };
  for (const [next, at, expected] of [[2, 58, 1], [3, 58, 0], [2, 71, 0]]) {
    const player = await episodeMonitor(t);
    for (const seconds of [0, 10, 20, 30, 40]) {
      await player.send(seconds, episode(1, 2720 + seconds, 'playing', timeline));
    }
    await player.send(44, { state: 'buffering' });
    await player.send(49, episode(next, null, 'buffering', timeline));
    assert.deepEqual(player.events, []);
    await player.restart();
    await player.send(at, episode(next, 1, 'playing', timeline));
    assert.deepEqual(player.events.map(({ episode }) => episode.number), expected ? [1] : []);
  }
});

test('repeated idle snapshots cannot turn an early stop into a finish', async (t) => {
  const player = await episodeMonitor(t);
  for (const [seconds, position] of [[0, 70], [10, 80], [20, 90], [25, 95]]) {
    await player.send(seconds, episode(1, position));
  }
  await player.send(26, { state: 'idle' });
  await player.send(35, { state: 'idle' });
  assert.deepEqual(player.events, []);
});

test('an early stop or unrelated switch within the credits window leaves the journal empty', async (t) => {
  const timeline = { media_duration: 3000 };
  for (const transition of [{ state: 'idle' }, episode(3, 0, 'playing', timeline),
    episode(2, 0, 'playing', { ...timeline, media_series_title: 'Other series' })]) {
    const player = await episodeMonitor(t);
    for (const seconds of [0, 10, 20, 30, 40]) {
      await player.send(seconds, episode(1, 2720 + seconds, 'playing', timeline));
    }
    await player.send(50, transition);
    assert.deepEqual(player.events, []);
  }
});

test('the credits window is capped at five minutes and at 15 percent of a short episode', async (t) => {
  for (const [duration, remaining, expectedWatches] of [[3000, 300, 1], [3000, 301, 0], [900, 135, 1], [900, 136, 0]]) {
    const player = await episodeMonitor(t);
    for (const seconds of [0, 10, 20, 30, 40]) {
      await player.send(seconds, episode(1, duration - remaining - 40 + seconds, 'playing', { media_duration: duration }));
    }
    await player.send(50, episode(2, 0, 'playing', { media_duration: duration }));
    assert.equal(player.events.length, expectedWatches);
  }
});

test('an intervening pause cannot disappear when the next episode arrives in the same polling batch', async (t) => {
  const player = await episodeMonitor(t);
  for (const [seconds, position] of [[0, 70], [10, 80], [20, 90]]) await player.send(seconds, episode(1, position));
  player.push(20, episode(1, 90, 'paused'));
  player.push(30, episode(2, 0));
  await player.tick();
  assert.deepEqual(player.events, []);
});

test('a collector buffer overflow breaks continuity before evaluating the next episode', async (t) => {
  const player = await episodeMonitor(t);
  for (const [seconds, position] of [[0, 70], [10, 80], [20, 90]]) await player.send(seconds, episode(1, position));
  for (let second = 21; second <= 36; second++) player.push(second, { state: 'idle' });
  player.push(37, episode(2, 0));
  await player.tick();
  assert.deepEqual(player.events, []);
});

test('slow catalog identification does not delay capture or erase a newly completed episode', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-slow-catalog-'));
  t.after(() => rm(data, { recursive: true }));
  const file = join(data, 'playback.json');
  const user = { id: 'owner', username: 'owner', provider: 'local' };
  const lookup = Promise.withResolvers();
  const firstResult = Promise.withResolvers();
  const records = [];
  const lookups = [];
  let now;
  const monitor = await openPlaybackMonitor({ file, clock: () => now, resolve: async (media) => {
    lookups.push(media.episode.number);
    if (media.episode.number === 1) {
      lookup.resolve();
      await firstResult.promise;
    }
    return { tmdb: '43' };
  }, record: (_, observation, unresolved) => { records.push([observation.episode.number, unresolved]); } });
  const observe = (seconds, playback) => {
    now = start + seconds * 1000;
    if (playback.attributes) playback.attributes.media_series_tmdb_id = undefined;
    assert.equal(monitor.push(user, { device: 'apple-tv', playback }), true);
    return monitor.tick({ waitForCatalog: false });
  };
  await observe(0, episode(1, 70));
  await observe(10, episode(1, 80));
  await observe(20, episode(1, 90));
  const firstCapture = observe(30, episode(2, 0));
  try {
    await lookup.promise;
    assert.equal(await Promise.race([firstCapture.then(() => true), delay(100, false)]), true);
    await observe(100, episode(2, 70));
    await observe(110, episode(2, 80));
    await observe(120, episode(2, 90));
    await observe(130, episode(3, 0));
    assert.deepEqual(lookups, [1]);
    assert.deepEqual(records, [[1, true], [2, true]]);
    const observed = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(observed.pending.map(({ media }) => media.episode.number), [1, 2]);
  } finally {
    firstResult.resolve();
    await firstCapture;
  }
  await monitor.tick();
  await monitor.tick();
  assert.deepEqual(lookups, [1, 2]);
  assert.deepEqual(records, [[1, true], [2, true], [1, false], [2, false]]);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).pending, []);
});

test('autoplay records and delivers only the preceding episode, including through idle', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-autoplay-'));
  t.after(() => rm(data, { recursive: true }));
  const requests = [];
  const tracker = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body: JSON.parse(body) });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"detail":"accepted"}');
  });
  tracker.listen(0, '127.0.0.1');
  await once(tracker, 'listening');
  t.after(() => new Promise((resolve) => tracker.close(resolve)));
  const url = `http://127.0.0.1:${tracker.address().port}`;
  const simklPosts = [];
  let firstSimklPostAt;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const endpoint = new URL(input);
    if (endpoint.origin !== 'https://api.simkl.com') return originalFetch(input, options);
    assert.equal(options.headers.Authorization, 'Bearer fixture-access');
    assert.equal(endpoint.searchParams.get('client_id'), 'fixture-client');
    assert.equal(endpoint.pathname, '/sync/history');
    assert.equal(options.method, 'POST');
    simklPosts.push(JSON.parse(options.body));
    if (simklPosts.length === 1) {
      firstSimklPostAt = Date.now();
      return Response.json({ error: 'rate_limit' }, { status: 429, headers: { 'Retry-After': '40000' } });
    }
    return Response.json({ added: { movies: 0, shows: 0, episodes: 1 }, not_found: { movies: [], shows: [], episodes: [] } }, { status: 201 });
  });
  const stateFile = join(data, 'journal.json');
  await writeFile(stateFile, JSON.stringify({ auth: { clientId: 'fixture-client', access: 'fixture-access',
    refresh: 'fixture-refresh', expiresAt: Date.now() + 3600000 } }));
  const workspace = await openWorkspace(stateFile, { floppyUrls: [url],
    envFloppy: { url, key: 'fixture-key' }, envYamtrack: { url, token: 'fixture-token' } });
  const player = await episodeMonitor(t, workspace.recordPlayback);
  await player.send(0, episode(1, 70));
  await player.send(10, episode(1, 80));
  await player.send(20, episode(1, 90));
  await player.send(25, { state: 'idle' });
  assert.equal(player.events.length, 0);
  assert.deepEqual(workspace.status().events, []);
  assert.deepEqual(requests, []);
  assert.deepEqual(simklPosts, []);
  await player.send(30, episode(2, 2));
  await player.send(40, episode(2, 12));
  await t.waitFor(() => {
    const event = workspace.status().events[0];
    assert.equal(event.deliveryIssues?.simkl, 'rate-limited');
    assert.equal(event.targets.floppy, 'sent');
    assert.equal(event.targets.yamtrack, 'sent');
  }, { timeout: 1000 });
  assert.deepEqual(player.events.map(({ episode, episodeTitle }) => [episode.number, episodeTitle]), [[1, 'Episode 1']]);
  assert.deepEqual(workspace.status().events.map(({ episode, targets }) => [episode.number, targets]),
    [[1, { simkl: 'pending', floppy: 'sent', yamtrack: 'sent' }]]);
  const saved = savedHistory(stateFile);
  assert.equal(saved.events[0].targets.simkl, 'pending');
  assert.ok(saved.simklWriteAt >= firstSimklPostAt + 1200);
  assert.deepEqual(requests.map(({ path, body }) => [path, body.episode_number ?? body.Item?.IndexNumber]),
    [['/api/v1/scrobble/', 1], ['/webhook/jellyfin/fixture-token', 1]]);
  await t.waitFor(() => assert.equal(workspace.status().events[0].targets.simkl, 'sent'), { timeout: 4000 });
  assert.deepEqual(workspace.status().events[0].targets, { simkl: 'sent', floppy: 'sent', yamtrack: 'sent' });
  const payload = { shows: [{ ids: { tmdb: '43' }, title: 'Example series', watched_at: '2024-01-01T20:00:30.000Z',
    seasons: [{ number: 1, episodes: [{ number: 1 }] }] }] };
  assert.deepEqual(simklPosts, [payload, payload]);
  assert.equal(requests.length, 2);
  assert.deepEqual(workspace.status({ source: 'simkl', page: 1 }).historyPage.items[0]?.episode, { season: 1, number: 1 });
});

test('a pause, a stop before the end, a seek, or a different series cannot complete an episode', async (t) => {
  const cases = [
    ['pause', [[30, episode(1, 100, 'paused')], [35, { state: 'idle' }]]],
    ['stop', [[25, episode(1, 95, 'stopped')], [30, episode(2, 0)]]],
    ['seek', [[22, episode(1, 100)], [25, { state: 'idle' }]]],
    ['another series', [[30, episode(2, 0, 'playing', { media_series_title: 'A different series' })]]],
    ['unavailable', [[25, { state: 'unavailable' }], [30, episode(2, 0)]]],
    ['late signal', [[120, episode(2, 0)]]],
  ];
  for (const [name, samples] of cases) await t.test(name, async (scenario) => {
    const player = await episodeMonitor(scenario);
    for (const [seconds, position] of [[0, 70], [10, 80], [20, 90]]) await player.send(seconds, episode(1, position));
    for (const [seconds, playback] of samples) await player.send(seconds, playback);
    assert.equal(player.events.length, 0);
  });
});

test('Home Assistant polling records one watch through the account workspace across restart', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-ha-'));
  t.after(() => rm(data, { recursive: true }));
  const workspaceFile = join(data, 'watch.json');
  const collectFile = join(data, 'playback.json');
  let playerState;
  let clock = start;
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(playerState));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = { players: [['media_player.room', 'owner']], url: `http://127.0.0.1:${server.address().port}`,
    token: 'fake-ha-secret', interval: 10 };
  const user = { id: 'owner-id', provider: 'local', username: 'owner' };
  const options = { config, file: collectFile, getOwner: (name) => name === 'owner' ? user : undefined,
    clock: () => clock, resolve: ({ tmdb }) => ({ tmdb }), record: (_, observation) => workspace.recordPlayback(observation) };
  let workspace = await openWorkspace(workspaceFile, { floppyUrls: [] });
  let monitor = await openPlaybackMonitor(options);
  for (let seconds = 0; seconds <= 100; seconds += 10) {
    if (seconds === 50) {
      monitor = await openPlaybackMonitor(options);
      workspace = await openWorkspace(workspaceFile, { floppyUrls: [] });
    }
    clock = start + seconds * 1000;
    playerState = seconds === 100 ? entity(100, {}, 'stopped') :
      entity(seconds, { media_position_updated_at: new Date(clock).toISOString() });
    await monitor.tick();
  }
  const { events } = workspace.status();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].targets, {});
  assert.equal(events[0].watchedAt, '2024-01-01T20:01:40.000Z');
  assert.equal(monitor.view(user)[0].status, 'idle');
  assert.deepEqual(monitor.view({ ...user, username: 'other' }), []);
  assert.equal(requests.length, 11);
  assert.deepEqual(requests[0], ['GET', '/api/states/media_player.room', 'Bearer fake-ha-secret']);
});

test('Home Assistant discovery reads one inventory, honors explicit owners, and clears missing previews', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-ha-discovery-'));
  t.after(() => rm(data, { recursive: true }));
  const requests = [];
  let outage = false;
  const media = entity(30, { friendly_name: 'Living room', device_class: 'tv', manufacturer: 'Philips' });
  const speaker = { ...entity(30, { friendly_name: 'Bedroom speaker', device_class: 'speaker' }), entity_id: 'media_player.speaker' };
  const office = { ...media, entity_id: 'media_player.office', attributes: { ...media.attributes, device_class: 'receiver' } };
  let inventory = [media, speaker, office, { ...media, entity_id: 'sensor.temperature' }];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(outage ? 503 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(inventory));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const users = Object.fromEntries(['owner', 'other', 'unrelated'].map((username) => [username,
    { id: `${username}-id`, provider: 'local', username }]));
  let now = start;
  const monitor = await openPlaybackMonitor({
    config: { players: [['media_player.office', 'other']], discoveryOwner: 'owner', interval: 10,
      url: `http://127.0.0.1:${server.address().port}`, token: 'fixture' },
    file: join(data, 'playback.json'), getOwner: (name) => users[name], clock: () => now,
    record: () => assert.fail('A single sample cannot record a watch'),
  });
  await monitor.tick();
  assert.equal(monitor.view(users.owner)[0].brand, 'philips');
  assert.deepEqual(monitor.view(users.owner).map(({ entity, label }) => ({ entity, label })), [
    { entity: 'media_player.room', label: 'Living room' },
    { entity: 'media_player.speaker', label: 'Bedroom speaker' },
  ]);
  const [tv, audio] = monitor.view(users.owner);
  assert.equal(tv.preview.title, 'Example');
  assert.equal(tv.progressAgeMs, 0);
  assert.equal(tv.progressMaxAgeMs, 25000);
  now += 2400;
  assert.equal(monitor.view(users.owner)[0].progressAgeMs, 2400);
  assert.equal(monitor.view(users.owner)[0].preview.progress.position, 30);
  assert.equal(tv.audioOutput, undefined);
  assert.equal(audio.status, 'audio-output');
  assert.equal(audio.audioOutput, true);
  assert.equal(audio.preview, undefined);
  assert.deepEqual(monitor.view(users.other).map(({ entity }) => entity), ['media_player.office']);
  assert.equal(monitor.view(users.other)[0].preview.title, 'Example');
  assert.deepEqual(monitor.view(users.unrelated), []);
  now += 25000;
  assert.equal(monitor.view(users.owner)[0].status, 'unreachable');
  assert.equal(monitor.view(users.owner)[0].preview, undefined);
  assert.equal(monitor.view(users.owner)[1].audioOutput, true);
  outage = true;
  await monitor.tick();
  assert.equal(monitor.view(users.owner)[0].status, 'unreachable');
  assert.equal(monitor.view(users.owner)[0].preview, undefined);
  const offlineSpeaker = monitor.view(users.owner)[1];
  assert.equal(offlineSpeaker.status, 'unreachable');
  assert.equal(offlineSpeaker.audioOutput, true);
  assert.equal(offlineSpeaker.label, 'Bedroom speaker');
  outage = false;
  inventory = [{ ...speaker, state: 'unavailable', attributes: { device_class: 'receiver' } }, office];
  await monitor.tick();
  assert.equal(monitor.view(users.owner)[0].audioOutput, undefined);
  inventory = [office];
  await monitor.tick();
  assert.deepEqual(monitor.view(users.owner), []);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(([method, path, auth]) => method === 'GET' && path === '/api/states' && auth === 'Bearer fixture'));
});

test('active collector timeline reports its age until playback pauses or becomes stale', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-timeline-'));
  t.after(() => rm(data, { recursive: true }));
  const user = { id: 'owner-id', provider: 'local', username: 'owner' };
  let now = start;
  const monitor = await openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now });
  const push = (position, state) => monitor.push(user, { device: 'player', playback: entity(position, {}, state) });
  const player = () => monitor.view(user)[0];
  push(30, 'playing');
  now += 1250;
  assert.equal(player().progressAgeMs, 1250);
  assert.equal(player().progressMaxAgeMs, 25000);
  assert.equal(player().preview.progress.position, 30);
  push(5, 'playing');
  assert.equal(player().progressAgeMs, 0);
  assert.equal(player().preview.progress.position, 5);
  for (const state of ['paused', 'buffering']) {
    push(5, state);
    now += 1200;
    assert.equal(player().progressAgeMs, undefined);
    assert.equal(player().progressMaxAgeMs, undefined);
  }
  push(5, 'playing');
  now += 30000;
  assert.equal(player().preview, undefined);
  assert.equal(player().progressAgeMs, undefined);
});

test('a known audio output stays distinct from a reader while it is unreachable', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-audio-output-'));
  t.after(() => rm(data, { recursive: true }));
  const user = { id: 'owner-id', provider: 'local', username: 'owner' };
  let now = start;
  const monitor = await openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now });
  assert.equal(monitor.push(user, { device: 'speaker', playback: { state: 'audio-output' } }), true);
  assert.equal(monitor.view(user)[0].status, 'audio-output');
  now += 30000;
  const [speaker] = monitor.view(user);
  assert.equal(speaker.status, 'unreachable');
  assert.equal(speaker.audioOutput, true);
  assert.equal(speaker.preview, undefined);
  assert.equal(monitor.push(user, { device: 'speaker', playback: { state: 'unavailable' } }), true);
  assert.equal(monitor.view(user)[0].status, 'unreachable');
  assert.equal(monitor.view(user)[0].audioOutput, true);
  assert.equal(monitor.push(user, { device: 'speaker', playback: entity(30) }), true);
  assert.equal(monitor.view(user)[0].audioOutput, undefined);
  assert.equal(monitor.view(user)[0].preview.title, 'Example');
});

test('Home Assistant artwork is discarded if the media changes during the request', { timeout: 8000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-ha-artwork-'));
  t.after(() => rm(data, { recursive: true }));
  let artworkRequested;
  const requested = new Promise((resolve) => { artworkRequested = resolve; });
  let sendArtwork;
  const server = http.createServer((req, res) => {
    sendArtwork = () => res.writeHead(200, { 'Content-Type': 'image/png' }).end(
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=', 'base64'),
    );
    artworkRequested();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const user = { id: 'owner-id', provider: 'local', username: 'owner' };
  let current = episode(1, 15, 'playing', { entity_picture: '/same-series-art' });
  const monitor = await openPlaybackMonitor({
    config: { players: [['media_player.room', 'owner']], interval: 10,
      url: `http://127.0.0.1:${server.address().port}`, token: 'fixture' },
    file: join(data, 'playback.json'), getOwner: () => user, clock: () => start, read: async () => current,
    record: () => assert.fail('A single sample cannot record a watch'),
  });
  await monitor.tick();
  const { entity: device, artworkKey: oldKey } = monitor.view(user)[0];
  assert.match(oldKey, /^[a-f0-9]{64}$/);
  const oldArtwork = monitor.getArtwork(user, device, oldKey);
  await requested;
  current = episode(2, 15, 'paused', { entity_picture: '/same-series-art' });
  await monitor.tick();
  sendArtwork();
  assert.equal(await oldArtwork, undefined);
  assert.notEqual(monitor.view(user)[0].artworkKey, oldKey);
  assert.equal(await monitor.getArtwork(user, device, oldKey), undefined);
  current = entity(0, { entity_picture: '/same-series-art' }, 'idle');
  await monitor.tick();
  assert.equal(monitor.view(user)[0].artworkKey, undefined);
});

test('the catalog matches exact identity and episode numbering before forwarding', async () => {
  const sample = { title: 'Example', episodeTitle: 'S2: E4 – The episode', duration: 1800, episode: { season: 2, number: 4 } };
  const search = [{ id: 42, name: 'Example' }, { id: 43, name: 'Example' }, { id: 99, name: 'Different' }];
  let ambiguous = false;
  const resolver = createCatalogResolver(async (path) => {
    if (path === 'search/tv') return { total_pages: 1, results: search };
    return { runtime: 30, season_number: 2, episode_number: 4, name: path.startsWith('tv/42') || ambiguous ? 'The episode' : 'Different' };
  });
  assert.deepEqual(await resolver(sample), { tmdb: '42' });
  ambiguous = true;
  assert.equal(await resolver({ ...sample, duration: 1801 }), undefined);
  assert.equal(await resolver({ ...sample, episodeTitle: 'Wrong episode' }), undefined);
});

test('the public catalog resolves movie, series, and anime IDs without credentials and rejects ambiguity', async () => {
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  const entities = {
    Q1: { labels: { fr: { value: 'Le film' } }, claims: { P4947: [claim('42')],
      P577: [claim({ time: '+2017-01-01T00:00:00Z' })], P2047: [claim({ amount: '+120', unit: 'https://www.wikidata.org/entity/Q7727' })] } },
    Q2: { labels: { en: { value: 'Series' } }, claims: { P4983: [claim('43')], P345: [claim('tt1234567')] } },
    Q3: { labels: { en: { value: 'Anime' } }, claims: { P4983: [claim('44')], P345: [claim('tt2345678')] } },
  };
  const searches = new Map([['Le film', ['Q1']], ['Series', ['Q2']], ['Anime', ['Q3']]]);
  const contact = 'catalog+test@example.invalid';
  const { public: resolve } = await openCatalog({ wikidataContact: contact, fetcher: async (url, init) => {
    assert.equal('Authorization' in init.headers, false);
    assert.equal(init.redirect, 'manual');
    const params = url.searchParams;
    if (url.hostname === 'www.wikidata.org') {
      assert.equal(init.headers['User-Agent'], `streamrr/0.1.0 (${contact})`);
      if (params.get('action') === 'wbsearchentities') return Response.json({ search: searches.get(params.get('search')).map((id) => ({ id })) });
      assert.equal(params.get('action'), 'wbgetentities');
      return Response.json({ entities: Object.fromEntries(params.get('ids').split('|').map((id) => [id, entities[id]])) });
    }
    assert.equal(url.hostname, 'api.tvmaze.com');
    assert.doesNotMatch(init.headers['User-Agent'], /example\.invalid/);
    if (url.pathname === '/lookup/shows') return new Response(null, { status: 301, headers: {
      Location: params.get('imdb') === 'tt1234567' ? '/shows/6' : '/shows/7',
    } });
    const anime = url.pathname === '/shows/7/episodebynumber';
    assert.ok(anime || url.pathname === '/shows/6/episodebynumber');
    return Response.json({ season: 1, number: 2, name: anime ? 'Anime chapter' : 'Series chapter', runtime: anime ? 25 : 50 });
  } });
  const movie = { title: 'Le film', duration: 7200, year: 2017 };
  assert.deepEqual(await resolve(movie), { tmdb: '42' });
  assert.equal(await resolve({ ...movie, year: 2016 }), undefined);
  const number = { season: 1, number: 2 };
  assert.deepEqual(await resolve({ title: 'Series', duration: 3000, episode: number, episodeTitle: 'Series chapter' }), { tmdb: '43' });
  const anime = { title: 'Anime', duration: 1480, episode: number, episodeTitle: 'Anime chapter' };
  assert.deepEqual(await resolve(anime), { tmdb: '44' });
  assert.equal(await resolve({ ...anime, episode: { ...number, number: 3 } }), undefined);
  assert.equal(await resolve({ ...anime, episodeTitle: 'Wrong chapter' }), undefined);
  entities.Q4 = { ...entities.Q1, claims: { ...entities.Q1.claims, P4947: [claim('45')] } };
  searches.set('Le film', ['Q1', 'Q4']);
  assert.equal(await resolve({ ...movie, duration: 7201 }), undefined);
  await assert.rejects(openCatalog({ wikidataContact: 'invalid@example.invalid\r\nX-Unwanted: value' }), /must be an email address/);
});

test('public episode titles in another language require a matching TVmaze episode identifier', async () => {
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  const series = { labels: { fr: { value: 'Série exemple' } }, claims: { P4983: [claim('44')], P345: [claim('tt2345678')] } };
  const localized = { aliases: { fr: [{ value: 'Un épisode traduit' }] },
    claims: { P11294: [claim('120')], P1476: [claim({ language: 'fr', text: 'Autre titre traduit' })] } };
  const different = { labels: { fr: { value: 'Une autre histoire' } }, claims: { P11294: [claim('121')] } };
  let localizedSearches = 0;
  const { public: resolve } = await openCatalog({ fetcher: async (url, init) => {
    assert.equal('Authorization' in init.headers, false);
    if (url.hostname === 'www.wikidata.org') {
      switch (url.searchParams.get('action')) {
        case 'wbsearchentities': return Response.json({ search: [{ id: 'Q1' }] });
        case 'wbgetentities': return Response.json({ entities: url.searchParams.get('ids') === 'Q1' ? { Q1: series } : { Q2: localized, Q3: different } });
        case 'query':
          localizedSearches++;
          assert.equal(url.searchParams.get('srsearch'), 'haswbstatement:P11294=120');
          return Response.json({ query: { search: [{ title: 'Q2' }, { title: 'Q3' }] } });
        default: assert.fail('Unexpected Wikidata request');
      }
    }
    assert.equal(url.hostname, 'api.tvmaze.com');
    if (url.pathname === '/lookup/shows') return new Response(null, { status: 301, headers: { Location: '/shows/6' } });
    assert.equal(url.pathname, '/shows/6/episodebynumber');
    return Response.json({ id: 120, season: 2, number: 4, name: 'Original title', runtime: 24 });
  } });
  const sample = { title: 'Série exemple', duration: 1440, episode: { season: 2, number: 4 } };
  assert.deepEqual(await resolve({ ...sample, episodeTitle: 'Original title' }), { tmdb: '44' });
  assert.equal(localizedSearches, 0);
  assert.deepEqual(await resolve({ ...sample, episodeTitle: 'Un épisode traduit' }), { tmdb: '44' });
  assert.deepEqual(await resolve({ ...sample, episodeTitle: 'Autre titre traduit' }), { tmdb: '44' });
  assert.equal(await resolve({ ...sample, episodeTitle: 'Une autre histoire' }), undefined);
  assert.equal(localizedSearches, 3);
  assert.equal(await resolve({ ...sample, duration: 3000, episodeTitle: 'Un épisode traduit' }), undefined);
  assert.equal(localizedSearches, 3);
});

test('localized episodes without a translated catalog title require matching series IDs and a close runtime', async () => {
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  const series = { aliases: { fr: [{ value: 'Le titre français' }] }, claims: {
    P4983: [claim('44')], P345: [claim('tt2345678')], P8600: [claim('6')],
  } };
  let conflictingTitle = false;
  let conflictingLink = false;
  let ambiguousSeries = false;
  let runtime = 61;
  const fetcher = async (url) => {
    const params = url.searchParams;
    if (url.hostname === 'www.wikidata.org') {
      if (params.get('action') === 'wbsearchentities') return Response.json({ search: (ambiguousSeries ? ['Q1', 'Q3'] : ['Q1']).map((id) => ({ id })) });
      if (params.get('action') === 'query') return Response.json({ query: { search: conflictingTitle ? [{ title: 'Q2' }] : [] } });
      if (params.get('ids') === 'Q2') return Response.json({ entities: { Q2: {
        aliases: { fr: [{ value: 'Titre français incompatible' }] }, claims: { P11294: [claim('120')] },
      } } });
      return Response.json({ entities: ambiguousSeries ? { Q1: series, Q3: { ...series, claims: { ...series.claims, P4983: [claim('45')] } } } : { Q1: series } });
    }
    if (url.pathname === '/lookup/shows') return new Response(null, { status: 301, headers: { Location: conflictingLink ? '/shows/7' : '/shows/6' } });
    return Response.json({ id: 120, season: 1, number: 8, name: 'Share the Fantasy', runtime });
  };
  const sample = { title: 'Le titre français', episodeTitle: 'Partagez ce rêve', duration: 3664, episode: { season: 1, number: 8 } };
  const { public: resolve } = await openCatalog({ fetcher });
  assert.deepEqual(await resolve(sample), { tmdb: '44' });
  assert.equal(await resolve({ ...sample, duration: 3900 }), undefined);
  assert.equal(await resolve({ ...sample, episode: { season: 1, number: 9 } }), undefined);
  conflictingTitle = true;
  assert.equal(await resolve({ ...sample, duration: 3665 }), undefined);
  conflictingTitle = false;
  conflictingLink = true;
  assert.equal(await (await openCatalog({ fetcher })).public(sample), undefined);
  conflictingLink = false;
  ambiguousSeries = true;
  assert.equal(await (await openCatalog({ fetcher })).public(sample), undefined);
  ambiguousSeries = false;
  runtime = 48;
  const { public: resolveRuntime } = await openCatalog({ fetcher });
  assert.deepEqual(await resolveRuntime({ ...sample, duration: 3053 }), { tmdb: '44' });
  assert.equal(await resolveRuntime({ ...sample, duration: 3061 }), undefined);
});

test('Disney+ can confirm an episode with a different runtime using its exact public content ID', async () => {
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  const id = '2e73b7dd-f612-4bd3-83ce-3e9d8c2603d1';
  const parent = 'a67a233c-fcfe-4e8e-b000-052603ddd616';
  const season = '503a17aa-1661-4f10-a0e0-3ae9168567f6';
  const base = '/en-fr/browse/entity-';
  const unexpectedHosts = [];
  let invalid;
  const fetcher = async (url, options) => {
    if (url.hostname === 'www.wikidata.org') {
      if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q1' }] });
      return Response.json({ entities: { Q1: { labels: { fr: { value: 'Example show' } }, claims: {
        P4983: [claim('44')], P345: [claim('tt2345678')], P8600: [claim('6')],
      } } } });
    }
    if (url.hostname === 'api.tvmaze.com') {
      if (url.pathname === '/lookup/shows') return new Response(null, { status: 301, headers: { Location: '/shows/6' } });
      if (url.pathname === '/shows/6') return Response.json({ name: 'Example show' });
      return Response.json({ id: 120, season: 13, number: 11, name: 'Original title', runtime: 44 });
    }
    if (url.origin !== 'https://www.disneyplus.com') {
      unexpectedHosts.push(url.host);
      return new Response(null, { status: 404 });
    }
    assert.equal(options.redirect, 'manual');
    if (url.pathname === base + id) {
      return new Response(null, { status: 307, headers: { Location: invalid === 'redirect' ?
        'https://example.com/episode' : base + parent } });
    }
    assert.equal(url.pathname, base + parent);
    const selected = url.searchParams.get('season');
    assert.ok(!selected || selected === season);
    const blocks = [{ _type: 'Episodes', seriesTitle: 'Example show', selectedSeasonId: selected,
      seasons: [{ id: season, name: '13' }], episodes: selected ? [
        { _id: invalid === 'different-id' ? parent : id, title: invalid === 'different-episode' ?
          '13: E12 Original title' : '13: E11 Original title' },
      ] : [] }];
    const data = { props: { pageProps: { stitchDocument: { mainContent: blocks } } } };
    return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`);
  };
  const media = { platform: 'Disney+', title: 'Example show', episodeTitle: 'Titre français',
    episode: { season: 13, number: 11 }, disneyContentId: id, duration: 1945 };
  for (const kind of [undefined, 'different-id', 'different-episode', 'redirect']) {
    invalid = kind;
    const { public: resolve } = await openCatalog({ fetcher });
    assert.deepEqual(await resolve(media), kind ? undefined : { tmdb: '44' });
    const translated = await openCatalog({ fetcher: (url, options) => {
      if (url.searchParams.get('search') === 'Titre local') return Response.json({ search: [] });
      return fetcher(url, options);
    } });
    assert.deepEqual(await translated.public({ ...media, title: 'Titre local', duration: 2640 }), kind ? undefined : { tmdb: '44' });
  }
  assert.deepEqual(unexpectedHosts, []);
});

test('Disney+ disambiguates namesakes only with a unique original episode and consistent series IDs', async () => {
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  const series = (id) => ({ labels: { en: { value: 'Shared title' } }, claims: {
    P4983: [claim('50' + id)], P8600: [claim(id)], P345: [claim('tt123456' + id)],
  } });
  const media = { title: 'Shared title', platform: 'Disney+', episode: { season: 2, number: 5 },
    episodeTitle: 'Titre traduit', disneyContentId: '981504d1-821e-476b-bc74-b3e47981654e', duration: 1360 };
  for (const variant of ['unique', 'ambiguous', 'wrong-id', 'wrong-link', 'wrong-show']) {
    const fetcher = async (url) => {
      if (url.hostname === 'www.wikidata.org') {
        if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q1' }, { id: 'Q2' }] });
        return Response.json({ entities: { Q1: series('1'), Q2: series('2') } });
      }
      if (url.hostname === 'www.disneyplus.com') {
        const blocks = [{ _type: 'Episodes', seriesTitle: variant === 'wrong-show' ? 'Other' : media.title,
          seoSeasons: [{ episodes: [{ _id: variant === 'wrong-id' ? 'other' : media.disneyContentId,
            title: 'S2:E5 Original name' }] }] }];
        const data = { props: { pageProps: { stitchDocument: { mainContent: blocks } } } };
        return new Response(`<script id="__NEXT_DATA__">${JSON.stringify(data)}</script>`);
      }
      if (url.pathname === '/lookup/shows') {
        const id = variant === 'wrong-link' ? '3' : url.searchParams.get('imdb').at(-1);
        return new Response(null, { status: 301, headers: { Location: '/shows/' + id } });
      }
      if (url.pathname.endsWith('/episodebynumber')) return Response.json({ ...media.episode, runtime: 30,
        name: variant === 'ambiguous' || url.pathname.startsWith('/shows/2/') ? 'Original name' : 'Another episode' });
      return Response.json({ name: media.title });
    };
    assert.deepEqual(await (await openCatalog({ fetcher })).public(media), variant === 'unique' ? { tmdb: '502' } : undefined, variant);
  }
});

test('public recognition fills partial episodes on different platforms and rejects ambiguous matches', async () => {
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  let duplicate = false;
  const fetcher = async (url) => {
    if (url.hostname === 'www.wikidata.org') {
      if (url.searchParams.get('action') === 'wbsearchentities') {
        return Response.json({ search: [{ id: url.searchParams.get('search') === 'Example series' ? 'Q1' : 'Q2' }] });
      }
      return Response.json({ entities: {
        Q1: { labels: { en: { value: 'Example series' } }, claims: {
          P4983: [claim('44')], P345: [claim('tt2345678')], P8600: [claim('6')], P4947: [claim('91')],
          P2047: [claim({ amount: '+42', unit: 'http://www.wikidata.org/entity/Q7727' })],
        } },
        Q2: { labels: { en: { value: 'Example film' } }, claims: {
          P4947: [claim('90')], P2047: [claim({ amount: '+50', unit: 'http://www.wikidata.org/entity/Q7727' })],
        } },
      } });
    }
    if (url.pathname === '/lookup/shows') return new Response(null, { status: 301, headers: { Location: '/shows/6' } });
    const episode = { id: 120, season: 2, number: 4, name: 'An episode title', runtime: 42 };
    if (url.pathname.endsWith('/episodes')) return Response.json([episode, { ...episode, season: 3, name: duplicate ? episode.name : 'Other title' }]);
    return Response.json(episode);
  };
  const show = { title: 'Example series', episodeTitle: 'An episode title', duration: 2520 };
  const { public: resolve } = await openCatalog({ fetcher });
  assert.deepEqual(await resolve({ ...show, platform: 'Netflix', episodeHint: { season: 2 } }),
    { tmdb: '44', episode: { season: 2, number: 4 }, episodeTitle: show.episodeTitle });
  assert.deepEqual(await resolve({ title: show.title, platform: 'Paramount+', duration: show.duration, episodeHint: { season: 2, number: 4 } }),
    { tmdb: '44', episode: { season: 2, number: 4 } });
  assert.deepEqual(await resolve({ title: 'Example film', platform: 'Prime Video', duration: 3000, mediaKindUnknown: true }), { tmdb: '90' });
  assert.equal(await resolve({ title: show.title, platform: 'Apple TV', duration: show.duration, mediaKindUnknown: true }), undefined);
  duplicate = true;
  assert.equal(await (await openCatalog({ fetcher })).public({ ...show, platform: 'CANAL+', episodeHint: {} }), undefined);
});

test('automatic recognition enriches active playback and retries partial watches after restart', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-recognition-'));
  t.after(() => rm(data, { recursive: true }));
  const owner = { id: 'owner' };
  const episode = { season: 2, number: 4 };
  const lookup = Promise.withResolvers();
  let available = false;
  const workspace = await openWorkspace(join(data, 'state.json'), { catalog: {
    resolver: () => undefined,
    public: (media) => media.episodeHint ? lookup.promise : available ? { tmdb: '90' } : undefined,
  } });
  let now = Date.now() - 1500000;
  const create = () => openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now,
    findOwner: () => owner, resolve: (media) => workspace.resolveMedia(media),
    record: (_, media, unidentified) => workspace.recordPlayback(media, unidentified) });
  let monitor = await create();
  const send = async (device, playback) => monitor.ingest(owner, { device, playback, observedAt: now });
  const series = { app_name: 'Netflix', media_tmdb_id: undefined, media_content_type: 'tvshow',
    media_series_title: 'Example series', media_title: 'An episode title', media_season: 2 };
  await send('apple-tv', entity(0, series));
  assert.equal(monitor.view(owner)[0].preview.episode, undefined);
  lookup.resolve({ tmdb: '44', episode });
  await delay(0);
  assert.deepEqual(monitor.view(owner)[0].preview.episode, episode);
  for (let position = 10; position <= 100; position += 10) {
    now += 10000;
    await send('apple-tv', entity(position, series));
    await send('other-player', entity(position, { app_name: 'Paramount+', media_tmdb_id: undefined,
      media_content_type: 'video', media_title: 'Example film' }));
  }
  now += 1000;
  await send('apple-tv', { state: 'idle' });
  await send('other-player', { state: 'idle' });
  await monitor.tick();
  assert.equal(workspace.status().events.find((item) => item.title === 'Example film').type, 'unknown');
  available = true;
  now += 10 * 60000;
  monitor = await create();
  await monitor.tick();
  const watches = workspace.status().events;
  assert.equal(watches.length, 2);
  assert.deepEqual(watches.find((item) => item.title === 'Example series').episode, episode);
  assert.equal(watches.find((item) => item.title === 'Example series').ids.tmdb, '44');
  assert.equal(watches.find((item) => item.title === 'Example film').ids.tmdb, '90');
});

test('public catalog requests pause until the provider Retry-After window has elapsed', async () => {
  let now = start;
  let requests = 0;
  const { public: resolve } = await openCatalog({ clock: () => now, fetcher: async () => {
    requests++;
    if (now === start) return Response.json({}, { status: 429, headers: { 'Retry-After': requests === 1 ? '9' : '12' } });
    return Response.json({ search: [] });
  } });
  const media = { title: 'Fixture movie', duration: 7200 };
  await assert.rejects(resolve(media), (error) => error.message === 'Public catalog rate limited' &&
    error.retryAt === start + (requests === 1 ? 9000 : 12000));
  const initial = requests;
  const resumeAt = start + (initial === 1 ? 9000 : 12000);
  now = resumeAt - 1000;
  await assert.rejects(resolve(media), { message: 'Public catalog rate limited', retryAt: resumeAt });
  assert.equal(requests, initial);
  now += 1000;
  assert.equal(await resolve(media), undefined);
  assert.ok(requests > initial);
});

test('a watch identified through the collector is removed from the catalog queue before its next retry', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-identified-watch-'));
  t.after(() => rm(data, { recursive: true }));
  const file = join(data, 'playback.json');
  const owner = { id: 'owner-id', username: 'owner', provider: 'local' };
  const workspace = await openWorkspace(join(data, 'account.json'), { floppyUrls: [] });
  const now = start + 60000;
  const device = 'apple-tv';
  const entityKey = `push:${owner.id}:${device}`;
  const observed = { platform: 'Prime Video', title: 'Example series', episode: { season: 1, number: 8 } };
  const recorded = { id: 'a59700ff-df89-41fa-8a26-de0a8323ed92', ...observed, watchedAt: new Date(start).toISOString() };
  const stillPending = { ...recorded, id: '45773e24-9b6b-47bd-9d8b-452f76a834cc', episode: { season: 1, number: 9 } };
  await workspace.recordPlayback(recorded, true);
  await workspace.recordPlayback(stillPending, true);
  await writeFile(file, JSON.stringify({
    players: {},
    pending: [recorded, stillPending].map(({ id, episode }) => ({
      id, owner: owner.id, entity: entityKey, at: start, next: now + 60000, recorded: true,
      rateLimited: true, media: { ...observed, episode },
    })),
  }));
  const monitor = await openPlaybackMonitor({
    file, clock: () => now, findOwner: (id) => id === owner.id ? owner : undefined,
    findIdentifiedWatches: (_, ids) => workspace.identifiedWatches(ids),
    resolve: () => assert.fail('Neither retry should be due'),
  });
  monitor.push(owner, { device, playback: { state: 'idle' } });
  await monitor.tick();
  assert.equal(monitor.view(owner)[0].unresolved, 2);

  await workspace.recordPlayback({ ...recorded, tmdb: '42' });
  await monitor.tick();
  assert.equal(monitor.view(owner)[0].unresolved, 1);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).pending.map(({ id }) => id), [stillPending.id]);
  assert.deepEqual(monitor.catalogRetries(owner, workspace.status().events), {
    [stillPending.id]: new Date(now + 60000).toISOString(),
  });
});

test('a completed watch uses the catalog retry deadline across restart', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-catalog-retry-'));
  t.after(() => rm(data, { recursive: true }));
  const file = join(data, 'playback.json');
  const owner = { id: 'owner-id', username: 'owner', provider: 'local' };
  const resumeAt = start + 109000;
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  let now = start;
  let requests = 0;
  const catalog = await openCatalog({ clock: () => now, fetcher: async (url) => {
    requests++;
    if (now < resumeAt) return Response.json({}, { status: 429, headers: { 'Retry-After': '9' } });
    if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q42' }] });
    return Response.json({ entities: { Q42: { labels: { en: { value: 'Example' } }, claims: {
      P4947: [claim('42')], P2047: [claim({ amount: '+100', unit: 'http://www.wikidata.org/entity/Q11574' })],
    } } } });
  } });
  const workspace = await workspaceWithDeferredTracker(join(data, 'account.json'), 'floppy', { catalog });
  const options = { file, clock: () => now, findOwner: (id) => id === owner.id ? owner : undefined,
    resolve: workspace.resolveMedia, record: (_, observation, unresolved) => workspace.recordPlayback(observation, unresolved) };
  let monitor = await openPlaybackMonitor(options);
  for (let seconds = 0; seconds <= 100; seconds += 10) {
    now = start + seconds * 1000;
    monitor.push(owner, { device: 'apple-tv', playback: entity(seconds, { media_tmdb_id: undefined },
      seconds === 100 ? 'stopped' : 'playing') });
    await monitor.tick();
  }
  const first = workspace.status().events[0];
  assert.equal(first.targets.floppy, 'awaiting-id');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).pending[0].next, resumeAt);
  const expectedRetry = { [first.id]: new Date(resumeAt).toISOString() };
  assert.deepEqual(monitor.catalogRetries(owner, [first]), expectedRetry);
  assert.deepEqual(monitor.catalogRetries({ ...owner, id: 'other-id' }, [first]), {});
  assert.deepEqual(monitor.catalogRetries(owner, []), {});
  const expectedDiagnostic = { [first.id]: { state: 'rate-limited', retryAt: expectedRetry[first.id] } };
  assert.deepEqual(monitor.catalogDiagnostics(owner, [first]), expectedDiagnostic);
  assert.notEqual(monitor.catalogDiagnostics({ ...owner, id: 'other-id' }, [first])[first.id].state, 'rate-limited');
  const before = requests;
  monitor = await openPlaybackMonitor(options);
  assert.deepEqual(monitor.view(owner), []);
  assert.deepEqual(monitor.catalogRetries(owner, [first]), expectedRetry);
  assert.deepEqual(monitor.catalogDiagnostics(owner, [first]), expectedDiagnostic);
  now = resumeAt - 1;
  await monitor.tick();
  assert.equal(requests, before);
  now = resumeAt;
  await monitor.tick();
  assert.ok(requests > before);
  assert.deepEqual(workspace.status().events.map(({ id, ids, targets }) => [id, ids.tmdb, targets]),
    [[first.id, '42', { floppy: 'pending' }]]);
  assert.deepEqual(monitor.catalogRetries(owner, [first]), {});
  assert.deepEqual(monitor.catalogDiagnostics(owner, workspace.status().events), {});
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).pending, []);
});

test('public catalog reuses series mappings across episodes and restarts, then renews them after expiry', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-series-cache-'));
  t.after(() => rm(data, { recursive: true }));
  const seriesCacheFile = join(data, 'series.json');
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  const series = { labels: { en: { value: 'Fixture show' } }, claims: { P4983: [claim('44')], P345: [claim('tt2345678')] } };
  const requests = [];
  let now = start;
  const options = { seriesCacheFile, clock: () => now, fetcher: async (url) => {
    requests.push(`${url.origin}${url.pathname}`);
    if (url.hostname === 'www.wikidata.org') {
      if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q1' }] });
      assert.equal(url.searchParams.get('action'), 'wbgetentities');
      return Response.json({ entities: { Q1: series } });
    }
    assert.equal(url.hostname, 'api.tvmaze.com');
    if (url.pathname === '/lookup/shows') return new Response(null, { status: 301, headers: { Location: '/shows/6' } });
    if (url.pathname === '/shows/6') return Response.json({ premiered: '2021-01-01' });
    assert.equal(url.pathname, '/shows/6/episodebynumber');
    const number = Number(url.searchParams.get('number'));
    return Response.json({ season: 1, number, name: `Chapter ${number}`, runtime: 24 });
  } };
  const { public: resolve } = await openCatalog(options);
  const episode = (number) => ({ title: 'Fixture show', year: 2021, duration: 1440, episodeTitle: `Chapter ${number}`,
    episode: { season: 1, number } });
  assert.deepEqual(await resolve(episode(1)), { tmdb: '44' });
  const coldRequests = requests.splice(0);
  assert.ok(coldRequests.length >= 5);
  assert.deepEqual(await resolve(episode(2)), { tmdb: '44' });
  assert.deepEqual(requests.splice(0), ['https://api.tvmaze.com/shows/6/episodebynumber']);
  assert.equal(await resolve({ ...episode(3), episodeTitle: 'Wrong title' }), undefined);
  assert.deepEqual(requests.splice(0), ['https://api.tvmaze.com/shows/6/episodebynumber']);
  const stored = await readFile(seriesCacheFile, 'utf8');
  assert.doesNotMatch(stored, /Fixture show|Chapter/);
  const [[key, value]] = Object.entries(JSON.parse(stored));
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.deepEqual(value.result, [{ tmdb: '44', imdb: 'tt2345678' }]);
  const { public: afterRestart } = await openCatalog(options);
  assert.deepEqual(await afterRestart(episode(4)), { tmdb: '44' });
  assert.deepEqual(requests.splice(0), coldRequests.filter((url) => url.startsWith('https://api.tvmaze.com/')));
  now += 24 * 60 * 60 * 1000;
  const { public: afterExpiry } = await openCatalog(options);
  assert.deepEqual(await afterExpiry(episode(2)), { tmdb: '44' });
  assert.deepEqual(requests, coldRequests);
});

test('public catalog uses a direct TVmaze series ID and preserves IMDb fallback', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-direct-tvmaze-'));
  t.after(() => rm(data, { recursive: true }));
  const seriesCacheFile = join(data, 'series.json');
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  const direct = { labels: { en: { value: 'Direct show' } }, claims: { P4983: [claim('44')], P8600: [claim('6')] } };
  const stale = { labels: { en: { value: 'Stale link show' } },
    claims: { P4983: [claim('45')], P8600: [claim('7')], P345: [claim('tt2345678')] } };
  const paths = [];
  const options = { seriesCacheFile, fetcher: async (url) => {
    const params = url.searchParams;
    if (url.hostname === 'www.wikidata.org') {
      paths.push('wiki');
      if (params.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: params.get('search') === 'Direct show' ? 'Q1' : 'Q2' }] });
      return Response.json({ entities: params.get('ids') === 'Q1' ? { Q1: direct } : { Q2: stale } });
    }
    assert.equal(url.hostname, 'api.tvmaze.com');
    paths.push(url.pathname);
    if (url.pathname === '/shows/7/episodebynumber') return new Response(null, { status: 404 });
    if (url.pathname === '/lookup/shows') {
      assert.equal(params.get('imdb'), 'tt2345678');
      return new Response(null, { status: 301, headers: { Location: '/shows/6' } });
    }
    assert.equal(url.pathname, '/shows/6/episodebynumber');
    const number = Number(params.get('number'));
    return Response.json({ season: 1, number, name: `Chapter ${number}`, runtime: 24 });
  } };
  const episode = (title, number) => ({ title, duration: 1440, episodeTitle: `Chapter ${number}`, episode: { season: 1, number } });
  const { public: resolve } = await openCatalog(options);
  assert.deepEqual(await resolve(episode('Direct show', 1)), { tmdb: '44' });
  assert.deepEqual(paths.splice(0).filter((path) => path !== 'wiki'), ['/shows/6/episodebynumber']);
  const { public: afterRestart } = await openCatalog(options);
  assert.deepEqual(await afterRestart(episode('Direct show', 2)), { tmdb: '44' });
  assert.deepEqual(paths.splice(0), ['/shows/6/episodebynumber']);
  assert.deepEqual(await afterRestart(episode('Stale link show', 1)), { tmdb: '45' });
  assert.deepEqual(paths.filter((path) => path !== 'wiki'), ['/shows/7/episodebynumber', '/lookup/shows', '/shows/6/episodebynumber']);
});

test('a directly connected player reaches the journal without Home Assistant', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-push-'));
  t.after(() => rm(data, { recursive: true }));
  const user = { id: 'one', username: 'owner', provider: 'local' };
  const records = [];
  let clock = start;
  const monitor = await openPlaybackMonitor({ file: join(data, 'state.json'), clock: () => clock,
    resolve: ({ tmdb }) => ({ tmdb }), record: (owner, value) => { records.push([owner.id, value]); } });
  for (let seconds = 0; seconds <= 100; seconds += 10) {
    clock = start + seconds * 1000;
    assert.equal(monitor.push(user, { device: 'apple-tv-4k', playback: entity(seconds, {}, seconds === 100 ? 'stopped' : 'playing') }), true);
    await monitor.tick();
    if (seconds < 100) assert.equal(records.length, 0);
  }
  assert.equal(records.length, 1);
  assert.equal(records[0][0], 'one');
  assert.equal(monitor.view(user)[0].entity, 'apple-tv-4k');
  assert.deepEqual(monitor.view({ ...user, id: 'another' }), []);
});

test('rewatching the same segment does not accrue extra qualifying coverage', () => {
  let progress;
  for (const [index, position] of [0, 10, 20, 0, 10, 20, 0, 10, 20, 80].entries()) {
    progress = advancePlayback(progress, readPlayback(entity(position), start + index * 10000), 10);
  }
  assert.equal(progress.observed, 20);
  assert.equal(progress.qualified, false);
});

test('a qualified playback is saved locally while its catalog identity is unavailable', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-local-watch-'));
  t.after(() => rm(data, { recursive: true }));
  const yamtrackUrl = 'http://127.0.0.1:2';
  const workspace = await workspaceWithDeferredTracker(join(data, 'watch.json'), 'floppy', { yamtrackUrls: [yamtrackUrl] });
  const id = '49d23bb3-ed86-4595-ad99-501221e256c1';
  const watch = { id, platform: 'Netflix', title: 'Example', watchedAt: '2024-02-04T18:00:00.000Z' };
  assert.equal(await workspace.recordPlayback(watch, true), true);
  assert.deepEqual(workspace.status().events[0].targets, { floppy: 'awaiting-id' });
  await workspace.route('/api/floppy', { disconnect: true });
  await workspace.route('/api/yamtrack', { url: yamtrackUrl, token: 'fixture-yamtrack-token' });
  assert.equal(await workspace.recordPlayback({ ...watch, tmdb: '42' }), true);
  assert.equal(await workspace.recordPlayback({ ...watch, tmdb: '42' }), false);
  assert.equal(workspace.status().events.length, 1);
  assert.deepEqual(workspace.status().events[0].targets, { floppy: 'pending' });
});

test('native Prime Video telemetry appears under its own source without guessing a movie', () => {
  const reading = readPlayback(entity(50, { app_id: 'com.amazon.aiv.AIVApp', app_name: 'Prime Video',
    media_content_type: 'video', media_tmdb_id: undefined }), start);
  assert.equal(reading.platform, 'Prime Video');
  assert.equal(reading.status, 'unclassified');
  assert.equal(reading.media.unclassified, true);
});

test('a saved playback resolves for its original account after restart with the player offline', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-offline-'));
  t.after(() => rm(data, { recursive: true }));
  const owner = { id: 'original-owner', username: 'owner', provider: 'local' };
  const workspace = await workspaceWithDeferredTracker(join(data, 'watch.json'), 'yamtrack');
  let clock = start;
  let configured = false;
  const options = { file: join(data, 'playback.json'), clock: () => clock,
    findOwner: (id) => id === owner.id ? owner : undefined,
    resolve: (_, account) => { assert.equal(account.id, owner.id); return configured ? { tmdb: '42' } : undefined; },
    record: (account, watch, unresolved) => {
      assert.equal(account.id, owner.id);
      return workspace.recordPlayback(watch, unresolved);
    } };
  let monitor = await openPlaybackMonitor(options);
  for (let seconds = 0; seconds <= 100; seconds += 10) {
    clock = start + seconds * 1000;
    monitor.push(owner, { device: 'apple-tv', playback: entity(seconds, { media_tmdb_id: undefined },
      seconds === 100 ? 'stopped' : 'playing') });
    await monitor.tick();
  }
  assert.equal(workspace.status().events[0].targets.yamtrack, 'awaiting-id');
  monitor = await openPlaybackMonitor(options);
  configured = true;
  clock += 10 * 60 * 1000;
  await monitor.tick();
  await monitor.tick();
  assert.deepEqual(workspace.status().events.map(({ ids, targets }) => [ids.tmdb, targets.yamtrack]), [['42', 'pending']]);
});

test('a personal TMDB token is validated before replacement and stays within its account', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-catalog-'));
  t.after(() => rm(data, { recursive: true }));
  const token = 'valid-fake-catalog-token';
  const requests = [];
  const catalog = await openCatalog({ fetcher: async (url, init) => {
    requests.push([url.pathname, init.headers.Authorization]);
    assert.equal(url.origin, 'https://api.themoviedb.org');
    if (init.headers.Authorization !== `Bearer ${token}`) return new Response(null, { status: 401 });
    if (url.pathname === '/3/configuration') return Response.json({});
    if (url.pathname === '/3/search/movie') return Response.json({ total_pages: 1, results: [{ id: 42, title: 'Example' }] });
    return Response.json({ runtime: 2 });
  } });
  const options = { floppyUrls: [], catalog };
  const ownerFile = join(data, 'owner.json');
  const owner = await openWorkspace(ownerFile, options);
  const other = await openWorkspace(join(data, 'other.json'), options);
  const result = await owner.route('/api/catalog', { token });
  assert.equal(result.catalogPersonal, true);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  await assert.rejects(owner.route('/api/catalog', { token: 'not-a-valid-catalog-token' }), { status: 400 });
  assert.equal(other.status().catalogPersonal, false);
  const restarted = await openWorkspace(ownerFile, options);
  assert.deepEqual(await restarted.resolveMedia({ title: 'Example', duration: 120 }), { tmdb: '42' });
  assert.equal(requests.length, 4);
  assert.equal((await restarted.route('/api/catalog', { disconnect: true })).catalogPersonal, false);
});

test('cold stale and replayed samples are harmless with CANAL+ enabled', async (t) => {
  const player = await episodeMonitor(t, undefined, undefined, undefined, { pending: () => undefined });
  await assert.rejects(player.ingest(100, { state: 'idle' }, 110), { status: 409 });
  await player.ingest(121, { state: 'idle' }, 0);
  assert.deepEqual(player.view(), []);
  await player.ingest(122, episode(1, 25));
  await player.restart();
  await player.ingest(123, { state: 'idle' }, 122);
  await player.ingest(124, { state: 'idle' }, 121);
  assert.deepEqual(player.view(), []);
  await player.ingest(125, episode(1, 28));
  assert.equal(player.view()[0].preview.progress.position, 28);
});

test('a saturated catalog queue and an old uncommitted finish survive a new completion', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-saturation-'));
  t.after(() => rm(data, { recursive: true }));
  const file = join(data, 'playback.json');
  const owner = { id: 'one' };
  const pending = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), at: start, next: start + 999999,
    owner: owner.id, recorded: true, entity: 'push:one:other', media: {} }));
  pending.push({ id: 'old', at: start - 8 * 86400000, owner: owner.id, media: { tmdb: '20' } });
  await writeFile(file, JSON.stringify({ players: {}, pending }));
  let now = start;
  const records = [];
  const open = () => openPlaybackMonitor({ file, clock: () => now, findOwner: () => owner,
    record: (_, item) => records.push(item.id) });
  const monitor = await open();
  for (const pos of [80, 90, 100, null]) {
    now += 10000;
    await monitor.ingest(owner, { device: 'd', observedAt: now, playback: pos === null ? { state: 'idle' } : entity(pos) });
  }
  assert.equal(monitor.view(owner)[0].lastOutcome.outcome, 'confirmed');
  const restarted = await open();
  await restarted.tick();
  await restarted.tick();
  assert.equal(records.length, 2);
  assert.ok(records.includes('old'));
  assert.equal(JSON.parse(await readFile(file)).pending.length, 1000);
});

test('a blocked account write never holds the shared journal lock', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-concurrency-'));
  t.after(() => rm(data, { recursive: true }));
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let now = start;
  const monitor = await openPlaybackMonitor({ file: join(data, 'journal.json'), clock: () => now,
    record: async () => { started.resolve(); await gate.promise; } });
  for (const pos of [80, 90, 100, null]) {
    now += 10000;
    await monitor.ingest({ id: 'one' }, { device: 'd', observedAt: now, playback: pos === null ? { state: 'idle' } : entity(pos) });
  }
  const saving = monitor.tick();
  try {
    await started.promise;
    const other = monitor.ingest({ id: 'two' }, { device: 'd', observedAt: now, playback: entity(30) });
    assert.equal(await Promise.race([other, delay(500, false)]), true);
  } finally { gate.resolve(); await saving; }
});

test('only an ended show with matching IDs and a coherent list can establish completion', async () => {
  const claim = (value) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
  for (const [status, numbers, expected] of [['Running', [1], 'running'], ['Ended', [1, 3], 'unknown'], ['Ended', [1, 2], 'ended']]) {
    const catalog = await openCatalog({ fetcher: async (url) => {
      if (url.hostname === 'www.wikidata.org') {
        if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q42' }] });
        return Response.json({ entities: { Q42: { labels: { en: { value: 'Demo' } },
          claims: { P4983: [claim('44')], P8600: [claim('6')] } } } });
      }
      if (url.pathname === '/shows/6') return Response.json({ id: 6, status });
      assert.equal(url.pathname, '/shows/6/episodes');
      assert.equal(url.searchParams.has('specials'), false);
      return Response.json(numbers.map((number) => ({ season: 1, number })));
    } });
    assert.equal((await catalog.seriesRun({ title: 'Demo', tmdb: '45' })).status, 'unknown');
    const run = await catalog.seriesRun({ title: 'Demo', tmdb: '44' });
    assert.equal(run.status, expected);
    if (expected === 'ended') assert.deepEqual(run.episodes, ['1:1', '1:2']);
  }
});

test('pairing announcements expire quietly while a real interruption still breaks continuity', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-pairing-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const user = { id: 'owner' };
  const warnings = [];
  let now = start;
  const monitor = await openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now,
    logger: { enabled: () => false, log(level, event, fields) {
      if (level === 'warn') warnings.push([event, fields.device]);
    } } });
  const send = (device, playback) => monitor.ingest(user, { device, playback });
  await send('candidate', { state: 'pairing-required' });
  await send('reader', episode(1, 80));
  now += 26000;
  assert.deepEqual(monitor.view(user).map(({ entity }) => entity), ['reader']);
  await monitor.tick();
  await send('candidate', { state: 'pairing-required' });
  await send('reader', episode(1, 90));
  assert.deepEqual(warnings, [['playback.status_changed', 'reader'], ['collector.continuity_lost', 'reader']]);
  assert.equal(monitor.view(user).find((p) => p.entity === 'candidate').status, 'pairing-required');
  now += 26000;
  await send('candidate', episode(1, 2));
  assert.deepEqual(warnings.slice(2), [['playback.status_changed', 'reader']]);
  assert.equal(monitor.view(user).find((p) => p.entity === 'candidate').status, 'observing');
});

test('stale pairing announcements cannot exhaust the reader limit before the next tick', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-limit-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const user = { id: 'owner' };
  let now = start;
  const monitor = await openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now });
  for (let n = 0; n < 32; n++) {
    await monitor.ingest(user, { device: 'candidate-' + n, playback: { state: 'pairing-required' } });
  }
  now += 26000;
  assert.equal(await monitor.ingest(user, { device: 'reader', playback: episode(3, 10) }), true);
  assert.deepEqual(monitor.view(user).map(({ entity }) => entity), ['reader']);
});

import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openCatalog, CatalogRateLimitError } from '../catalog.js';
import { openSeries } from '../series.js';
import { openWorkspace } from '../workspace.js';

const now = Date.parse('2026-03-28T20:00:00Z');
const row = { title: 'A series', tmdb: '200', watchId: 'original', watchedEpisodes: '1:1,1:2' };
const watch = { id: row.watchId, title: row.title, ids: { tmdb: row.tmdb }, episode: { season: 1, number: 2 } };
const episode = (season, number, at) => ({ season, number, at, title: 'Episode ' + number });
const claim = (value) => [{ mainsnak: { datavalue: { value } } }];

test('preloading reuses the public episode list for details, keeps dates and rejects conflicting numbering', async () => {
  for (const duplicate of [true, false]) {
    let lists = 0;
    let time = now;
    const catalog = await openCatalog({ clock: () => time, fetcher: async (url) => {
      if (url.hostname === 'www.wikidata.org') {
        if (url.searchParams.get('action') === 'query') return Response.json({ query: { search: [{ title: 'Q42' }] } });
        return Response.json({ entities: { Q42: { claims: { P4983: claim('200'), P8600: claim('90') } } } });
      }
      if (url.pathname === '/shows/90') return Response.json({ id: 90, status: 'Running' });
      assert.equal(url.pathname, '/shows/90/episodes');
      lists++;
      return Response.json([
        { season: 1, number: 1, name: 'First', airdate: '2026-03-27' },
        { season: 1, number: 2, name: 'Special', type: 'significant_special' },
        { season: 1, number: duplicate ? 1 : 2, name: 'Second', airstamp: '2026-03-28T21:00:00+00:00' },
        { season: 1, number: 3, name: 'Later', airdate: '2026-02-31' },
        { season: 1, number: 4, name: 'Invalid timestamp', airstamp: '2026-02-31T12:00:00Z' },
        { season: 1, number: 5, name: 'Offset', airstamp: '2026-03-29T01:00:00+04:00' },
      ]);
    } });
    const [feed, details] = await Promise.all([catalog.schedule(watch), catalog.details(watch)]);
    assert.equal(lists, 1);
    if (duplicate) {
      assert.deepEqual(feed, []);
      assert.deepEqual(details.episodes, []);
    } else {
      assert.equal(feed.length, 5);
      assert.equal(feed[0].dateOnly, true);
      assert.equal(feed[1].at, now + 3600000);
      assert.equal(feed[2].at, undefined);
      assert.equal(feed[3].at, undefined);
      assert.equal(feed[4].at, now + 3600000);
      assert.deepEqual(details.episodes.map((item) => item.available), [true, false, false, false, false]);
      time += 5 * 3600000;
      assert.equal((await catalog.scheduleSnapshot(watch)).expires, now + 6 * 3600000);
      assert.equal(lists, 1);
      time += 3600000;
      await catalog.schedule(watch);
      assert.equal(lists, 2);
    }
  }
});

test('anime absolute numbering requires a unique contiguous season map with matching IDs, episode title and duration', async () => {
  const series = '月の冒険';
  const label = 'Les étoiles sur la mer';
  for (const scenario of ['direct', 'alias', 'hole', 'duplicate-id', 'date-conflict', 'series-conflict', 'episode-conflict', 'duration', 'numbered']) {
    let japanese = false;
    const catalog = await openCatalog({ clock: () => now, fetcher: async (url) => {
      if (url.hostname === 'www.wikidata.org') {
        const params = url.searchParams;
        if (params.get('action') === 'wbsearchentities') {
          if (params.get('language') === 'ja') japanese = true;
          return Response.json({ search: params.get('language') === 'ja' ? [{ id: 'Q42' }] : [] });
        }
        if (params.get('action') === 'query') return Response.json({ query: { search: [{ title: 'Q88' }] } });
        assert.ok(params.get('languages').includes('ja'));
        const titles = { ja: [{ value: series }], fr: [{ value: 'Le voyage lunaire' }] };
        return Response.json({ entities: {
          Q42: { aliases: titles, claims: { P4983: claim('200'), P8600: claim('90'), P345: claim('tt1234567'), P4835: claim('321') } },
          Q88: { labels: { fr: { value: label } }, claims: { P11294: claim(scenario === 'episode-conflict' ? '201' : '200') } },
        } });
      }
      if (url.pathname === '/lookup/shows') return new Response(null, { status: 301,
        headers: { Location: scenario === 'series-conflict' ? '/shows/91' : '/shows/90' } });
      if (url.pathname === '/shows/90') return Response.json({ premiered: '2023-02-01' });
      return Response.json([
        { id: scenario === 'duplicate-id' ? 200 : 100, season: 1, number: 1, name: 'First', runtime: 24 },
        { season: 1, number: scenario === 'hole' ? 4 : 2, name: 'Second', runtime: 24 },
        { season: 0, number: 1, name: 'Special', runtime: 24 },
        { id: 200, season: 2, number: 1, name: scenario === 'direct' ? label : 'The sky', runtime: 24 },
      ]);
    } });
    const media = { title: series, platform: 'Crunchyroll', duration: scenario === 'duration' ? 3000 : 1430,
      year: scenario === 'date-conflict' ? 2002 : undefined, episodeTitle: label, unclassified: true,
      episodeLookup: { series, episodeTitle: label, number: 3, season: scenario === 'numbered' ? 1 : undefined } };
    const result = await catalog.public(media);
    if (['direct', 'alias'].includes(scenario)) {
      assert.ok(japanese);
      assert.deepEqual(result, { title: series, tmdb: '200', tvdb: '321', absoluteNumber: 3,
        episodeTitle: label, episode: { season: 2, number: 1 } });
    } else assert.equal(result, undefined, scenario);
  }
});

test('continue watching and new releases follow the clock without re-fetching or exposing spoilers', async (t) => {
  let time = now;
  let calls = 0;
  let hidden = false;
  const gate = Promise.withResolvers();
  const feed = openSeries({ seriesPage: () => ({ rows: [row] }) }, {
    async schedule() { calls++; return gate.promise; },
  }, undefined, undefined, { clock: () => time, hidden: () => hidden });
  feed.prefetch(watch);
  assert.equal(feed.read().loading, true);
  assert.deepEqual(await feed.refresh(), []);
  gate.resolve([episode(1, 1, now - 3000), episode(1, 2, now - 2000),
    episode(2, 1, now + 1000), episode(2, 2, now + 2000), episode(2, 3)]);
  await t.waitFor(() => assert.equal(feed.read().loading, false));
  assert.equal(feed.read().upcoming.length, 2);
  assert.equal(feed.read().continueWatching.length, 0);
  assert.equal(feed.read(true).upcoming[0].episodeTitle, undefined);
  time += 1500;
  assert.equal(feed.read().continueWatching[0].episodeTitle, 'Episode 1');
  assert.equal(feed.read(true).continueWatching[0].episodeTitle, undefined);
  assert.deepEqual(await feed.refresh(), [{ key: '200:2:1', at: now + 1000 }]);
  assert.equal(calls, 1);
  hidden = true;
  assert.deepEqual(await feed.refresh(), []);
  assert.deepEqual(feed.read().continueWatching, []);
});

test('a calendar keeps future dates across a large release and reuses the plan on rewatch', async () => {
  let latest = row;
  let calls = 0;
  const feed = openSeries({ seriesPage: () => ({ rows: [latest] }) }, { async schedule() {
    calls++;
    return [...Array.from({ length: 102 }, (_, i) => episode(1, i + 1, now)), episode(1, 103, now + 1000)];
  } }, undefined, undefined, { clock: () => now });
  feed.read();
  await new Promise(setImmediate);
  assert.equal(feed.refresh().length, 100);
  latest = { ...row, watchId: 'rewatch' };
  assert.equal(feed.read().upcoming[0].episode.number, 103);
  assert.equal(feed.read().continueWatching[0].id, 'rewatch');
  assert.equal(feed.read().loading, false);
  assert.equal(calls, 1);
});

test('an expired calendar cannot announce a release during revalidation, including a shared list near expiry', async () => {
  for (const lifetime of [1000, 6 * 3600000]) {
    let time = now;
    const episodes = [episode(1, 1, now), episode(1, 2, now), episode(1, 3, now + lifetime)];
    const feed = openSeries({ seriesPage: () => ({ rows: [row] }) }, {
      schedule: async () => episodes,
      ...(lifetime === 1000 && { scheduleSnapshot: async () => ({ episodes, expires: now + lifetime }) }),
    }, undefined, undefined, { clock: () => time });
    feed.read();
    await new Promise(setImmediate);
    assert.equal(feed.read().upcoming.length, 1);
    time += lifetime;
    assert.deepEqual(feed.refresh(), []);
    assert.deepEqual(feed.read().continueWatching, []);
    assert.equal(feed.read().loading, true);
  }
});

test('preloading is limited to the watched show and private mode prevents further lookup', async (t) => {
  const rows = [row, { ...row, tmdb: '300' }, { ...row, tmdb: '400' }];
  const calls = [];
  let privateMode = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const feed = openSeries({ seriesPage: () => ({ rows }) }, { async schedule(event) {
    calls.push(event.ids.tmdb);
    return [episode(1, 1, now), episode(1, 2, now), episode(1, 3, now)];
  } }, undefined, undefined, { hidden: (event) => event.ids.tmdb === '400', isPrivate: () => privateMode, clock: () => now });
  feed.prefetch(watch);
  await new Promise(setImmediate);
  t.mock.timers.tick(1500);
  assert.deepEqual(calls, ['200']);
  feed.read();
  assert.deepEqual(calls, ['200', '300']);
  privateMode = true;
  await new Promise(setImmediate);
  t.mock.timers.tick(1500);
  assert.deepEqual(feed.read().continueWatching, []);
  assert.deepEqual(await feed.refresh(), []);
  feed.prefetch(watch);
  assert.deepEqual(calls, ['200', '300']);
});

test('a queued series removed from history is not sent to the catalog', async (t) => {
  const rows = [row, { ...row, tmdb: '300' }];
  const calls = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const feed = openSeries({ seriesPage: () => ({ rows }) }, { async schedule(event) {
    calls.push(event.ids.tmdb);
    return [];
  } });
  feed.read();
  await new Promise(setImmediate);
  rows.pop();
  t.mock.timers.tick(1500);
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['200']);
});

test('a postponed release closes its old alert as soon as the catalog confirms the new date', async () => {
  const alert = { type: 'release', key: 'release:200:1:3', at: now - 1000 };
  const feed = openSeries({ seriesPage: () => ({ rows: [row] }) }, {
    schedule: async () => [episode(1, 1, now), episode(1, 2, now), episode(1, 3, now + 1000)],
  }, undefined, undefined, { clock: () => now });
  assert.deepEqual(feed.refresh([alert]), [{ key: '200:1:3', at: alert.at }]);
  await new Promise(setImmediate);
  assert.deepEqual(feed.refresh([alert]), []);
  assert.equal(feed.read().upcoming[0].at, now + 1000);
});

test('a provider cooldown suspends the entire series queue and stale results cannot restore removed watches', async (t) => {
  let time = now;
  let rows = [row, { ...row, tmdb: '300' }];
  const calls = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const feed = openSeries({ seriesPage: () => ({ rows }) }, { async schedule(event) {
    calls.push(event.ids.tmdb);
    if (calls.length === 1) throw new CatalogRateLimitError(now + 60000);
    return [episode(1, 1, now), episode(1, 2, now), episode(1, 3, now + 10000)];
  } }, undefined, undefined, { clock: () => time });
  feed.read();
  await new Promise(setImmediate);
  t.mock.timers.tick(1500);
  assert.equal(feed.read().incomplete, true);
  assert.deepEqual(calls, ['200']);
  time += 60000;
  feed.read();
  await new Promise(setImmediate);
  t.mock.timers.tick(1500);
  // The queued show is served before retrying the rate-limited one.
  assert.deepEqual(calls, ['200', '300', '200']);
  rows = [];
  await Promise.resolve();
  assert.deepEqual(feed.read().continueWatching, []);
  assert.deepEqual(await feed.refresh(), []);
});

test('release notifications require opt-in and are deduplicated across account restarts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scroblrr-new-episodes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let time = now;
  t.mock.method(Date, 'now', () => time);
  const episodes = [episode(1, 1, now - 2000), episode(1, 2, now - 1000), episode(1, 3, now + 1000)];
  const config = { accountId: 'owner', credentialKey: randomBytes(32), floppyUrls: [],
    catalog: { resolver: () => undefined, schedule: async () => episodes, details: async () => ({ episodes }) } };
  const open = () => openWorkspace(join(dir, 'state.json'), config);
  let service = await open();
  const watchId = randomUUID();
  await service.recordPlayback({ id: watchId, title: row.title, tmdb: row.tmdb, episode: { season: 1, number: 1 },
    platform: 'Crunchyroll', watchedAt: new Date(now - 2000).toISOString() });
  await t.waitFor(() => assert.equal(service.series().upcoming.length, 1));
  await service.refreshAlerts([]);
  assert.equal(service.status().alerts.length, 0);
  await service.route('/api/notifications', { releaseAlerts: true });
  await service.route('/api/notifications', { hideSpoilers: true });
  assert.equal(service.series().upcoming[0].episodeTitle, undefined);
  assert.equal((await service.details(watchId)).seasons[0].episodes[1].title || '', '');
  time += 2000;
  await service.refreshAlerts([]);
  assert.deepEqual(service.status().alerts.map((entry) => entry.key), ['release:200:1:3']);
  service = await open();
  await service.refreshAlerts([]);
  assert.equal(service.status().hideSpoilers, true);
  await t.waitFor(() => assert.equal(service.series().loading, false));
  await service.refreshAlerts([]);
  assert.deepEqual(service.status().alerts.map((entry) => entry.key), ['release:200:1:3']);
  await service.recordPlayback({ id: randomUUID(), title: row.title, tmdb: row.tmdb,
    episode: { season: 1, number: 3 }, platform: 'Crunchyroll', watchedAt: new Date(time).toISOString() });
  await service.refreshAlerts([]);
  assert.equal(service.status().alerts[0].closedAt, time);
});

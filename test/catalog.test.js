import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { openPlaybackMonitor } from '../playback.js';
import { openWorkspace } from '../workspace.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCrunchyrollPreviewCatalog, openCatalog } from '../catalog.js';
import { channelSearch, primePage } from './helpers/prime.js';

const claim = (value) => [{ mainsnak: { datavalue: { value } } }];
const series = { title: 'The series', episode: { season: 1, number: 2 }, ids: { tmdb: '200' } };
const movie = { title: 'The movie', ids: { tmdb: '100' } };
const known = { labels: { en: { value: movie.title } },
  claims: { P4947: claim('100'), P345: claim('tt1234567') } };

function wiki(url, entity) {
  switch (url.searchParams.get('action')) {
    case 'wbsearchentities': return Response.json({ search: [{ id: 'Q42' }] });
    case 'query': return Response.json({ query: { search: [{ title: 'Q42' }] } });
    case 'wbgetentities': return Response.json({ entities: { Q42: entity } });
    default: throw new Error('Unexpected public catalog request');
  }
}

const seasonUrl = (letter) => '/-/fr/detail/' + letter.repeat(26);
function seasonPage(title, season, episodeTitle, seasons = []) {
  const headerDetail = { show: { parentTitle: title, seasonNumber: season } };
  const detail = { item: { title: episodeTitle, episodeNumber: 7, duration: 1430 } };
  return primePage({ atf: { state: { detail: { headerDetail }, seasons: { show: seasons } } },
    btf: { state: { detail: { detail } } } });
}

test('a new title refreshes the online channel and its recent releases before the previous list expires', async () => {
  let now = Date.now();
  let edition = 1;
  const searches = [];
  const query = { episodeTitle: 'A new and distinctive title', duration: 1430 };
  const preview = createCrunchyrollPreviewCatalog({ clock: () => now, fetcher: async (url) => {
    const channel = 'abcdeabc-1234-5678-9876-' + String(edition).repeat(12);
    if (url.pathname === '/-/fr/search') {
      searches.push(edition);
      return channelSearch(url, channel);
    }
    if (url.pathname.includes('/channel/')) {
      assert.equal(url.pathname, '/-/fr/channel/' + channel);
      assert.equal(url.search, '');
      return primePage({ containers: [{ title: edition === 1 ? 'Top 10 en France' : 'Ajoutés récemment',
        entities: [{ entityType: 'TV Show', link: { url: seasonUrl(edition === 1 ? 'A' : 'B') } }] }] });
    }
    return seasonPage('Series ' + edition, 1, edition === 1 ? 'A previous episode title' : query.episodeTitle);
  } });
  await preview.ensureReady();
  assert.equal(preview.lookup(query), undefined);
  edition = 2;
  now += 10 * 60000;
  await Promise.all([preview.ensureReady(query), preview.ensureReady(query)]);
  assert.deepEqual(preview.lookup(query), { title: 'Series 2', episode: { season: 1, number: 7 } });
  await preview.prefetch(query);
  await preview.prefetch({ ...query, episodeTitle: 'An unknown new episode' });
  assert.deepEqual(searches, [1, 2]);
});

test('a live signal rechecks a recently saved list and rejects a conflicting or foreign channel link', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scroblrr-online-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'preview.json');
  const query = { episodeTitle: 'A new and distinctive title', duration: 1430 };
  await writeFile(file, JSON.stringify({ version: 3, at: Date.now() - 30000, episodes: [
    { title: 'Cached', name: query.episodeTitle.toLowerCase(), episode: series.episode, duration: query.duration }] }));
  const preview = createCrunchyrollPreviewCatalog({ file, fetcher: async (url) => {
    if (url.pathname === '/-/fr/search') return channelSearch(url);
    if (url.pathname.includes('/channel/')) return primePage({ containers: [{ title: 'À la une',
      entities: [{ entityType: 'TV Show', link: { url: seasonUrl('A') } }] }] });
    return seasonPage('Live series', 3, query.episodeTitle);
  } });
  await preview.ensureReady(query);
  assert.deepEqual(preview.lookup(query), { title: 'Live series', episode: { season: 3, number: 7 } });

  for (const urls of [['https://other.invalid/-/fr/channel/11111111-2222-3333-4444-555555555555'],
    ['/-/fr/channel/11111111-2222-3333-4444-555555555555', '/-/fr/channel/11111111-2222-3333-4444-666666666666']]) {
    const calls = [];
    const invalid = createCrunchyrollPreviewCatalog({ fetcher: async (url) => {
      calls.push(url.pathname);
      return primePage({ containers: [{ entities: urls.map((url) => ({ title: 'Crunchyroll', link: { url } })) }] });
    } });
    await assert.rejects(invalid.ensureReady(query), /unavailable/);
    assert.deepEqual(calls, ['/-/fr/search']);
  }
});

test('a reader series outside the selection is searched online and verified on the requested season', async () => {
  const query = { series: 'Fixture & Friends', episodeTitle: 'An episode absent from all shelves', season: 2, duration: 1430 };
  for (const scenario of ['match', 'conflict', 'foreign', 'ambiguous']) {
    const paths = [];
    const preview = createCrunchyrollPreviewCatalog({ fetcher: async (url) => {
      assert.equal(url.origin, 'https://www.primevideo.com');
      paths.push(url.pathname);
      if (url.pathname === '/-/fr/search') {
        assert.equal(url.searchParams.get('phrase'), query.series);
        const hit = { entityType: 'TV Show', displayTitle: query.series, link: { url: seasonUrl('A') } };
        return primePage({ containers: [{ entities: [hit, ...(scenario === 'ambiguous' ?
          [{ ...hit, link: { url: seasonUrl('C') } }] : [])] }] });
      }
      if (url.pathname === seasonUrl('A')) return seasonPage(query.series, 1, 'Some other episode', [
        { sequenceNumber: 1, seasonLink: seasonUrl('A') },
        { sequenceNumber: 2, seasonLink: (scenario === 'foreign' ? 'https://other.invalid' : '') + seasonUrl('B') },
      ]);
      assert.equal(url.pathname, seasonUrl('B'));
      return seasonPage(scenario === 'conflict' ? 'Different series' : query.series, 2, query.episodeTitle);
    } });
    await Promise.all([preview.prefetch(query), preview.prefetch(query)]);
    const expected = scenario === 'match' ? { title: query.series, episode: { season: 2, number: 7 } } : undefined;
    assert.deepEqual(preview.lookup(query), expected, scenario);
    if (expected) assert.ok(await preview.verifies({ platform: 'Crunchyroll', ...expected,
      episodeTitle: query.episodeTitle, duration: query.duration }));
    assert.equal(paths.length, { match: 3, conflict: 3, foreign: 2, ambiguous: 1 }[scenario]);
  }
});

test('playback refreshes an older TVmaze schedule when a new episode is missing on another platform', async () => {
  let now = Date.now();
  let requests = 0;
  const catalog = await openCatalog({ clock: () => now, fetcher: async (url) => {
    if (url.hostname === 'www.wikidata.org') return wiki(url, { labels: { en: { value: series.title } },
      claims: { P4983: claim('200'), P8600: claim('70') } });
    assert.equal(url.pathname, '/shows/70/episodes');
    const episodes = [{ name: 'First episode', season: 1, number: 1, runtime: 25 }];
    if (++requests > 1) episodes.push({ name: 'Fresh episode', season: 1, number: 2, runtime: 25 });
    return Response.json(episodes);
  } });
  const first = { title: series.title, episodeTitle: 'First episode', episodeHint: { season: 1 },
    duration: 1500, platform: 'Disney+' };
  assert.equal((await catalog.public(first)).episode.number, 1);
  const next = { ...first, episodeTitle: 'Fresh episode', platform: 'Netflix' };
  assert.equal(await catalog.public(next), undefined);
  assert.equal(requests, 1);
  now += 10 * 60000;
  const results = await Promise.all([catalog.public(next), catalog.public({ ...next, platform: 'Apple TV' })]);
  assert.deepEqual(results.map((result) => result?.episode), [series.episode, series.episode]);
  assert.equal(requests, 2);
  const anime = { ...next, platform: 'Crunchyroll', nativeEpisode: true, providerContentId: 'EPISODE-GE00000001JAJP',
    episodeLookup: { series: series.title, episodeTitle: next.episodeTitle, season: 1, duration: next.duration } };
  assert.deepEqual((await catalog.public(anime)).episode, series.episode);
});

test('the expanded anime catalog merges weekly and ranked seasons without duplicate fetches or guessing', async () => {
  const title = 'Un titre inédit pour cet épisode';
  const query = { episodeTitle: title, duration: 1410 };
  const entry = (character) => ({ entityType: 'TV Show', link: { url: '/-/fr/detail/' + character.repeat(26) } });
  for (const duplicate of [false, true]) {
    const calls = [];
    const preview = createCrunchyrollPreviewCatalog({ fetcher: async (url) => {
      if (url.pathname === '/-/fr/search') return channelSearch(url);
      calls.push(url.href);
      const featured = url.pathname.endsWith('B');
      const body = url.pathname.includes('/channel/') ? { containers: [
        { title: 'Nouveaux épisodes chaque semaine', entities: [entry('A')] },
        { title: 'Top 10', entities: [entry('A'), entry('B')] },
      ] } : {
        atf: { state: { detail: { headerDetail: { show: { parentTitle: featured ? series.title : 'Another series', seasonNumber: 1 } } } } },
        btf: { state: { detail: { detail: { item: { episodeNumber: 2, duration: 1416,
          title: featured || duplicate ? title : 'Another episode' } } } } },
      };
      return new Response(`<script id="dv-web-page-hydration-data">${JSON.stringify({ init: { preparations: { body } } })}</script>`);
    } });
    await preview.ensureReady();
    assert.equal(calls.length, 3);
    assert.deepEqual(preview.lookup(query), duplicate ? undefined : { title: series.title, episode: series.episode });
    assert.equal(preview.lookup({ ...query, duration: 1200 }), undefined);
  }
});

test('a partially loaded anime selection stops after the first oversized batch', async () => {
  let calls = 0;
  const preview = createCrunchyrollPreviewCatalog({ fetcher: async (url) => {
    if (url.pathname === '/-/fr/search') return channelSearch(url);
    calls++;
    const body = url.pathname.includes('/channel/') ? { containers: [{ title: 'Top 10',
      entities: [...'ABCDEF'].map((char) => ({ entityType: 'TV Show', link: { url: '/-/fr/detail/' + char.repeat(26) } })),
    }] } : {
      atf: { state: { detail: { headerDetail: { show: { parentTitle: 'Fixture', seasonNumber: 1 } } } } },
      btf: { state: { detail: { detail: Array.from({ length: 700 }, (_, i) =>
        ({ episodeNumber: i + 1, duration: 1416, title: 'Unique episode ' + i })) } } },
    };
    return new Response(`<script id="dv-web-page-hydration-data">${JSON.stringify({ init: { preparations: { body } } })}</script>`);
  } });
  await assert.rejects(preview.ensureReady(), /selection unavailable/);
  assert.equal(calls, 5);
  assert.equal(preview.lookup({ episodeTitle: 'Unique episode 1', duration: 1416 }), undefined);
});

test('title-only anime cannot become a movie and requires a unique verified series before tracker mapping', async () => {
  const query = { episodeTitle: 'A different episode title', duration: 1400 };
  const media = { title: query.episodeTitle, platform: 'Crunchyroll', duration: 1400, episodeLookup: query, unclassified: true };
  for (const scenario of ['unknown', 'verified', 'ambiguous', 'conflicting-id', 'missing-number', 'wrong-year']) {
    let calls = 0;
    const crunchyrollPreview = {
      lookup: () => scenario === 'unknown' ? undefined : { title: series.title, episode: series.episode },
      verifies: async () => true,
    };
    const catalog = await openCatalog({ crunchyrollPreview, fetcher: async (url) => {
      calls++;
      if (url.hostname === 'www.wikidata.org') return Response.json({ search: [] });
      if (url.hostname === 'v3-cinemeta.strem.io') {
        return Response.json({ meta: { type: 'series', name: series.title, imdb_id: 'tt1234567', moviedb_id: 200,
          tvdb_id: scenario === 'conflicting-id' ? 45 : 44, runtime: '23 min',
          videos: [{ season: 1, episode: scenario === 'missing-number' ? 3 : 2 }] } });
      }
      if (url.pathname === '/search/shows') {
        const match = { show: { id: 8, type: 'Animation', name: series.title, premiered: '2021-01-01',
          externals: { imdb: 'tt1234567', thetvdb: 44 } } };
        return Response.json(scenario === 'ambiguous' ? [match, match] : [match]);
      }
      return Response.json({ id: 999, season: 1, number: 2 });
    } });
    const result = await catalog.public({ ...media, year: scenario === 'wrong-year' ? 2003 : 2021 });
    if (scenario === 'unknown') assert.equal(calls, 0);
    assert.deepEqual(result, scenario === 'verified' ? { title: series.title, episode: series.episode,
      episodeTitle: query.episodeTitle, tmdb: '200', tvdb: '44' } : undefined);
    if (scenario === 'verified') {
      // A previously unique title can disappear or become ambiguous on the next refresh.
      crunchyrollPreview.lookup = () => undefined;
      assert.equal(await catalog.public({ ...media, year: 2021 }), undefined);
    }
  }
});

test('a broadcast slot needs an independently confirmed series and episode when IMDb lookup is missing', async () => {
  for (const scenario of ['exact', 'translated', 'no-preview', 'unknown-title', 'imdb-conflict', 'tvdb-conflict',
    'wrong-show', 'missing-number', 'duplicate', 'runtime', 'missing-source', 'unrelated', 'ambiguous']) {
    const anime = ['translated', 'no-preview'].includes(scenario);
    const media = { title: series.title, episode: series.episode, episodeTitle: 'A distinctive episode title',
      platform: anime ? 'Crunchyroll' : 'CANAL+', duration: 1430,
      providerContentId: scenario === 'missing-source' ? undefined : anime ? 'EPISODE-GE00000001JAJP' : '12114_12' };
    const item = { id: 700, name: anime || scenario === 'unknown-title' ? 'Other title' : media.episodeTitle,
      type: 'regular', ...series.episode, runtime: 30 };
    const catalog = await openCatalog({
      crunchyrollPreview: { verifies: async () => scenario !== 'no-preview' },
      fetcher: async (url) => {
        if (url.hostname === 'www.wikidata.org') {
          const entry = { labels: { en: { value: series.title } }, claims: {
            P4983: claim('200'), P345: claim('tt1234567'), P8600: claim('70'), P4835: claim('44'),
          } };
          if (scenario !== 'ambiguous') return wiki(url, entry);
          if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q42' }, { id: 'Q43' }] });
          return Response.json({ entities: { Q42: entry, Q43: { ...entry, claims: { ...entry.claims, P4983: claim('201') } } } });
        }
        if (url.hostname === 'v3-cinemeta.strem.io') {
          const entry = { season: series.episode.season, episode: series.episode.number };
          const videos = scenario === 'missing-number' ? [] : scenario === 'duplicate' ? [entry, entry] : [entry];
          return Response.json({ meta: { type: 'series', imdb_id: 'tt1234567',
            moviedb_id: scenario === 'wrong-show' ? 201 : 200, tvdb_id: scenario === 'tvdb-conflict' ? 45 : 44,
            runtime: scenario === 'runtime' ? '40 min' : '24 min', videos } });
        }
        if (url.pathname === '/lookup/shows') {
          const imdb = url.searchParams.has('imdb');
          if (imdb && scenario !== 'imdb-conflict') return new Response(null, { status: 404 });
          if (!imdb) assert.equal(url.searchParams.get('thetvdb'), '44');
          return new Response(null, { status: 301, headers: { Location: imdb || scenario === 'unrelated' ? '/shows/71' : '/shows/70' } });
        }
        if (url.pathname === '/shows/70/episodebynumber') return Response.json(item);
        return new Response(null, { status: 404 });
      },
    });
    const expected = scenario === 'exact' ? series.ids : scenario === 'translated' ? { ...series.ids, tvdb: '44' } : undefined;
    assert.deepEqual(await catalog.public(media), expected, scenario);
  }
});

test('an expired preview can corroborate an already numbered native episode without guessing a new title', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scroblrr-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'preview.json');
  let now = Date.now();
  const episodeTitle = 'A distinctive episode title';
  const media = { platform: 'Crunchyroll', title: series.title, episodeTitle, duration: 1420, episode: series.episode,
    nativeEpisode: true, providerContentId: 'EPISODE-GE00000001JAJP', episodeLookup: { episodeTitle, duration: 1420 } };
  await writeFile(file, JSON.stringify({ version: 3, at: now - 2 * 86400000, episodes: [
    { title: series.title, name: episodeTitle.toLowerCase(), episode: series.episode, duration: 1425 }] }));
  const preview = createCrunchyrollPreviewCatalog({ file, clock: () => now, fetcher: async () => new Response(null, { status: 404 }) });
  await preview.cached;
  assert.equal(preview.lookup(media.episodeLookup), undefined);
  assert.equal(await preview.verifies(media), true);
  for (const change of [{ nativeEpisode: false }, { title: 'Other show' }, { duration: 1320 },
    { providerContentId: undefined }, { episode: { season: 2, number: 2 } }]) {
    assert.equal(await preview.verifies({ ...media, ...change }), false);
  }
  now += 5 * 86400000;
  assert.equal(await preview.verifies(media), false);
});

test('a new series during a selection outage needs a native signal and independent catalog confirmation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scroblrr-outage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'preview.json');
  const episodeTitle = 'A distinctive translated title';
  const media = { platform: 'Crunchyroll', title: episodeTitle, duration: 1430, nativeEpisode: true,
    providerContentId: 'EPISODE-GE00000001JAJP', episodeLookup: { episodeTitle, duration: 1430 }, unclassified: true };
  const item = { name: episodeTitle.toLowerCase(), title: series.title, episode: series.episode, duration: 1435 };
  for (const scenario of ['confirmed', 'duplicate', 'expired', 'no-native', 'conflict', 'missing', 'wrong-runtime', 'wrong-id']) {
    const episodes = scenario === 'duplicate' ? [item, { ...item, title: 'Another series' }] : [item];
    await writeFile(file, JSON.stringify({ version: 3, at: Date.now() - (scenario === 'expired' ? 8 : 2) * 86400000, episodes }));
    let lookups = 0;
    const fetcher = async (url) => {
      if (url.hostname === 'www.primevideo.com') return new Response('<html></html>');
      lookups++;
      if (url.hostname === 'www.wikidata.org') return Response.json({ search: [], query: { search: [] } });
      if (url.pathname === '/search/shows') return Response.json([{ show: { id: 8, type: 'Animation',
        name: series.title, externals: { imdb: 'tt1234567', thetvdb: 44 } } }]);
      if (url.hostname === 'v3-cinemeta.strem.io') return Response.json({ meta: { type: 'series', name: series.title,
        imdb_id: 'tt1234567', moviedb_id: 200, tvdb_id: scenario === 'wrong-id' ? 45 : 44,
        runtime: scenario === 'wrong-runtime' ? '51 min' : '24 min', videos: [{ season: 1, episode: 2 }] } });
      assert.equal(url.pathname, '/shows/8/episodebynumber');
      return Response.json({ id: 999, season: 1, number: scenario === 'missing' ? 3 : 2 });
    };
    const preview = createCrunchyrollPreviewCatalog({ file, fetcher });
    const catalog = await openCatalog({ crunchyrollPreview: preview, fetcher });
    const input = scenario === 'no-native' ? { ...media, providerContentId: undefined } :
      scenario === 'conflict' ? { ...media, episodeLookup: { ...media.episodeLookup, season: 2 } } : media;
    assert.deepEqual(await catalog.public(input), scenario === 'confirmed' ?
      { title: series.title, episode: series.episode, episodeTitle, tmdb: '200', tvdb: '44' } : undefined, scenario);
    assert.equal(preview.lookup(input.episodeLookup), undefined);
    if (['duplicate', 'expired', 'no-native', 'conflict'].includes(scenario)) assert.equal(lookups, 0);
  }
});

test('a paused native episode can be identified without recording it and syncs once after completion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-paused-anime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const account = { id: 'alice' };
  const file = join(root, 'playback.json');
  const state = join(root, 'state.json');
  const title = 'A distinctive translated title';
  const source = { platform: 'Crunchyroll', title: 'The series', episode: { season: 2, number: 4 } };
  const ids = { tmdb: '200', tvdb: '44' };
  const now = Date.now();
  const selection = join(root, 'preview.json');
  await writeFile(selection, JSON.stringify({ version: 3, at: now - 86400000, episodes: [
    { title: source.title, name: title.toLowerCase(), episode: source.episode, duration: 600 }] }));
  const fetcher = async (url) => {
    if (url.hostname === 'www.primevideo.com') return new Response('<html></html>');
    if (url.hostname === 'www.wikidata.org') return wiki(url, { labels: { en: { value: source.title } },
      claims: { P4983: claim(ids.tmdb), P345: claim('tt1234567'), P8600: claim('70'), P4835: claim(ids.tvdb) } });
    if (url.pathname === '/lookup/shows') return new Response(null, { status: 301, headers: { Location: '/shows/70' } });
    if (url.pathname === '/shows/70/episodebynumber') return Response.json({ id: 700, ...source.episode, runtime: 10 });
    return new Response(null, { status: 404 });
  };
  const preview = createCrunchyrollPreviewCatalog({ file: selection, fetcher });
  const catalog = await openCatalog({ crunchyrollPreview: preview, fetcher });
  await writeFile(state, JSON.stringify({ auth: { clientId: 'fixture', access: 'fixture', refresh: 'fixture', expiresAt: now + 600000 } }));
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const path = new URL(input).pathname;
    if (path === '/search/id') return Response.json([{ type: 'anime', ids: { simkl: 21 } }]);
    if (path === '/anime/21') return Response.json({ type: 'anime', ids: { ...ids, simkl: 21 }, mapped_tvdb_seasons: [1],
      relations: [{ is_direct: true, ids: { ...ids, simkl: 22 } }] });
    if (path === '/anime/22') return Response.json({ type: 'anime', ids: { ...ids, simkl: 22 }, mapped_tvdb_seasons: [2] });
    if (path === '/anime/episodes/22') return Response.json([{ aired: true, episode: 3, tvdb: { season: 2, episode: 4 } }]);
    assert.equal(path, '/sync/history');
    writes.push(JSON.parse(options.body));
    return Response.json({ added: { episodes: 1, shows: 0, movies: 0 }, not_found: {} });
  });
  const service = await openWorkspace(state, { credentialKey: randomBytes(32), catalog, accountId: account.id, floppyUrls: [] });
  let at = now - 700000;
  const open = () => openPlaybackMonitor({ file, clock: () => at, crunchyrollPreview: preview, findOwner: () => account,
    resolve: (video) => service.resolveMedia(video), record: (_, watch, allow) => service.recordPlayback(watch, allow) });
  const monitor = await open();
  async function send(position, state) {
    at += 10000;
    await monitor.ingest(account, { device: 'tv', observedAt: at, playback: { state, attributes: {
      app_name: 'Crunchyroll', media_content_type: 'video', media_content_id: 'EPISODE-GE00000001JAJP',
      media_title: title, media_duration: 600, media_position: position } } });
  }
  await send(30, 'paused');
  await t.waitFor(() => assert.deepEqual(monitor.view(account)[0]?.preview?.episode, source.episode));
  assert.equal(monitor.view(account)[0].preview.title, source.title);
  assert.equal(service.status().events.length, 0);
  for (let position = 30; position <= 590; position += 10) await send(position, 'playing');
  assert.equal(writes.length, 0);
  await send(590, 'ended');
  await monitor.tick();
  await t.waitFor(() => assert.equal(service.status().events[0]?.targets.simkl, 'sent'));
  await (await open()).tick();
  assert.equal(service.status().events.length, 1);
  assert.deepEqual(service.status().events[0].episode, source.episode);
  assert.deepEqual(writes, [{ anime: [{ ids: { simkl: 22 }, watched_at: new Date(at).toISOString(),
    seasons: [{ number: 1, episodes: [{ number: 3 }] }] }] }]);
});

test('foreign anime IDs cannot override incomplete, ambiguous or unavailable Wikidata results', async () => {
  const media = { title: series.title, episode: series.episode, platform: 'Crunchyroll', duration: 1400 };
  for (const scenario of ['too-many', 'missing-reference', 'multiple-ids', 'api-error', 'partial']) {
    let fallbacks = 0;
    const entities = Object.fromEntries(Array.from({ length: scenario === 'too-many' ? 6 : 1 }, (_, index) => [
      'Q' + (index + 1), { labels: { en: { value: series.title } }, claims: {
        P4983: scenario === 'multiple-ids' ? [...claim('41'), ...claim('42')] : claim(String(10 + index)),
        P8600: scenario === 'missing-reference' ? [] : claim(String(20 + index)),
      } },
    ]));
    const catalog = await openCatalog({ crunchyrollPreview: { verifies: async () => { fallbacks++; return false; } },
      fetcher: async (url) => {
        if (scenario === 'api-error') return Response.json({ error: { code: 'maxlag' } });
        if (url.searchParams.get('action') === 'wbsearchentities') {
          return Response.json({ search: Object.keys(entities).map((id) => ({ id })) });
        }
        return Response.json({ entities: scenario === 'partial' ? {} : entities });
      } });
    if (['api-error', 'partial'].includes(scenario)) {
      await assert.rejects(catalog.public(media), /Wikidata/);
      assert.equal(catalog.providers.wikidata.state, 'unavailable');
    } else assert.equal(await catalog.public(media), undefined, scenario);
    assert.equal(fallbacks, 0, scenario);
  }
});

test('public movie runtime fallback cross-checks both identifiers and never overrides a conflicting duration', async () => {
  for (const scenario of ['verified', 'wrong-imdb', 'wrong-tmdb', 'wrong-duration', 'conflict']) {
    const catalog = await openCatalog({ fetcher: async (url) => {
      if (url.hostname === 'www.wikidata.org') return wiki(url, scenario !== 'conflict' ? known :
        { ...known, claims: { ...known.claims, P2047: claim({ amount: '+32', unit: '/Q7727' }) } });
      return Response.json({ meta: { type: 'movie', name: movie.title, imdb_id: scenario === 'wrong-imdb' ? 'tt9876543' : 'tt1234567',
        moviedb_id: scenario === 'wrong-tmdb' ? 55 : 100, runtime: scenario === 'wrong-duration' ? '32 min' : '96 min' } });
    } });
    assert.deepEqual(await catalog.public({ title: movie.title, duration: 5760 }), scenario === 'verified' ? movie.ids : undefined);
  }
});

test('persistent identity memory is private, expires, and cannot mix platforms or episode numbers', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'scroblrr-catalog-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  let now = Date.now();
  let requests = 0;
  let offline = false;
  const options = { seriesCacheFile: join(data, 'series.json'), clock: () => now, fetcher: async (url) => {
    requests++;
    if (offline) return new Response(null, { status: 503 });
    if (url.hostname === 'www.wikidata.org') return wiki(url,
      { labels: { en: { value: series.title } }, claims: { P4983: claim('200'), P8600: claim('70') } });
    return Response.json({ ...series.episode, name: 'New chapter', runtime: 32 });
  } };
  const media = { title: series.title, episode: series.episode, episodeTitle: 'New chapter', providerContentId: '01234567',
    platform: 'Netflix', duration: 1920 };
  const first = await openCatalog(options);
  assert.deepEqual(await first.public(media), series.ids);
  const bytes = await readFile(options.seriesCacheFile + '.ids', 'utf8');
  assert.doesNotMatch(bytes, /The series|New chapter|01234567|Netflix/);
  offline = true;
  requests = 0;
  now += 2 * 86400000;
  const second = await openCatalog(options);
  assert.deepEqual(await second.public(media), series.ids);
  assert.equal(requests, 0);
  for (const change of [{ platform: 'Prime Video' }, { episode: { season: 1, number: 5 } }, { duration: 999 },
    { episodeTitle: 'Another chapter' }, { providerContentId: '01234568' }]) {
    await assert.rejects(second.public({ ...media, ...change }));
  }
  now += 29 * 86400000;
  await assert.rejects((await openCatalog(options)).public(media));
});

test('genres and details share one verified series request and hide markup and unavailable episodes', async () => {
  let calls = 0;
  const catalog = await openCatalog({ clock: () => Date.parse('2026-03-01'), fetcher: async (url) => {
    calls++;
    if (url.hostname === 'www.wikidata.org') return wiki(url, { claims: { P4983: claim('200'), P8600: claim('70') } });
    if (url.pathname === '/shows/70') return Response.json({ id: 70, status: 'Running', summary: '<p>A &amp; B</p>', genres: ['Drama', 'Drama'] });
    return Response.json([{ season: 1, number: 2, name: 'Next', airstamp: '2026-04-04T20:00:00Z' },
      { season: 1, number: 1, name: '<b>Pilot</b>', airdate: '2026-02-01' }, { season: 1, number: 3, name: 'Unknown' }]);
  } });
  const [genres, details] = await Promise.all([catalog.genres(series), catalog.details(series)]);
  assert.deepEqual(genres, ['Drama']);
  assert.deepEqual(details, { synopsis: 'A & B', genres, status: 'running', episodes: [
    { season: 1, number: 1, title: 'Pilot', available: true }, { season: 1, number: 2, title: 'Next', available: false },
    { season: 1, number: 3, title: 'Unknown', available: false },
  ] });
  assert.deepEqual(await catalog.details(series), details);
  assert.equal(calls, 4);
  assert.equal(await catalog.details(movie), undefined);
  assert.equal(await catalog.details({ ids: { tmdb: 'invalid' } }), undefined);
});

test('a missing episode list does not cache an empty season for a day', async () => {
  let attempts = 0;
  const catalog = await openCatalog({ fetcher: async (url) => {
    if (url.hostname === 'www.wikidata.org') return wiki(url, { claims: { P4983: claim('200'), P8600: claim('70') } });
    if (url.pathname === '/shows/70') return Response.json({ id: 70 });
    if (!attempts++) return new Response('Not found', { status: 404 });
    return Response.json([{ season: 1, number: 2, name: 'Published' }]);
  } });
  assert.deepEqual((await catalog.details(series)).episodes, []);
  assert.equal((await catalog.details(series)).episodes[0].title, 'Published');
  assert.equal(attempts, 2);
});

test('poster, details and genres coalesce public requests but isolate personal metadata and missing images', async () => {
  const calls = [];
  const catalog = await openCatalog({ fetcher: async (url, options) => {
    calls.push(url.hostname + (url.searchParams.get('action') ?? url.pathname));
    if (url.hostname === 'www.wikidata.org') return wiki(url, { claims: { P4983: claim('200'), P8600: claim('70') } });
    if (url.pathname === '/shows/70') return Response.json({ id: 70, summary: 'Public', genres: ['Drama'] });
    if (url.pathname === '/shows/70/episodes') return Response.json([{ season: 1, number: 2, name: 'Second' }]);
    if (url.hostname === 'api.themoviedb.org') {
      const id = options.headers.Authorization === 'Bearer first' ? 200 : 201;
      return Response.json({ id, overview: 'Localized', poster_path: '/poster.jpg' });
    }
    if (url.hostname === 'image.tmdb.org') return new Response(Buffer.from('ffd8ff', 'hex'), { headers: { 'Content-Type': 'image/jpeg' } });
    throw new Error('Unexpected request');
  } });
  const [unavailable, details, genres] = await Promise.all([
    catalog.poster(series), catalog.details(series), catalog.genres(series, 'first'),
  ]);
  assert.equal(unavailable, undefined);
  assert.equal(details.synopsis, 'Public');
  assert.deepEqual(genres, ['Drama']);
  assert.equal(calls.length, 5);
  assert.equal(new Set(calls).size, calls.length);
  assert.equal((await catalog.poster(series, 'first')).type, 'image/jpeg');
  assert.equal((await catalog.details(series, 'first')).synopsis, 'Localized');
  assert.equal(calls.length, 6);
  assert.equal(await catalog.poster(series, 'second'), undefined);
  assert.equal(calls.length, 7);
});

test('movie metadata uses independently verified IDs and isolates personal lookup tokens', async () => {
  const catalog = await openCatalog({ fetcher: async (url, options) => {
    if (url.hostname === 'api.themoviedb.org') {
      return Response.json({ id: 100, overview: options.headers.Authorization === 'Bearer first' ? 'Premier' : 'Deuxième' });
    }
    assert.equal(options.headers.Authorization, undefined);
    if (url.hostname === 'www.wikidata.org') return wiki(url, known);
    return Response.json({ meta: { type: 'movie', name: movie.title, imdb_id: 'tt1234567', moviedb_id: 100,
      description: 'Public synopsis', genres: ['Action'] } });
  } });
  assert.equal((await catalog.details(movie, 'first')).synopsis, 'Premier');
  assert.equal((await catalog.details(movie, 'second')).synopsis, 'Deuxième');
  assert.deepEqual(await catalog.details(movie), { synopsis: 'Public synopsis', genres: ['Action'], status: 'unknown', episodes: [] });
});

test('a late anime catalog match resumes a queued title on restart with the original ID, time and one delivery', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-catalog-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = { id: 'alice' };
  const id = randomUUID();
  const at = Date.now() - 12 * 86400000;
  const file = join(root, 'playback.json');
  const episodeTitle = 'Localized episode title';
  const media = { title: episodeTitle, platform: 'Crunchyroll', duration: 1400,
    episodeLookup: { episodeTitle, duration: 1400 }, unclassified: true };
  await writeFile(file, JSON.stringify({ players: {}, creditsReviewed: true, pending: [{
    id, at, next: at, recorded: true, awaitingTitle: true, entity: 'push:alice:tv', owner: owner.id, media,
  }] }));
  let ready = false;
  const crunchyrollPreview = { ensureReady: async () => { ready = true; },
    lookup: () => ready && { title: series.title, episode: series.episode }, verifies: async () => true };
  const catalog = await openCatalog({ crunchyrollPreview, fetcher: async (url) => {
    if (url.hostname === 'www.wikidata.org') return Response.json({ search: [] });
    if (url.hostname === 'v3-cinemeta.strem.io') {
      return Response.json({ meta: { type: 'series', name: series.title, imdb_id: 'tt1234567', moviedb_id: 200,
        tvdb_id: 44, runtime: '23 min', videos: [{ season: 1, episode: 2 }] } });
    }
    if (url.pathname === '/search/shows') return Response.json([
      { show: { id: 8, type: 'Animation', name: series.title, externals: { imdb: 'tt1234567', thetvdb: 44 } } },
    ]);
    return Response.json({ id: 999, season: 1, number: 2 });
  } });
  const url = 'https://tracker.invalid';
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    sent.push(JSON.parse(options.body));
    return Response.json({ detail: 'accepted' });
  });
  const service = await openWorkspace(join(root, 'state.json'), { credentialKey: randomBytes(32),
    catalog, accountId: owner.id, floppyUrls: [url], envFloppy: { url, key: 'fixture' } });
  const open = () => openPlaybackMonitor({ file, crunchyrollPreview, findOwner: () => owner,
    findIdentifiedWatches: (_, ids) => service.identifiedWatches(ids),
    resolve: (video) => service.resolveMedia(video), record: (_, watch, allow) => service.recordPlayback(watch, allow) });
  const monitor = await open();
  await monitor.tick();
  await t.waitFor(() => assert.equal(service.status().events[0]?.targets.floppy, 'sent'));
  await (await open()).tick();
  const [watch] = service.status().events;
  assert.equal(service.status().events.length, 1);
  assert.equal(watch.id, id);
  assert.equal(watch.watchedAt, new Date(at).toISOString());
  assert.deepEqual(watch.ids, { tmdb: '200', tvdb: '44' });
  assert.deepEqual(watch.episode, series.episode);
  assert.equal(watch.title, series.title);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].episode_number, 2);
  assert.equal(monitor.waiting(owner).count, 0);
});

test('a missing schedule entry needs two matching series lookups and one released episode', async () => {
  const entity = { labels: { en: { value: series.title } },
    claims: { P4983: claim('200'), P345: claim('tt1234567'), P8600: claim('8'), P4835: claim('44') } };
  for (const scenario of ['released', 'anime', 'wrong-anime', 'future', 'undated', 'duplicate', 'tvdb', 'tmdb',
    'lookup', 'title', 'duration', 'conflict', 'outage']) {
    let calls = 0;
    const catalog = await openCatalog({ fetcher: async (url) => {
      if (url.hostname === 'www.wikidata.org') return wiki(url, entity);
      if (url.pathname === '/shows/8/episodebynumber') {
        if (scenario === 'conflict') return Response.json({ season: 1, number: 3 });
        return new Response(null, { status: scenario === 'outage' ? 503 : 404 });
      }
      if (url.pathname === '/shows/8') return Response.json({ id: 8, type: 'Animation',
        genres: scenario === 'released' ? ['Family'] : ['Anime'],
        externals: { imdb: 'tt1234567', thetvdb: scenario === 'wrong-anime' ? 45 : 44 } });
      if (url.pathname === '/lookup/shows') {
        const other = scenario === 'lookup' && url.searchParams.has('thetvdb');
        return new Response(null, { status: 301, headers: { Location: other ? '/shows/9' : '/shows/8' } });
      }
      assert.equal(url.hostname, 'v3-cinemeta.strem.io');
      calls++;
      const released = scenario === 'undated' ? undefined : scenario === 'future' ? '2099-01-01' : '2020-01-01';
      const video = { season: 1, episode: 2, released, title: 'The original title' };
      return Response.json({ meta: { type: 'series', imdb_id: 'tt1234567', moviedb_id: scenario === 'tmdb' ? 201 : 200,
        tvdb_id: scenario === 'tvdb' ? 45 : 44, runtime: '24 min', videos: scenario === 'duplicate' ? [video, video] : [video] } });
    } });
    const result = catalog.public({ platform: 'Prime Video', title: series.title, episode: series.episode,
      episodeTitle: scenario === 'title' ? 'Contradictory title' : undefined, duration: scenario === 'duration' ? 1520 : 1490 });
    if (scenario === 'outage') await assert.rejects(result, /unavailable/);
    else if (scenario === 'anime') assert.deepEqual(await result, { tmdb: '200', tvdb: '44', anime: true });
    else assert.deepEqual(await result, scenario === 'released' ? { tmdb: '200' } : undefined, scenario);
    if (['conflict', 'outage', 'lookup'].includes(scenario)) assert.equal(calls, 0);
  }
});

test('partial anime lookup uses the same independent checks after a preview expires', async () => {
  const watch = { platform: 'Crunchyroll', episode: series.episode, duration: 1420 };
  for (const scenario of ['verified', 'wrong-id', 'ambiguity', 'different-series', 'missing', 'wrong-tvdb',
    'incomplete', 'partial', 'conflicting-maze']) {
    let searched = false;
    const catalog = await openCatalog({ fetcher: async (url) => {
      if (url.hostname === 'www.wikidata.org') {
        if (scenario === 'incomplete') return Response.json({ error: { code: 'maxlag' } });
        if (['partial', 'conflicting-maze'].includes(scenario)) return wiki(url, { labels: { en: { value: series.title } },
          claims: { P4983: claim('200'), P8600: claim(scenario === 'partial' ? '8' : '9') } });
        if (scenario === 'different-series') return wiki(url, { labels: { en: { value: series.title } },
          claims: { P4983: claim('201'), P8600: claim('8'), P4835: claim('44') } });
        return Response.json({ search: [] });
      }
      if (url.pathname === '/search/shows') {
        searched = true;
        const show = { show: { id: 8, type: 'Animation', name: series.title, externals: { imdb: 'tt1234567', thetvdb: 44 } } };
        return Response.json(scenario === 'ambiguity' ? [show, show] : [show]);
      }
      if (url.hostname === 'v3-cinemeta.strem.io') return Response.json({ meta: { type: 'series', name: series.title,
        imdb_id: 'tt1234567', moviedb_id: 200, tvdb_id: scenario === 'wrong-tvdb' ? 46 : 44,
        runtime: '24 min', videos: [{ season: 1, episode: 2 }] } });
      assert.equal(url.pathname, '/shows/8/episodebynumber');
      return scenario === 'missing' ? new Response(null, { status: 404 }) : Response.json({ id: 3, season: 1, number: 2 });
    } });
    const result = catalog.tvdbForSeries(series.title, scenario === 'wrong-id' ? '203' : '200', watch);
    if (scenario === 'incomplete') await assert.rejects(result, /Wikidata/);
    else assert.equal(await result, ['verified', 'partial'].includes(scenario) ? '44' : undefined, scenario);
    assert.equal(searched, !['incomplete', 'different-series'].includes(scenario));
  }
});

test('a missing episode can refresh the secondary schedule without repeating every lookup', async () => {
  let now = Date.now();
  let requests = 0;
  const catalog = await openCatalog({ clock: () => now, fetcher: async (url) => {
    if (url.hostname === 'www.wikidata.org') return Response.json({ search: [] });
    if (url.pathname === '/search/shows') return Response.json([{ show: { id: 8, type: 'Animation',
      name: series.title, externals: { imdb: 'tt1234567', thetvdb: 44 } } }]);
    if (url.hostname === 'v3-cinemeta.strem.io') {
      requests++;
      return Response.json({ meta: { type: 'series', name: series.title, imdb_id: 'tt1234567', moviedb_id: 200,
        tvdb_id: 44, runtime: '24 min', videos: requests === 1 ? [] : [{ season: 1, episode: 2 }] } });
    }
    return Response.json({ id: 32, season: 1, number: 2 });
  } });
  const lookup = () => catalog.tvdbForSeries(series.title, '200', { platform: 'Crunchyroll', episode: series.episode, duration: 1410 });
  assert.equal(await lookup(), undefined);
  now += 60_000;
  assert.equal(await lookup(), undefined);
  now += 240_000;
  assert.equal(await lookup(), '44');
  assert.equal(requests, 2);
});

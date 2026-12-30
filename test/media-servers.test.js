import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { mediaServerConfig, mediaServerReader, readMediaServer, readMediaServerArtwork } from '../media-servers.js';
import { artworkLimit, openPlaybackMonitor, readPlayback } from '../playback.js';

const profile = '12345678-2222-3333-4444-123456789abc';
const fixtureToken = 'fixture-source-secret';
const configuration = { owner: 'owner', tokenEnv: 'STREAMRR_SOURCE_TEST_TOKEN', url: 'https://media.example.test/library/' };
const configured = (settings) => mediaServerConfig(JSON.stringify(settings), async () => fixtureToken);
const kodiConfig = { type: 'kodi', owner: 'owner', url: 'https://kodi.example.test/media/', login: 'viewer',
  passwordEnv: 'STREAMRR_SOURCE_KODI_PASSWORD' };

test('media server configuration rejects duplicate profiles, secret mixing, and unsafe URLs', async () => {
  const first = { ...configuration, type: 'jellyfin', profile };
  await assert.rejects(configured([first, { ...first, owner: 'other', profile: profile.replaceAll('-', '').toUpperCase() }]), /only once/);
  await assert.rejects(configured([{ ...first, url: 'https://user:token@media.example.test' }]), /base URLs/);
  await assert.rejects(configured([{ ...first, tokenEnv: 'OIDC_CLIENT_SECRET' }]), /tokenEnv/);
  const [source] = await configured([first]);
  assert.equal(source.base, 'https://media.example.test/library');
  assert.equal(source.profile, profile.replaceAll('-', ''));
  await assert.rejects(configured([kodiConfig, { ...kodiConfig, owner: 'other' }]), /only once/);
  await assert.rejects(configured([{ ...kodiConfig, profile: 'viewer' }]), /omit profile/);
  await assert.rejects(configured([{ ...kodiConfig, login: 'bad:login' }]), /Kodi sources require login/);
});

function kodiTime(seconds, milliseconds = 0) {
  return { hours: 0, minutes: Math.floor(seconds / 60), seconds: seconds % 60, milliseconds };
}

test('Kodi polls the JSON-RPC endpoint with Basic auth and reads an episode without control commands', async (t) => {
  const calls = [];
  const poster = 'image://nfs%3a%2f%2fmedia%2fExample%20series%2fposter.jpg/';
  let number = 3;
  const server = createServer(async (req, res) => {
    const request = JSON.parse(await readBody(req));
    calls.push({ request, method: req.method, path: req.url, auth: req.headers.authorization });
    const ID = 1;
    const result = {
      'Player.GetActivePlayers': [{ playerid: ID, type: 'video' }],
      'Player.GetItem': { item: { id: 21, type: 'episode', title: 'The opening', showtitle: 'Example series', season: 2, episode: number,
        ...(request.params?.properties?.includes('art') && { art: { thumb: 'https://other.example.test/direct', 'tvshow.poster': poster } }) } },
      'Player.GetProperties': { speed: 0, time: kodiTime(180, 500), totaltime: kodiTime(1200) },
    }[request.method];
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const [kodi] = await configured([{ ...kodiConfig, url: `http://127.0.0.1:${server.address().port}/media` }]);
  const players = await readMediaServer(kodi);
  assert.equal(players.size, 1);
  const [observation] = players.values();
  assert.match(observation.device, /^kodi-[a-f0-9]{32}$/);
  assert.match(observation.artworkKey, /^[a-f0-9]{64}$/);
  assert.equal(observation.artworkItem, poster);
  const reading = readPlayback(observation.playback, Date.now());
  assert.equal(reading.platform, 'Kodi');
  assert.equal(reading.preview.title, 'Example series');
  assert.equal(reading.preview.episodeTitle, 'The opening');
  assert.equal(reading.preview.state, 'paused');
  assert.deepEqual(reading.preview.episode, { season: 2, number: 3 });
  assert.deepEqual(reading.preview.progress, { position: 180.5, duration: 1200 });
  assert.deepEqual(calls.map(({ request }) => request.method),
    ['Player.GetActivePlayers', 'Player.GetItem', 'Player.GetProperties', 'Player.GetItem']);
  assert.ok(calls.every(({ method, path, auth }) => method === 'POST' && path === '/media/jsonrpc' &&
    auth === `Basic ${Buffer.from('viewer:' + fixtureToken).toString('base64')}`));
  assert.ok(calls.every(({ request }) => !request.params?.properties?.includes('file')));
  number = 4;
  const [following] = (await readMediaServer(kodi)).values();
  assert.equal(following.artworkItem, poster);
  assert.notEqual(following.artworkKey, observation.artworkKey);
});

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test('Kodi discards mismatched playback when the item changes between requests', async () => {
  const [kodi] = await configured([kodiConfig]);
  const results = [
    [{ playerid: 1, type: 'video' }],
    { item: { id: 100, type: 'episode', title: 'First episode', season: 1, episode: 1 } },
    { speed: 1, time: kodiTime(100), totaltime: kodiTime(100) },
    { item: { id: 101, type: 'episode', title: 'Second episode', season: 1, episode: 2,
      art: { thumb: 'image://poster.jpg/' } } },
  ];
  const players = await readMediaServer(kodi, async (url, init) => {
    assert.equal(url, 'https://kodi.example.test/media/jsonrpc');
    assert.equal(init.redirect, 'error');
    return Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: results.shift() });
  });
  assert.equal(players.values().next().value.playback.state, 'unavailable');
  assert.equal(players.values().next().value.artworkKey, undefined);
  const empty = await readMediaServer(kodi, async () => Response.json({ jsonrpc: '2.0', id: 'Player.GetActivePlayers', result: [] }));
  assert.equal(empty.size, 0);
});

test('Kodi only requests encoded image-cache references from its configured server', async () => {
  const [kodi] = await configured([kodiConfig]);
  const thumb = 'image://video@%2fmedia%2fweb%20series.mkv/';
  const image = Buffer.from('ffd8ff', 'hex');
  const artwork = await readMediaServerArtwork(kodi, thumb, undefined, async (url, init) => {
    assert.equal(url, 'https://kodi.example.test/media/image/' + encodeURIComponent(thumb));
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, `Basic ${Buffer.from('viewer:' + fixtureToken).toString('base64')}`);
    return new Response(image, { headers: { 'Content-Type': 'image/jpeg' } });
  });
  assert.deepEqual(artwork, { type: 'image/jpeg', bytes: image });
  for (const invalid of ['https://other.example.test/a.jpg', 'image://../jsonrpc/', 'image://invalid%xx/',
    'image://poster.jpg/?auth=other', 'image://' + 'a'.repeat(2048) + '/']) {
    assert.equal(await readMediaServerArtwork(kodi, invalid, undefined, () => assert.fail('Unexpected request')), undefined);
  }
});

test('Plex reads the configured user only and preserves a movie TMDB identifier', async () => {
  const [source] = await configured([{ ...configuration, type: 'plex', profile: '17' }]);
  const entry = {
    User: { id: 17 }, Player: { machineIdentifier: 'reader-17', title: 'Living room', state: 'playing' },
    type: 'movie', title: 'Example movie', ratingKey: '32', Guid: [null, { id: 'tmdb://42' }],
    viewOffset: 120000, duration: 5400000, year: 2020,
  };
  const players = await readMediaServer(source, async (url, init) => {
    assert.equal(url, 'https://media.example.test/library/status/sessions');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['X-Plex-Token'], fixtureToken);
    return Response.json({ MediaContainer: { size: 2, Metadata: [entry,
      { ...entry, User: { id: '170' }, title: 'Other profile' }] } });
  });
  assert.equal(players.size, 1);
  const [observation] = players.values();
  assert.equal(observation.label, 'Living room');
  assert.match(observation.device, /^plex-[a-f0-9]{32}$/);
  const reading = readPlayback(observation.playback, Date.now());
  assert.equal(reading.platform, 'Plex');
  assert.equal(reading.media.tmdb, '42');
  assert.deepEqual(reading.preview.progress, { position: 120, duration: 5400 });
});

for (const [type, platform] of [['jellyfin', 'Jellyfin'], ['emby', 'Emby']]) {
  test(`${platform} reads episode data and converts playback ticks`, async () => {
    const [source] = await configured([{ ...configuration, type, profile }]);
    const entry = {
      UserId: profile.replaceAll('-', '').toUpperCase(), DeviceId: 'player-id', DeviceName: 'Player',
      NowPlayingItem: { Id: 'episode-id', Type: 'Episode', Name: 'Opening', SeriesName: 'Example series',
        ParentIndexNumber: 2, IndexNumber: 3, RunTimeTicks: 15000000000, ProviderIds: { Tmdb: '100' } },
      PlayState: { IsPaused: true, PositionTicks: 3400000000 },
    };
    const players = await readMediaServer(source, async (url, init) => {
      assert.equal(url, 'https://media.example.test/library/Sessions');
      if (type === 'jellyfin') assert.match(init.headers.Authorization, /Token="fixture-source-secret"/);
      else assert.equal(init.headers['X-Emby-Token'], fixtureToken);
      return Response.json([entry, { ...entry, UserId: 'other-profile' }, { ...entry, NowPlayingItem: null }]);
    });
    assert.equal(players.size, 1);
    const reading = readPlayback(players.values().next().value.playback, Date.now());
    assert.equal(reading.platform, platform);
    assert.equal(reading.media.tmdb, undefined);
    assert.equal(reading.media.title, 'Example series');
    assert.deepEqual(reading.media.episode, { season: 2, number: 3 });
    assert.equal(reading.preview.state, 'paused');
    assert.deepEqual(reading.preview.progress, { position: 340, duration: 1500 });
  });
}

test('media session disappearance is idle while a failed read interrupts continuity', async () => {
  const player = { device: 'fixture-player', label: 'Fixture player', playback: { state: 'playing' } };
  const active = new Map([[player.device, player]]);
  const readings = [active, new Map(), active, new Error('unavailable'), new Map()];
  const poll = mediaServerReader({}, async () => {
    const reading = readings.shift();
    if (reading instanceof Error) throw reading;
    return reading;
  });
  for (const [state, available] of [['playing', true], ['idle', true], ['playing', true], ['unavailable', false], [undefined, true]]) {
    const result = await poll();
    assert.equal(result.observations[0]?.playback.state, state);
    assert.equal(result.available, available);
  }
});

test('media server artwork uses fixed local paths and accepts only bounded JPEG or PNG responses', async () => {
  const [plex, jellyfin] = await configured([{ ...configuration, type: 'plex', profile: '17' },
    { ...configuration, type: 'jellyfin', profile }]);
  const image = Buffer.from('ffd8ff', 'hex');
  for (const [source, item, pathname, version, thumb] of [
    [plex, '42', '/library/photo/:/transcode', '/library/metadata/42/thumb/73', '/library/metadata/42/thumb/73'],
    [plex, '42', '/library/photo/:/transcode', 'https://other.example.test/a.jpg', '/library/metadata/42/thumb'],
    [jellyfin, 'abc-de', '/library/Items/abc-de/Images/Primary'],
  ]) {
    const artwork = await readMediaServerArtwork(source, item, version, async (url, init) => {
      const request = new URL(url);
      assert.equal(request.origin, 'https://media.example.test');
      assert.equal(request.pathname, pathname);
      assert.equal(request.searchParams.get('url'), thumb ?? null);
      assert.equal(init.redirect, 'error');
      if (source.type === 'plex') assert.equal(init.headers['X-Plex-Token'], fixtureToken);
      else assert.match(init.headers.Authorization, /Token="fixture-source-secret"/);
      return new Response(image, { headers: { 'Content-Type': 'image/jpeg' } });
    });
    assert.deepEqual(artwork, { type: 'image/jpeg', bytes: image });
  }
  assert.equal(await readMediaServerArtwork(jellyfin, '../escape', undefined, () => assert.fail('Unexpected request')), undefined);
  assert.equal(await readMediaServerArtwork(jellyfin, 'abc', undefined, async () =>
    new Response('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } })), undefined);
  await assert.rejects(readMediaServerArtwork(jellyfin, 'abc', undefined, async () =>
    new Response(Buffer.alloc(artworkLimit + 1), { headers: { 'Content-Type': 'image/png' } })), /too large/);
});

test('a Jellyfin episode is recorded only after the observed end and a terminal sample', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'streamrr-library-watch-'));
  t.after(() => rm(directory, { recursive: true }));
  const owner = { id: 'owner-id', provider: 'local', username: 'owner' };
  const [source] = await configured([{ ...configuration, type: 'jellyfin', profile }]);
  const start = Date.parse('2025-01-01T10:00:00Z');
  let now = start;
  let sessions = [];
  const poll = mediaServerReader(source, (settings) => readMediaServer(settings, async () => Response.json(sessions)));
  const recorded = [];
  const monitor = await openPlaybackMonitor({ file: join(directory, 'monitor.json'), getOwner: () => owner,
    clock: () => now, resolve: async () => ({ tmdb: '45' }), record: async (_, observation) => recorded.push(observation),
  });
  async function send() {
    for (const observation of (await poll()).observations) assert.equal(monitor.push(owner, observation), true);
    await monitor.tick();
  }
  for (const position of [55, 65, 75, 85, 95, 100]) {
    now = start + (position - 55) * 1000;
    sessions = [{ UserId: profile, DeviceId: 'player', PlayState: { IsPaused: false, PositionTicks: position * 10000000 },
      NowPlayingItem: { Id: 'episode', Type: 'Episode', Name: 'Opening', SeriesName: 'Example series', ParentIndexNumber: 1,
        IndexNumber: 2, RunTimeTicks: 1000000000 } }];
    await send();
    assert.deepEqual(recorded, []);
  }
  now += 5000;
  sessions = [];
  await send();
  await send();
  assert.equal(recorded.length, 2);
  assert.equal(recorded[1].id, recorded[0].id);
  assert.equal(recorded[0].tmdb, undefined);
  assert.equal(recorded[1].tmdb, '45');
  assert.equal(recorded[0].platform, 'Jellyfin');
  assert.deepEqual(recorded[0].episode, { season: 1, number: 2 });
});

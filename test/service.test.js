import { savedHistory } from './helpers/history.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { createServer as createTcpServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { platforms } from '../media.js';
import { readerBrands } from '../playback.js';
import { readLocalCollectorKey } from '../machine.js';

const password = 'local-test-password';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

const close = (server) => new Promise((resolve) => server.close(resolve));

async function waitFor(check, limit = 80) {
  for (let tries = 0; tries < limit; tries += 1) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    await delay(50);
  }
  assert.fail('The test service did not reach the expected state');
}

async function fixture(t, envForPort = () => ({}), hostname = '127.0.0.1') {
  const data = await mkdtemp(join(tmpdir(), 'streamrr-test-'));
  const reservation = http.createServer();
  const port = await listen(reservation);
  await close(reservation);
  const base = `http://${hostname}:${port}`;
  let server;
  async function stop(signal = 'SIGTERM') {
    if (server && server.exitCode === null && !server.killed) {
      server.kill(signal);
      return once(server, 'exit');
    }
  }
  t.after(async () => { await stop(); await rm(data, { recursive: true }); });
  async function start() {
    server = spawn(process.execPath, ['server.js'], { env: {
      STREAMRR_KEY_DIR: join(data, 'test-keys'),
      PATH: process.env.PATH, BIND_HOST: '127.0.0.1', DATA_DIR: data, PORT: String(port), ...envForPort(base, data),
    }, stdio: 'ignore' });
    await waitFor(async () => (await fetch(`${base}/health`)).ok);
  }
  const raw = (path, { cookie, body, origin, token, account } = {}) => fetch(`${base}${path}`, {
    redirect: 'manual', method: body === undefined ? 'GET' : 'POST',
    headers: { ...(cookie && { Cookie: cookie }), ...(origin && { Origin: origin }), ...(token && { Authorization: `Bearer ${token}` }),
      ...(account && { 'X-Scroblrr-Account': account }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { base, data, start, stop, raw };
}

function signInCookie(response) {
  const cookie = response.headers.getSetCookie().find((entry) => entry.startsWith('streamrr_session='));
  assert.match(cookie, /HttpOnly; SameSite=Lax/);
  return cookie.split(';')[0];
}

async function getJson(response, status = 200) {
  assert.equal(response.status, status, `HTTP status for ${response.url}`);
  return response.json();
}

test('a localhost callback allows numeric loopback collector telemetry but keeps the dashboard host strict', async (t) => {
  const token = 'loopback-test-' + 'a'.repeat(32);
  const service = await fixture(t, (base) => ({
    STREAMRR_PUBLIC_URL: base.replace('127.0.0.1', 'localhost'), STREAMRR_LOCAL_PORT: new URL(base).port,
    STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: token }),
  }));
  await service.start();
  assert.equal((await service.raw('/api/me')).status, 403);
  const origin = service.base.replace('127.0.0.1', 'localhost');
  const setup = await fetch(origin + '/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password }) });
  assert.equal(setup.status, 201);
  const data = { device: 'apple-tv-4k', playback: { state: 'idle' } };
  assert.equal((await service.raw('/api/collector/players', { body: data })).status, 401);
  assert.equal((await service.raw('/api/collector/players', { token, body: data })).status, 202);
});

test('every supported platform has a local app logo and unrelated files stay private', async (t) => {
  const { start, raw } = await fixture(t);
  await start();
  for (const platform of platforms) {
    const response = await raw(`/logos/${encodeURIComponent(platform)}`);
    assert.equal(response.status, 200, platform);
    const type = response.headers.get('content-type');
    assert.match(type, /^image\/(jpeg|png)$/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0, 3).toString('hex'), type === 'image/png' ? '89504e' : 'ffd8ff', platform);
  }
  for (const brand of readerBrands) {
    const response = await raw('/logos/devices/' + brand + '.svg');
    assert.equal(response.status, 200, brand);
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
  }
  assert.equal((await raw('/logos/%2E%2E%2Fserver.js')).ok, false);
});

test('operational logs correlate requests, saved watches, and tracker delivery without exposing secrets', async (t) => {
  const collectorToken = 'fixture-log-collector-token-xxxxxxxxxxxx';
  const trackerKey = 'fixture-private-tracker-key';
  const privateTitle = 'Fixture private media title';
  const privateQuery = 'fixture-private-query';
  const tracker = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"detail":"accepted"}'));
  });
  const trackerUrl = `http://127.0.0.1:${await listen(tracker)}`;
  t.after(() => close(tracker));
  const service = await fixture(t, () => ({
    STREAMRR_LOG_LEVEL: 'trace', STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: collectorToken }),
    FLOPPY_URL: trackerUrl, FLOPPY_ENV_OWNER: 'owner', FLOPPY_API_KEY: trackerKey,
  }));
  await service.start();
  const setup = await service.raw('/api/setup', { body: { username: 'owner', password } });
  assert.equal(setup.status, 201);
  const cookie = signInCookie(setup);
  assert.equal((await service.raw('/api/routes', { cookie, body: { routes: {} } })).status, 404);
  assert.equal((await service.raw(`/api/status?private=${privateQuery}`, { cookie })).status, 200);
  assert.equal((await service.raw(`/api/${privateQuery}`, { cookie })).status, 404);
  const watchId = randomUUID();
  const body = { id: watchId, platform: 'Netflix', title: privateTitle, tmdb: '42', watchedAt: new Date().toISOString() };
  assert.equal((await service.raw('/api/collector/watches', { token: collectorToken, body })).status, 201);
  const file = join(service.data, 'logs', 'streamrr.jsonl');
  const journal = async () => (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const records = await waitFor(async () => {
    const entries = await journal();
    return entries.some(({ event }) => event === 'tracker.delivery_completed') && entries;
  });
  assert.ok(records.some(({ event, route, level }) => event === 'http.request' && route === '/api/status' && level === 'trace'));
  assert.ok(records.some(({ event, route, status }) => event === 'http.request' && route === 'other' && status === 404));
  const watch = records.find(({ event }) => event === 'watch.recorded');
  assert.deepEqual(watch.destinations, ['floppy']);
  assert.equal(watch.watchId, watchId);
  const delivery = records.find(({ event }) => event === 'tracker.delivery_completed');
  assert.equal(delivery.watchId, watchId);
  assert.equal(delivery.accountId, watch.accountId);
  assert.equal(delivery.destination, 'floppy');
  const raw = await readFile(file, 'utf8');
  for (const secret of [cookie, password, collectorToken, trackerKey, privateQuery, privateTitle, trackerUrl]) {
    assert.ok(!raw.includes(secret));
  }
  await service.stop();
  await service.start();
  const restarted = await waitFor(async () => {
    const entries = await journal();
    return entries.filter(({ event }) => event === 'service.started').length === 2 && entries;
  });
  assert.ok(restarted.some(({ event, watchId: id }) => event === 'tracker.delivery_completed' && id === watchId));
});

for (const config of ['url', 'variables']) {
  test(`verified account email enables Gravatar and single-use recovery through SMTP (${config})`, async (t) => {
    const relayUser = 'fixture-relay';
    const relayPassword = 'fixture:@/password';
    const messages = [];
    const smtp = createTcpServer((socket) => {
      socket.setEncoding('utf8');
      socket.write('220 fixture ESMTP\r\n');
      let buffered = '';
      let message;
      socket.on('data', (chunk) => {
        buffered += chunk;
        let end;
        while ((end = buffered.indexOf('\r\n')) >= 0) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (message) {
            if (line === '.') {
              messages.push(message.join('\n').replace(/=\n/g, '').replace(/=3D/g, '='));
              message = undefined;
              socket.write('250 queued\r\n');
            } else message.push(line);
          } else if (config === 'variables' && line.startsWith('EHLO ')) {
            socket.write('250-fixture\r\n250 AUTH PLAIN\r\n');
          } else if (line.startsWith('AUTH PLAIN ')) {
            const credentials = Buffer.from(line.slice('AUTH PLAIN '.length), 'base64').toString();
            socket.write(credentials === ['', relayUser, relayPassword].join('\0') ?
              '235 authenticated\r\n' : '535 invalid credentials\r\n');
          } else if (line === 'DATA') {
            message = [];
            socket.write('354 end with a period\r\n');
          } else if (line === 'QUIT') socket.end('221 bye\r\n');
          else socket.write('250 ok\r\n');
        }
      });
    });
    const mailPort = await listen(smtp);
    t.after(() => close(smtp));
    const service = await fixture(t, (base, data) => ({
      STREAMRR_PUBLIC_URL: base, STREAMRR_MAIL_FROM: 'sender@example.test',
      ...(config === 'url' ? { STREAMRR_SMTP_URL: 'smtp://127.0.0.1:' + mailPort } : {
        STREAMRR_SMTP_HOST: '127.0.0.1', STREAMRR_SMTP_PORT: String(mailPort), STREAMRR_SMTP_TLS: 'plain',
        STREAMRR_SMTP_USER: relayUser, STREAMRR_SMTP_PASSWORD_FILE: join(data, 'smtp-password'),
      }),
    }));
    if (config === 'variables') await writeFile(join(service.data, 'smtp-password'), relayPassword + '\n', { mode: 0o600 });
    await service.start();
    const owner = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
    const secondSession = signInCookie(await service.raw('/api/login', { body: { username: 'owner', password } }));
    const preferences = { email: 'Owner@Example.test', gravatar: true, password };
    const expectedHash = createHash('sha256').update('owner@example.test').digest('hex');
    const statePath = join(service.data, 'accounts.json');
    const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
    const forgot = (username) => getJsonFrom('/api/password/forgot', { username }, 202);
    async function getJsonFrom(path, body, status = 200) {
      return getJson(await service.raw(path, { body }), status);
    }
    assert.equal((await service.raw('/api/profile')).status, 401);
    assert.equal((await service.raw('/api/profile', { cookie: owner, body: { ...preferences, password: 'wrong' } })).status, 401);
    const updated = await getJson(await service.raw('/api/profile', { cookie: owner, body: preferences }));
    assert.equal(updated.email, 'owner@example.test');
    assert.equal(updated.emailVerified, false);
    assert.match(updated.avatar, new RegExp(expectedHash));
    assert.equal((await getJson(await service.raw('/api/me', { cookie: owner }))).avatar, updated.avatar);
    assert.doesNotMatch(JSON.stringify(await getJson(await service.raw('/api/users', { cookie: owner }))), /@example/);
    assert.deepEqual(await forgot('owner'), await forgot('missing'));
    assert.equal((await state())[0].recovery, undefined);
    assert.deepEqual(messages, []);

    await getJson(await service.raw('/api/email/request-verification', { cookie: owner, body: {} }), 202);
    const verification = await waitFor(async () => messages[0]?.match(/#verification=([A-Za-z0-9_-]{43})/)?.[1]);
    assert.ok(messages[0].includes('To: owner@example.test'));
    assert.ok(messages[0].includes('/account/email#verification='));
    assert.equal((await service.raw('/account/email')).status, 200);
    assert.doesNotMatch(await readFile(statePath, 'utf8'), new RegExp(verification));
    await getJsonFrom('/api/email/verify', { token: verification });
    await getJsonFrom('/api/email/verify', { token: verification }, 400);
    assert.equal((await getJson(await service.raw('/api/profile', { cookie: owner }))).emailVerified, true);

    await forgot('owner');
    const recovery = await waitFor(async () => messages[1]?.match(/#recovery=([A-Za-z0-9_-]{43})/)?.[1]);
    assert.doesNotMatch(await readFile(statePath, 'utf8'), new RegExp(recovery));
    await service.stop();
    await service.start();
    const replacement = 'replacement-test-password';
    await getJsonFrom('/api/password/reset', { token: recovery, password: replacement });
    await getJsonFrom('/api/password/reset', { token: recovery, password: replacement }, 400);
    assert.equal((await getJson(await service.raw('/api/me', { cookie: owner }))).user, null);
    assert.equal((await getJson(await service.raw('/api/me', { cookie: secondSession }))).user, null);
    await getJsonFrom('/api/login', { username: 'owner', password }, 401);
    assert.equal((await getJsonFrom('/api/login', { username: 'owner', password: replacement })).username, 'owner');
    await forgot('owner');
    const expiring = await waitFor(async () => messages[2]?.match(/#recovery=([A-Za-z0-9_-]{43})/)?.[1]);
    await service.stop();
    const accounts = await state();
    accounts[0].recovery.expires = Date.now() - 1;
    await writeFile(statePath, JSON.stringify(accounts));
    await service.start();
    await getJsonFrom('/api/password/reset', { token: expiring, password }, 400);
    assert.equal((await getJsonFrom('/api/login', { username: 'owner', password: replacement })).username, 'owner');
  });
}

test('configured media server playback and artwork reach only their owner through the normal service', async (t) => {
  const sourceToken = 'fixture-source-integration-token';
  const profile = 'selected-profile';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=', 'base64');
  const session = {
    UserId: profile, DeviceId: 'player-a', DeviceName: 'Fixture player',
    PlayState: { IsPaused: false, PositionTicks: 250000000 },
    NowPlayingItem: { Id: 'selected-movie', Name: 'Example movie', Type: 'Movie', RunTimeTicks: 54000000000, ProviderIds: { Tmdb: '42' } },
  };
  const requests = [];
  const source = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers['x-emby-token']]);
    if (req.url.startsWith('/emby/Items/selected-movie/Images/Primary?')) {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
      session, { ...session, UserId: 'private-profile', DeviceId: 'other-player',
        NowPlayingItem: { Id: 'private-movie', Name: 'Private title' } },
    ]));
  });
  const port = await listen(source);
  t.after(() => close(source));
  const fixtureService = await fixture(t, () => ({
    STREAMRR_MEDIA_SERVERS: JSON.stringify([{ type: 'emby', url: `http://127.0.0.1:${port}/emby`, profile,
      owner: 'owner', tokenEnv: 'STREAMRR_SOURCE_EMBY_TEST_TOKEN' }]),
    STREAMRR_SOURCE_EMBY_TEST_TOKEN: sourceToken,
  }));
  await fixtureService.start();
  let owner = signInCookie(await fixtureService.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await fixtureService.raw('/api/users', { cookie: owner, body: { username: 'other', password } }));
  await fixtureService.stop();
  await fixtureService.start();
  owner = signInCookie(await fixtureService.raw('/api/login', { body: { username: 'owner', password } }));
  const status = await waitFor(async () => {
    const snapshot = await getJson(await fixtureService.raw('/api/status', { cookie: owner }));
    return snapshot.automatic.players.some(({ artworkKey }) => artworkKey) && snapshot;
  });
  assert.ok(['Plex', 'Jellyfin', 'Emby', 'Kodi'].every((name) => status.platforms.includes(name)));
  assert.deepEqual(status.events, []);
  assert.equal(status.automatic.players.length, 1);
  assert.equal(status.automatic.players[0].platform, 'Emby');
  assert.equal(status.automatic.players[0].preview.title, 'Example movie');
  assert.doesNotMatch(JSON.stringify(status), /Private title|fixture-source-integration-token/);
  const other = signInCookie(await fixtureService.raw('/api/login', { body: { username: 'other', password } }));
  assert.deepEqual((await getJson(await fixtureService.raw('/api/status', { cookie: other }))).automatic.players, []);
  const { entity, artworkKey } = status.automatic.players[0];
  const url = '/api/collector/artwork?' + new URLSearchParams({ device: entity, key: artworkKey });
  const thumbnail = await fixtureService.raw(url, { cookie: owner });
  assert.equal(thumbnail.status, 200);
  assert.equal(thumbnail.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await thumbnail.arrayBuffer()), png);
  assert.equal((await fixtureService.raw(url, { cookie: other })).status, 404);
  assert.equal((await fixtureService.raw(url)).status, 401);
  assert.deepEqual(requests[0], ['GET', '/emby/Sessions', sourceToken]);
  assert.match(requests[1][1], /^\/emby\/Items\/selected-movie\/Images\/Primary\?/);
  assert.equal(requests[1][2], sourceToken);
  assert.ok(requests.every(([, path]) => !path.includes('private-movie')));
});

test('Kodi artwork reaches only the assigned account through the playback card', async (t) => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=', 'base64');
  const thumb = 'image://%2fprivate%2fmovie.jpg/';
  const resource = '/kodi/image/' + encodeURIComponent(thumb);
  const item = { id: 21, type: 'movie', title: 'Kodi movie', art: { thumb } };
  const time = { hours: 0, minutes: 0, seconds: 0, milliseconds: 0 };
  const results = {
    'Player.GetActivePlayers': [{ playerid: 1, type: 'video' }],
    'Player.GetItem': { item },
    'Player.GetProperties': { speed: 0, time, totaltime: { ...time, hours: 1, minutes: 30 } },
  };
  const source = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Basic ' + Buffer.from('viewer:fixture-kodi').toString('base64')) {
      res.writeHead(401).end();
    } else if (req.method === 'GET' && req.url === resource) {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(image);
    } else if (req.method === 'POST' && req.url === '/kodi/jsonrpc') {
      const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: request.id, result: results[request.method],
      }));
    } else {
      res.writeHead(404).end();
    }
  });
  const port = await listen(source);
  t.after(() => close(source));
  const service = await fixture(t, () => ({
    STREAMRR_MEDIA_SERVERS: JSON.stringify([{ type: 'kodi', url: `http://127.0.0.1:${port}/kodi`, owner: 'owner',
      login: 'viewer', passwordEnv: 'STREAMRR_SOURCE_KODI_PASSWORD' }]),
    STREAMRR_SOURCE_KODI_PASSWORD: 'fixture-kodi',
  }));
  await service.start();
  let owner = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/users', { cookie: owner, body: { username: 'other', password } }));
  await service.stop();
  await service.start();
  owner = signInCookie(await service.raw('/api/login', { body: { username: 'owner', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  const status = await waitFor(async () => {
    const snapshot = await getJson(await service.raw('/api/status', { cookie: owner }));
    return snapshot.automatic.players.some(({ artworkKey }) => artworkKey) && snapshot;
  });
  const { entity, artworkKey, preview, platform } = status.automatic.players[0];
  assert.equal(platform, 'Kodi');
  assert.equal(preview.state, 'paused');
  assert.equal(preview.title, item.title);
  assert.deepEqual(status.events, []);
  assert.doesNotMatch(JSON.stringify(status), /image:\/\/|fixture-kodi/);
  const path = '/api/collector/artwork?' + new URLSearchParams({ device: entity, key: artworkKey });
  const response = await service.raw(path, { cookie: owner });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
  assert.equal((await service.raw(path, { cookie: other })).status, 404);
  assert.equal((await service.raw(path)).status, 401);
});

test('Home Assistant artwork uses the configured proxy and serves only the associated account', async (t) => {
  const token = 'fixture-home-assistant-token';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=', 'base64');
  const requests = [];
  const source = http.createServer((req, res) => {
    if (req.url === '/ha/api/states') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
        { entity_id: 'media_player.room', state: 'playing', attributes: {
          app_name: 'Prime Video', media_title: 'A new episode', entity_picture: 'http://example.invalid/art?token=private-image-token',
        } },
        { entity_id: 'media_player.office', state: 'paused', attributes: {
          media_title: 'Paused movie', entity_picture_local: '/fake-proxy',
        } },
        { entity_id: 'media_player.idle', state: 'idle', attributes: { entity_picture: '/old-image' } },
        { entity_id: 'media_player.speaker', state: 'playing', attributes: {
          device_class: 'speaker', app_name: 'Prime Video', media_title: 'Audio output', entity_picture: '/speaker-image',
        } },
      ]));
      return;
    }
    requests.push([req.method, req.url, req.headers.authorization]);
    if (req.url === '/ha/api/media_player_proxy/media_player.room') {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' }).end('invalid image');
  });
  const port = await listen(source);
  t.after(() => close(source));
  const service = await fixture(t, () => ({
    STREAMRR_HA_URL: `http://127.0.0.1:${port}/ha`, STREAMRR_HA_TOKEN: token, STREAMRR_HA_DISCOVERY_OWNER: 'owner',
  }));
  await service.start();
  let owner = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/users', { cookie: owner, body: { username: 'other', password } }));
  await service.stop();
  await service.start();
  owner = signInCookie(await service.raw('/api/login', { body: { username: 'owner', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  const status = await waitFor(async () => {
    const snapshot = await getJson(await service.raw('/api/status', { cookie: owner }));
    return snapshot.automatic.players.some(({ artworkKey }) => artworkKey) && snapshot;
  });
  assert.doesNotMatch(JSON.stringify(status), /private-image-token|fixture-home-assistant-token|example\.invalid/);
  const getPlayer = (entity) => status.automatic.players.find((player) => player.entity === `media_player.${entity}`);
  const imagePath = ({ entity, artworkKey }) =>
    '/api/collector/artwork?' + new URLSearchParams({ device: entity, key: artworkKey });
  const room = getPlayer('room');
  const office = getPlayer('office');
  assert.equal(room.preview.state, 'playing');
  assert.equal(office.preview.state, 'paused');
  assert.equal(getPlayer('idle').artworkKey, undefined);
  assert.equal(getPlayer('speaker').status, 'audio-output');
  assert.equal(getPlayer('speaker').audioOutput, true);
  assert.equal(getPlayer('speaker').preview, undefined);
  assert.equal(getPlayer('speaker').artworkKey, undefined);
  assert.deepEqual(status.events, []);
  const path = imagePath(room);
  assert.equal((await service.raw(path)).status, 401);
  assert.equal((await service.raw(path, { cookie: other })).status, 404);
  assert.equal((await service.raw(imagePath({ ...room, artworkKey: '0'.repeat(64) }), { cookie: owner })).status, 404);
  assert.deepEqual(requests, []);
  const thumbnails = await Promise.all([service.raw(path, { cookie: owner }), service.raw(path, { cookie: owner })]);
  for (const thumbnail of thumbnails) {
    assert.equal(thumbnail.status, 200);
    assert.equal(thumbnail.headers.get('content-type'), 'image/png');
    assert.deepEqual(thumbnail.headers.get('cache-control').split(/,\s*/), ['private', 'no-cache']);
    assert.deepEqual(Buffer.from(await thumbnail.arrayBuffer()), png);
  }
  assert.equal((await service.raw(path, { cookie: other })).status, 404);
  assert.equal((await service.raw(imagePath(office), { cookie: owner })).status, 404);
  assert.equal((await service.raw(imagePath(office), { cookie: owner })).status, 404);
  assert.deepEqual(requests, [
    ['GET', '/ha/api/media_player_proxy/media_player.room', `Bearer ${token}`],
    ['GET', '/ha/api/media_player_proxy/media_player.office', `Bearer ${token}`],
  ]);
});

test('active playback previews and artwork follow the current media and remain private', async (t) => {
  const token = 'collector-artwork-xxxxxxxxxxxxxxxxxxxxxxxx';
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: token }) }));
  await service.start();
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/users', { cookie, body: { username: 'other', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  const device = 'apple-tv-4k';
  const key = 'a'.repeat(64);
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=';
  const artwork = { device, key, type: 'image/png', data };
  const artworkPath = '/api/collector/artwork';
  const imagePath = `${artworkPath}?device=${device}&key=${key}`;
  const push = async (playback, artworkKey = key) => getJson(await service.raw('/api/collector/players', {
    token, body: { device, playback, artworkKey },
  }), 202);
  const status = () => service.raw('/api/status', { cookie }).then((response) => getJson(response));
  const playing = { state: 'playing', attributes: {
    app_name: 'Prime Video', media_title: 'Opening', media_series_title: 'Example series', media_season: 2,
    media_episode: 3, media_duration: 1200, media_position: 340,
  } };
  assert.equal((await service.raw(artworkPath, { token, body: artwork })).status, 400);
  assert.equal((await push(playing)).artworkNeeded, true);
  const before = await status();
  assert.deepEqual(before.events, []);
  assert.ok(Date.parse(before.automatic.players[0].lastSignalAt) > 0);
  assert.deepEqual(before.automatic.players[0].preview, {
    title: 'Example series', episodeTitle: 'Opening', episode: { season: 2, number: 3 },
    progress: { position: 340, duration: 1200 }, state: 'playing',
  });
  assert.equal(before.automatic.players[0].artworkKey, undefined);
  assert.equal((await service.raw(artworkPath, { cookie, body: artwork })).status, 401);
  assert.equal((await service.raw(artworkPath, { token, body: { ...artwork, type: 'image/jpeg' } })).status, 400);
  await getJson(await service.raw(artworkPath, { token, body: artwork }), 202);
  assert.equal((await push({ ...playing, state: 'paused' })).artworkNeeded, false);
  assert.equal((await status()).automatic.players[0].artworkKey, key);
  const image = await service.raw(imagePath, { cookie });
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), data);
  assert.equal((await service.raw(imagePath, { cookie: other })).status, 404);
  assert.equal((await service.raw(imagePath, { token })).status, 401);
  assert.deepEqual((await getJson(await service.raw('/api/status', { cookie: other }))).automatic.players, []);
  const next = { ...playing, attributes: { ...playing.attributes, media_title: 'Next episode', media_episode: null } };
  await push(next, 'b'.repeat(64));
  assert.equal((await service.raw(imagePath, { cookie })).status, 404);
  assert.equal((await service.raw(artworkPath, { token, body: artwork })).status, 400);
  const incomplete = (await status()).automatic.players[0];
  assert.equal(incomplete.lastOutcome.outcome, 'paused');
  assert.equal(incomplete.preview.episodeTitle, 'Next episode');
  assert.equal(incomplete.preview.episode, undefined);
  assert.equal(incomplete.artworkKey, undefined);
  await push({ state: 'idle' });
  const idle = (await status()).automatic.players[0];
  assert.equal(idle.preview, undefined);
  assert.equal(idle.lastOutcome.outcome, 'unconfirmed');
  await push({ state: 'idle' });
  assert.deepEqual((await status()).automatic.players[0].lastOutcome, idle.lastOutcome);
  assert.deepEqual((await getJson(await service.raw('/api/status', { cookie: other }))).automatic.players, []);
  const castDevice = 'cast-123';
  const reportCast = (playback) => service.raw('/api/collector/players', {
    token, body: { device: castDevice, label: 'Télé du salon', playback },
  }).then((response) => getJson(response, 202));
  const localMedia = { app_name: 'Local Player', media_title: 'Local video', media_content_type: 'video' };
  await reportCast({ state: 'playing', attributes: localMedia });
  let cast = (await status()).automatic.players.find(({ entity }) => entity === castDevice);
  assert.equal(cast.label, 'Télé du salon');
  assert.equal(cast.preview.title, 'Local video');
  assert.equal(cast.preview.app, 'Local Player');
  assert.equal(cast.platform, undefined);
  await reportCast({ state: 'paused', attributes: { ...localMedia, media_title: 'Music', media_content_type: 'music' } });
  cast = (await status()).automatic.players.find(({ entity }) => entity === castDevice);
  assert.equal(cast.status, 'idle');
  assert.equal(cast.preview, undefined);
  assert.equal(cast.audioOutput, undefined);
  await reportCast({ state: 'playing', attributes: localMedia });
  assert.equal((await status()).automatic.players.find(({ entity }) => entity === castDevice).preview.title, 'Local video');
  assert.deepEqual((await status()).events, []);
  await reportCast({ state: 'pairing-required' });
  cast = (await status()).automatic.players.find(({ entity }) => entity === castDevice);
  assert.equal(cast.status, 'pairing-required');
  assert.equal(cast.preview, undefined);
  const output = await push({ ...playing, state: 'audio-output' });
  const speaker = (await status()).automatic.players.find(({ entity }) => entity === device);
  assert.equal(speaker.status, 'audio-output');
  assert.equal(speaker.audioOutput, true);
  assert.equal(speaker.preview, undefined);
  assert.equal(speaker.artworkKey, undefined);
  assert.equal(output.artworkNeeded, false);
  assert.deepEqual((await status()).events, []);
});

test('preview-only apps can exclude a whole broadcast across dates and restore it without creating watches', async (t) => {
  const token = randomBytes(32).toString('hex');
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: token }) }));
  await service.start();
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  const device = 'apple-tv';
  const status = () => service.raw('/api/status', { cookie }).then((response) => getJson(response));
  const change = (body) => service.raw('/api/ignored', { cookie, body });
  async function report(title, extras = {}) {
    const playback = { state: 'playing', attributes: {
      app_id: 'com.tf1.applitf1', app_name: 'TF1+', media_title: title, media_content_type: '',
      media_content_id: randomUUID(), media_duration: 2283, media_position: 939, ...extras,
    } };
    await getJson(await service.raw('/api/collector/players', { token, body: { device, playback } }), 202);
    return (await status()).automatic.players[0];
  }
  const title = 'Le rendez-vous, première partie du 15 décembre 2026';
  const first = await report(title);
  assert.equal(first.preview.title, title);
  assert.equal(first.status, 'unknown-app');
  assert.deepEqual(first.tracking, { kind: 'series', title: 'Le rendez-vous' });
  const body = { action: 'ignore', entity: device, ...first.tracking };
  const { ignored: [rule] } = await getJson(await change(body));
  for (const edition of ['deuxième partie du 15 décembre 2026', '3e partie du mercredi 16 décembre 2026', 'partie 1 du 17/12/2026']) {
    assert.equal((await report('Le rendez-vous, ' + edition)).ignoredId, rule.id);
  }
  assert.equal((await report('Autre programme du 17 décembre 2026')).ignoredId, undefined);
  assert.equal((await change(body)).status, 409);
  assert.deepEqual((await report(title, { media_content_type: 'movie' })).tracking, { kind: 'movie', title });
  assert.equal((await report('Le rendez-vous du 18 décembre 2026', { media_duration: undefined })).ignoredId, rule.id);
  const sparse = await report('Titre isolé', { app_name: 'Netflix', media_series_title: 'Le rendez-vous',
    media_duration: undefined, media_content_type: 'tvshow' });
  assert.equal(sparse.ignoredId, rule.id);
  assert.equal(sparse.status, 'metadata');
  assert.equal((await report('Épisode sans série', { media_content_type: 'episode' })).tracking, undefined);
  assert.equal((await change(body)).status, 409);
  assert.equal((await report(undefined)).tracking, undefined);
  assert.deepEqual((await getJson(await change({ action: 'restore', id: rule.id }))).ignored, []);
  assert.equal((await report(title)).ignoredId, undefined);
  assert.deepEqual((await status()).events, []);
});

test('ignoring the live series survives restart and skips all seasons only for its owner', async (t) => {
  const token = randomBytes(32).toString('hex');
  const otherToken = randomBytes(32).toString('hex');
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: token, other: otherToken }) }));
  await service.start();
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/users', { cookie, body: { username: 'other', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  const status = (session = cookie) => service.raw('/api/status', { cookie: session }).then((response) => getJson(response));
  const device = 'apple-tv';
  const title = 'Example series';
  const watch = { title, platform: 'Netflix', tmdb: '1234', episode: { season: 2, number: 1 }, watchedAt: new Date().toISOString() };
  const submit = (updates, key = token) => service.raw('/api/collector/watches', {
    token: key, body: { ...watch, id: randomUUID(), ...updates },
  });
  assert.equal((await submit({ episode: { season: 1, number: 1 } })).status, 201);
  let observedAt = Date.now() - 18000;
  async function push(position, attributes = {}) {
    const playback = position === null ? { state: 'idle' } : { state: 'playing', attributes: {
      app_name: 'Prime Video', media_content_type: 'tvshow', media_series_title: title,
      media_title: 'Opening', media_season: 1, media_episode: 2, media_series_tmdb_id: 1234,
      media_duration: 100, media_position: position, ...attributes,
    } };
    await getJson(await service.raw('/api/collector/players', { token, body: { device, playback, observedAt } }), 202);
    observedAt += 5000;
  }
  await push(86);
  const { tracking } = (await status()).automatic.players[0];
  assert.deepEqual(tracking, { kind: 'series', title, tmdb: '1234' });
  const body = { action: 'ignore', entity: device, ...tracking };
  const change = (body, session = cookie) => service.raw('/api/ignored', { cookie: session, body });
  assert.equal((await service.raw('/api/ignored', { body })).status, 401);
  assert.equal((await change(body, other)).status, 409);
  assert.equal((await change({ ...body, title: 'Stale card' })).status, 409);
  const { ignored: [rule] } = await getJson(await change(body));
  assert.deepEqual((await getJson(await change(body))).ignored, [rule]);
  assert.equal((await status()).automatic.players[0].ignoredId, rule.id);
  await push(91);
  await push(96);
  await push(null);
  await waitFor(async () => (await status()).automatic.players[0].lastOutcome?.outcome === 'ignored');
  assert.equal((await status()).events.length, 1);
  await service.stop();
  await service.start();
  assert.deepEqual((await status()).ignored, [rule]);
  assert.deepEqual((await status(other)).ignored, []);
  assert.deepEqual(await getJson(await submit({ title: 'Localized title' })), { saved: false });
  assert.equal((await submit({}, otherToken)).status, 201);
  assert.equal((await submit({ tmdb: '5678' })).status, 201);
  assert.equal((await submit({ episode: undefined })).status, 201);
  assert.equal((await status()).events.length, 3);
  const restore = { action: 'restore', id: rule.id };
  await getJson(await change(restore, other));
  assert.deepEqual((await status()).ignored, [rule]);
  observedAt = Date.now() - 2000;
  await push(10, { app_name: 'Disney+', media_series_tmdb_id: undefined, media_series_title: 'EXAMPLE   SERIES',
    media_season: 4, media_episode: 6 });
  assert.equal((await status()).automatic.players[0].ignoredId, rule.id);
  await getJson(await change(restore));
  assert.equal((await status()).automatic.players[0].ignoredId, undefined);
  assert.equal((await submit({})).status, 201);
  assert.equal((await status()).events.length, 4);
});

test('the background server saves a finished Prime Video watch before the next poll without a browser session', async (t) => {
  const token = 'background-collector-fixture-key-1234567';
  const service = await fixture(t, () => ({
    STREAMRR_HA_POLL_SECONDS: '60', STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: token }),
  }));
  await service.start();
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/logout', { cookie, body: {} }));
  const [{ id }] = JSON.parse(await readFile(join(service.data, 'accounts.json'), 'utf8'));
  const path = join(service.data, 'users', id, 'state.json');
  const events = async () => savedHistory(path).events;
  let observedAt = Date.now() - 30000;
  const push = async (playback) => getJson(await service.raw('/api/collector/players', {
    token, body: { device: 'apple-tv-4k', observedAt, playback },
  }), 202);
  for (const media_position of [86, 91, 96]) {
    await push({ state: 'playing', attributes: {
      app_name: 'Prime Video', media_title: 'Fixture title', media_content_type: 'video', media_duration: 100, media_position,
    } });
    observedAt += 5000;
  }
  assert.deepEqual(await events().catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  }), []);
  await push({ state: 'idle' });
  observedAt += 1000;
  await push({ state: 'idle' });
  const recorded = await waitFor(async () => {
    const watches = await events();
    return watches.length && watches;
  });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].watchedAt, new Date(observedAt - 1000).toISOString());
  assert.equal(recorded[0].platform, 'Prime Video');
  assert.equal(recorded[0].title, 'Fixture title');
  assert.equal(recorded[0].type, 'unknown');
  assert.deepEqual(recorded[0].ids, {});
});

test('connection tests stay bound to the active account and never follow a tracker redirect', async (t) => {
  const calls = [];
  const tracker = http.createServer((req, res) => {
    calls.push([req.method, req.url, req.headers['x-api-key']]);
    if (req.url.startsWith('/redirect/')) return res.writeHead(302, { Location: '/unexpected' }).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"preferences":{"locale":"private"}}');
  });
  const url = `http://127.0.0.1:${await listen(tracker)}`;
  t.after(() => close(tracker));
  const service = await fixture(t, () => ({ FLOPPY_URL: url, FLOPPY_ENV_OWNER: 'owner',
    FLOPPY_API_KEY: 'saved', FLOPPY_ALLOWED_URLS: url + '/redirect' }));
  await service.start();
  const path = '/api/connections/test';
  const body = { service: 'floppy' };
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/users', { cookie, body: { username: 'other', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  assert.equal((await service.raw(path, { body })).status, 401);
  assert.equal((await service.raw(path, { cookie, body, origin: 'https://other.invalid' })).status, 403);
  assert.equal((await service.raw(path, { cookie, body, account: 'different' })).status, 401);
  assert.equal((await service.raw(path, { cookie: other, body })).status, 409);
  assert.deepEqual(await getJson(await service.raw(path, { cookie, body })), { ok: true });
  const draft = { ...body, config: { url: url + '/redirect', apiKey: 'draft' } };
  const failure = await getJson(await service.raw(path, { cookie, body: draft }), 502);
  assert.doesNotMatch(failure.error, /draft|saved|127[.]0[.]0[.]1/);
  assert.deepEqual(calls, [
    ['GET', '/api/v1/user/preferences/', 'saved'],
    ['GET', '/redirect/api/v1/user/preferences/', 'draft'],
  ]);
  assert.deepEqual((await getJson(await service.raw('/api/status', { cookie }))).events, []);
});

test('collector keys isolate automatic deliveries across account sessions and restarts', async (t) => {
  const received = [];
  const ownerKey = 'collector-owner-xxxxxxxxxxxxxxxxxxxxxxxx';
  const otherKey = 'collector-other-xxxxxxxxxxxxxxxxxxxxxxxx';
  const floppy = http.createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    received.push({ path: req.url, headers: req.headers, body: JSON.parse(input) });
    res.setHeader('Content-Type', 'application/json');
    res.end('{"detail":"accepted"}');
  });
  const floppyUrl = `http://127.0.0.1:${await listen(floppy)}`;
  t.after(() => close(floppy));
  const service = await fixture(t, (_, data) => ({
    FLOPPY_URL: floppyUrl, FLOPPY_ENV_OWNER: 'owner', FLOPPY_API_KEY_FILE: join(data, 'key'),
    STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: ownerKey, other: otherKey }),
  }));
  await writeFile(join(service.data, 'key'), 'local-test-key', { mode: 0o600 });
  await writeFile(join(service.data, 'state.json'), JSON.stringify({ routes: { Netflix: ['yamtrack'] } }));
  await service.start();
  assert.equal((await service.raw('/api/status')).status, 401);
  assert.equal((await service.raw('/api/catalog', { body: { disconnect: true } })).status, 401);
  assert.equal((await service.raw('/api/yamtrack.csv')).status, 401);
  assert.equal((await service.raw('/api/setup', { body: { username: 'owner', password }, origin: 'http://unrelated.invalid' })).status, 403);
  const setup = await service.raw('/api/setup', { body: { username: 'owner', password } });
  assert.equal(setup.status, 201);
  assert.equal((await service.raw('/api/setup', { body: { username: 'other', password } })).status, 403);
  const cookie = signInCookie(setup);
  const call = async (path, body) => getJson(await service.raw(path, { cookie, body }));
  assert.equal((await call('/api/status')).automatic.catalog, true);
  assert.equal((await service.raw('/api/catalog', { cookie, body: { token: 'invalid token' } })).status, 400);
  assert.equal((await call('/api/catalog', { disconnect: true })).catalogPersonal, false);
  assert.equal('routes' in await call('/api/status'), false);
  assert.equal((await call('/api/status')).floppy, true);
  assert.doesNotMatch(JSON.stringify(await call('/api/status')), /local-test-key/);
  await call('/api/users', { username: 'other', password });
  const requestId = randomUUID();
  const first = { id: requestId, watchedAt: '2024-02-04T18:00:00Z', title: 'Test movie', platform: 'Netflix', tmdb: '42' };
  const push = async (token, body, expected) => getJson(await service.raw('/api/collector/watches', { token, body }), expected);
  assert.equal((await service.raw('/api/watch', { cookie, body: first })).status, 404);
  assert.equal((await service.raw('/api/netflix/import', { cookie, body: {} })).status, 404);
  assert.equal((await service.raw('/api/yamtrack.csv', { cookie })).status, 404);
  await push(undefined, first, 401);
  await push(ownerKey, { ...first, watchedAt: '2024-02-30T00:00:00Z' }, 400);
  assert.deepEqual(await push(ownerKey, first, 201), { saved: true });
  assert.deepEqual(await push(ownerKey, first, 200), { saved: false });
  await push(ownerKey, { ...first, id: randomUUID(), title: 'Test episode', platform: 'Disney+', tmdb: '43', episode: { season: 2, number: 4 } }, 201);
  await waitFor(async () => (await call('/api/status')).events.every((event) => event.targets.floppy === 'sent'));
  assert.equal(received.length, 2);
  assert.equal(received[0].path, '/api/v1/scrobble/');
  assert.equal(received[0].headers['x-api-key'], 'local-test-key');
  assert.equal(received[0].headers['idempotency-key'], requestId);
  assert.equal(received[1].body.episode_number, 4);
  assert.equal(received[0].body.manual, false);

  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  const otherCall = async (path, body, status) => getJson(await service.raw(path, { cookie: other, body }), status);
  assert.deepEqual((await otherCall('/api/status')).events, []);
  assert.equal((await otherCall('/api/status')).floppy, false);
  await otherCall('/api/users', { username: 'forbidden', password }, 403);
  await otherCall('/api/retry', { id: requestId }, 404);
  await otherCall('/api/floppy', { url: 'http://unrelated.invalid', apiKey: 'another-test-key' }, 400);
  await otherCall('/api/floppy', { url: floppyUrl, apiKey: 'another-test-key' });
  await push(otherKey, { ...first, owner: 'owner' }, 201);
  await waitFor(async () => (await otherCall('/api/status')).events[0].targets.floppy === 'sent');
  assert.equal(received[2].headers['x-api-key'], 'another-test-key');
  const changed = signInCookie(await service.raw('/api/password', { cookie: other, body: { currentPassword: password, password: 'a-new-fixture-password' } }));
  await otherCall('/api/status', undefined, 401);
  assert.equal((await service.raw('/api/login', { body: { username: 'other', password } })).status, 401);
  await service.stop();
  await service.start();
  await otherCall('/api/status', undefined, 401);
  assert.equal((await service.raw('/api/status', { cookie: changed })).status, 200);
  await getJson(await service.raw('/api/logout', { cookie: changed, body: {} }));
  assert.equal((await service.raw('/api/status', { cookie: changed })).status, 401);

  await service.stop();
  await service.start();
  assert.equal((await service.raw('/api/status', { cookie: changed })).status, 401);
  const { events } = await call('/api/status');
  assert.equal(events.length, 2);
  assert.deepEqual(await push(ownerKey, first, 200), { saved: false });
  assert.deepEqual(events.map(({ targets }) => targets), [{ floppy: 'sent' }, { floppy: 'sent' }]);
  assert.equal(received.length, 3);
  assert.doesNotMatch(await readFile(join(service.data, 'accounts.json'), 'utf8'), /local-test-password/);
});

test('changing a local login preserves sessions, history and configured collector ownership across restart', async (t) => {
  const token = randomBytes(32).toString('hex');
  const service = await fixture(t, () => ({
    STREAMRR_ADMIN_USERNAME: 'owner', STREAMRR_ADMIN_PASSWORD: password,
    STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: token }),
  }));
  await service.start();
  const login = (username) => service.raw('/api/login', { body: { username, password } });
  const cookie = signInCookie(await login('owner'));
  const create = (username) => service.raw('/api/users', { cookie, body: { username, password } });
  await getJson(await create('other'));
  const rename = (username, confirmation = password, session = cookie) => service.raw('/api/profile', {
    cookie: session, body: { username, email: '', gravatar: false, password: confirmation },
  });
  const watch = { id: randomUUID(), watchedAt: '2024-02-04T18:00:00Z', title: 'Test movie', platform: 'Netflix', tmdb: '42' };
  const submit = () => service.raw('/api/collector/watches', { token, body: watch });
  await getJson(await submit(), 201);
  await getJson(await rename('new-name', 'wrong'), 401);
  await getJson(await rename('invalid name'), 400);
  await getJson(await rename('OTHER'), 409);
  assert.equal((await getJson(await rename('  New-Name  '))).username, 'new-name');
  await getJson(await login('owner'), 401);
  await getJson(await create('owner'), 409);
  await getJson(await create('new-name'), 409);
  await service.stop();
  await service.start();
  assert.deepEqual((await getJson(await service.raw('/api/me', { cookie }))).user,
    { username: 'new-name', admin: true, provider: 'local' });
  await getJson(await login('owner'), 401);
  const next = signInCookie(await login('New-Name'));
  const status = await getJson(await service.raw('/api/status', { cookie: next }));
  assert.deepEqual(status.events.map((event) => event.title), [watch.title]);
  assert.deepEqual(await getJson(await submit()), { saved: false });
  const other = signInCookie(await login('other'));
  await getJson(await rename('owner', password, other), 409);
  assert.equal((await getJson(await rename('viewer', password, other))).username, 'viewer');
  assert.equal((await getJson(await rename('owner'))).username, 'owner');
});

test('automatic local collectors bind to a local account and renew their temporary authorization', async (t) => {
  const service = await fixture(t);
  await service.start();
  const owner = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  const active = await readLocalCollectorKey(service.data);
  await getJson(await service.raw('/api/users', { cookie: owner, body: { username: 'other', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  await assert.rejects(readLocalCollectorKey(service.data), /existing local/);
  assert.equal(await readLocalCollectorKey(service.data, 'owner'), active);
  const old = await readLocalCollectorKey(service.data, 'owner', Date.now() - 3 * 3600000);
  const push = (token) => service.raw('/api/collector/players', { token, body: { device: 'local-reader', playback: { state: 'idle' } } });
  assert.equal((await push(old)).status, 401);
  assert.equal((await push(active.slice(0, -1) + (active.endsWith('A') ? 'B' : 'A'))).status, 401);
  assert.equal((await push(active)).status, 202);
  const status = (cookie) => service.raw('/api/status', { cookie }).then((response) => getJson(response));
  assert.equal((await status(owner)).automatic.automaticCollector, true);
  const otherStatus = (await status(other)).automatic;
  assert.equal(otherStatus.automaticCollector, false);
  assert.deepEqual(otherStatus.players, []);
  await service.stop();
  await service.start();
  assert.equal((await status(owner)).automatic.automaticCollector, true);
  assert.equal((await status(other)).automatic.automaticCollector, false);
  assert.equal((await push(active)).status, 202);
  assert.equal((await status(owner)).automatic.automaticCollector, true);
});

test('localhost passkeys require authenticated enrollment and verify assertions across restart', async (t) => {
  const service = await fixture(t, undefined, 'localhost');
  await service.start();
  const owner = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/users', { cookie: owner, body: { username: 'other', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  const post = (path, body, cookie) => service.raw('/api/passkeys/' + path, { cookie, body });
  const transaction = (response) => response.headers.getSetCookie().find((cookie) =>
    cookie.startsWith('streamrr_passkey=')).split(';')[0];
  assert.equal((await post('register/options', { name: 'Test', password })).status, 401);
  assert.equal((await post('register/options', { name: 'Test', password: 'wrong' }, owner)).status, 401);
  const begin = await post('register/options', { name: 'Fixture key', password }, owner);
  const options = await getJson(begin);
  const registrationCookie = transaction(begin);
  assert.equal(options.rp.id, 'localhost');
  assert.equal(options.authenticatorSelection.residentKey, 'required');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
  const credentialId = randomBytes(32);
  const id = credentialId.toString('base64url');
  const envelope = { id, rawId: id, type: 'public-key', clientExtensionResults: {} };
  const hash = (value) => createHash('sha256').update(value).digest();
  const clientData = (type, challenge, origin = service.base) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const authData = (flags, counter) => {
    const tail = Buffer.alloc(5);
    tail[0] = flags;
    tail.writeUInt32BE(counter, 1);
    return Buffer.concat([hash('localhost'), tail]);
  };
  const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData',
    Buffer.concat([authData(0x45, 0), Buffer.alloc(16), Buffer.from([0, credentialId.length]), credentialId, cose])]]));
  const registration = { ...envelope, response: {
    clientDataJSON: clientData('webauthn.create', options.challenge).toString('base64url'),
    attestationObject: Buffer.from(attestation).toString('base64url'),
  } };
  const registered = await getJson(await post('register/verify', registration, `${owner}; ${registrationCookie}`), 201);
  assert.equal(registered.credentials[0].name, 'Fixture key');
  assert.equal((await post('register/verify', registration, `${owner}; ${registrationCookie}`)).status, 400);
  assert.equal((await post('remove', { id }, other)).status, 404);
  await service.stop();
  await service.start();
  async function assertion(counter, origin, flags = 0x05) {
    const response = await post('sign-in/options', {});
    const { challenge, userVerification, allowCredentials } = await getJson(response);
    assert.equal(userVerification, 'required');
    assert.ok(!allowCredentials?.length);
    const client = clientData('webauthn.get', challenge, origin);
    const data = authData(flags, counter);
    const signed = sign('sha256', Buffer.concat([data, hash(client)]), privateKey);
    return { cookie: transaction(response), body: { ...envelope, response: {
      clientDataJSON: client.toString('base64url'), authenticatorData: data.toString('base64url'),
      signature: signed.toString('base64url'), userHandle: options.user.id,
    } } };
  }
  for (const invalid of [await assertion(1, 'http://127.0.0.1'), await assertion(1, service.base, 0x01)]) {
    assert.equal((await post('sign-in/verify', invalid.body, invalid.cookie)).status, 401);
  }
  const verified = await assertion(1);
  const signedIn = signInCookie(await post('sign-in/verify', verified.body, verified.cookie));
  assert.equal((await getJson(await service.raw('/api/me', { cookie: signedIn }))).user.username, 'owner');
  assert.equal((await post('sign-in/verify', verified.body, verified.cookie)).status, 400);
  assert.deepEqual(await getJson(await post('remove', { id }, signedIn)), { credentials: [] });
  const removed = await assertion(2);
  assert.equal((await post('sign-in/verify', removed.body, removed.cookie)).status, 401);
});

test('persistent sessions store only hashes and expire independently across restart', async (t) => {
  const service = await fixture(t);
  await service.start();
  const credentials = { username: 'owner', password };
  const original = signInCookie(await service.raw('/api/setup', { body: credentials }));
  const rotated = signInCookie(await service.raw('/api/login', { cookie: original, body: credentials }));
  const independent = signInCookie(await service.raw('/api/login', { body: credentials }));
  const key = (cookie) => createHash('sha256').update(cookie.slice('streamrr_session='.length)).digest('hex');
  await service.stop();
  const path = join(service.data, 'sessions.json');
  const saved = await readFile(path, 'utf8');
  for (const cookie of [original, rotated, independent]) assert.ok(!saved.includes(cookie.slice('streamrr_session='.length)));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const sessions = JSON.parse(saved);
  assert.deepEqual(Object.keys(sessions).sort(), [key(rotated), key(independent)].sort());
  sessions[key(independent)].expires = Date.now() - 1;
  await writeFile(path, JSON.stringify(sessions));
  await service.start();
  assert.equal((await service.raw('/api/status', { cookie: original })).status, 401);
  assert.equal((await service.raw('/api/status', { cookie: rotated })).status, 200);
  assert.equal((await service.raw('/api/status', { cookie: independent })).status, 401);
});

test('personal collector keys rotate and revoke across restart without affecting provisioned keys', async (t) => {
  const provisioned = 'collector-environment-key-0123456789';
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: provisioned }) }));
  await service.start();
  const watch = { id: randomUUID(), title: 'Fixture series', platform: 'Prime Video', episode: { season: 1, number: 1 },
    tmdb: '42', watchedAt: '2024-02-04T18:00:00.000Z' };
  let cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  const change = async (body, code) => getJson(await service.raw('/api/collector/key', { cookie, body }), code);
  const postWatch = (token) => service.raw('/api/collector/watches', { token, body: watch });
  assert.equal((await service.raw('/api/collector/key', { token: provisioned, body: {} })).status, 401);
  assert.equal((await service.raw('/api/collector/key', { cookie, origin: 'http://wrong.invalid', body: {} })).status, 403);
  const initial = await change({}, 201);
  assert.match(initial.key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await postWatch(initial.key)).status, 201);
  const next = await change({}, 201);
  assert.notEqual(next.key, initial.key);
  assert.equal((await postWatch(initial.key)).status, 401);
  assert.equal((await postWatch(next.key)).status, 200);
  const persisted = await readFile(join(service.data, 'collector-keys.json'), 'utf8');
  assert.doesNotMatch(persisted, new RegExp(next.key));
  assert.match(Object.values(JSON.parse(persisted))[0], /^[a-f0-9]{64}$/);
  await service.stop();
  await service.start();
  assert.equal((await postWatch(next.key)).status, 200);
  cookie = signInCookie(await service.raw('/api/login', { body: { username: 'owner', password } }));
  const status = await getJson(await service.raw('/api/status', { cookie }));
  assert.equal(status.automatic.managedCollector, true);
  assert.equal(status.automatic.provisionedCollector, true);
  assert.doesNotMatch(JSON.stringify(status), new RegExp(next.key));
  assert.deepEqual(await change({ revoke: true }, 200), { managed: false });
  assert.equal((await postWatch(next.key)).status, 401);
  assert.equal((await postWatch(provisioned)).status, 200);
});

test('history paginates beyond 100 local entries, excludes imported SIMKL items, and stays scoped to the account', async (t) => {
  const service = await fixture(t);
  await service.start();
  const owner = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/users', { cookie: owner, body: { username: 'other', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  await service.stop();
  const [account] = JSON.parse(await readFile(join(service.data, 'accounts.json'), 'utf8'));
  const directory = join(service.data, 'users', account.id);
  await mkdir(directory, { recursive: true });
  const events = Array.from({ length: 123 }, (_, i) => ({
    id: randomUUID(), title: `Local ${i + 1}`, platform: 'Prime Video', type: 'movie',
    targets: { simkl: i < 22 ? 'sent' : 'pending' },
    watchedAt: new Date(Date.UTC(2025, 0, 123 - i)).toISOString(),
  }));
  const movies = [{ last_watched_at: '2025-07-01T00:00:00Z', movie: { title: 'SIMKL external', ids: { simkl: 1 } } }];
  await writeFile(join(directory, 'state.json'), JSON.stringify({ events, library: { movies } }));
  await service.start();
  const status = (query, cookie = owner) => service.raw('/api/status' + query, { cookie }).then((response) => getJson(response));
  const legacy = await status('');
  assert.equal(legacy.events.length, 100);
  assert.deepEqual(legacy.history, []);
  const first = await status('?history=local');
  assert.equal(first.localTotal, 123);
  assert.equal((await service.raw('/api/statistics')).status, 401);
  const statistics = await getJson(await service.raw('/api/statistics', { cookie: owner }));
  assert.equal(statistics.total, 123);
  assert.equal(statistics.movies, 123);
  assert.equal(statistics.measured, 0);
  assert.equal((await getJson(await service.raw('/api/statistics', { cookie: other }))).total, 0);
  assert.equal((await service.raw('/api/notifications', { cookie: owner, body: { enabled: true } })).status, 409);
  assert.equal(first.events, undefined);
  assert.equal(first.history, undefined);
  assert.equal((await service.raw('/api/health')).status, 401);
  assert.equal((await service.raw('/api/poster?id=' + events[0].id)).status, 401);
  assert.equal((await service.raw('/api/poster?id=' + events[0].id, { cookie: other })).status, 204);
  const health = await getJson(await service.raw('/api/health', { cookie: owner }));
  assert.equal(health.deliveries.find((row) => row.status === 'sent').count, 22);
  assert.deepEqual((await getJson(await service.raw('/api/health', { cookie: other }))).deliveries, []);
  const calendar = await getJson(await service.raw('/api/statistics?month=2025-03&zone=America%2FNew_York', { cookie: owner }));
  assert.equal(calendar.days.length, 31);
  assert.equal(calendar.days[0].day, '2025-03-01');
  assert.equal(calendar.days.at(-1).day, '2025-03-31');
  assert.equal((await service.raw('/api/statistics?month=2025-13&zone=UTC', { cookie: owner })).status, 400);
  assert.equal((await service.raw('/api/statistics?month=2025-03&zone=bad', { cookie: owner })).status, 400);
  const subset = await status('?history=all&platform=Prime+Video&delivery=sent&kind=movies&page=2');
  assert.equal(subset.historyPage.total, 22);
  assert.equal(subset.historyPage.items.length, 2);
  assert.equal(subset.localTotal, 123);
  assert.equal((await status('?history=all&q=L%C3%B4CAL+123')).historyPage.items[0].id, events.at(-1).id);
  assert.equal((await status('?history=all&q=%25')).historyPage.total, 0);
  assert.equal((await status('?history=all&delivery=pending')).historyPage.total, 101);
  assert.equal((await status('?history=all&delivery=sent', other)).historyPage.total, 0);
  assert.equal((await status('?history=all&from=' + Date.UTC(2025, 0, 1) + '&until=' + Date.UTC(2025, 0, 2))).historyPage.total, 1);
  for (const bad of ['from=2&until=1', 'delivery=toString', 'q=' + 'x'.repeat(201), 'from=invalid']) {
    assert.equal((await service.raw('/api/status?history=all&' + bad, { cookie: owner })).status, 400);
  }
  assert.equal(first.historyPage.items.length, 20);
  assert.equal(first.historyPage.items[0].title, 'Local 1');
  assert.equal(first.historyPage.pageCount, 7);
  const sixth = (await status('?history=local&page=6')).historyPage;
  assert.equal(sixth.items[0].title, 'Local 101');
  const last = (await status('?history=local&page=999')).historyPage;
  assert.equal(last.page, 7);
  assert.deepEqual(last.items.map(({ title }) => title), ['Local 121', 'Local 122', 'Local 123']);
  const simkl = (await status('?history=simkl')).historyPage;
  assert.equal(simkl.total, 22);
  assert.equal(simkl.items.every((item) => item.origin === 'streamrr' && item.targets.simkl === 'sent'), true);
  const simklLast = (await status('?history=simkl&page=999')).historyPage;
  assert.equal(simklLast.page, 2);
  assert.deepEqual(simklLast.items.map(({ title }) => title), ['Local 21', 'Local 22']);
  assert.deepEqual((await status('?history=local&page=6', other)).historyPage,
    { source: 'local', page: 1, pageCount: 1, total: 0, items: [] });
  assert.deepEqual((await status('?history=simkl', other)).historyPage.items, []);
  const combined = (await status('?history=all')).historyPage;
  assert.equal(combined.total, 123);
  assert.equal(combined.items.every((item) => item.origin === 'streamrr'), true);
  const combinedLast = (await status('?history=all&page=999')).historyPage;
  assert.equal(combinedLast.page, 7);
  assert.deepEqual(combinedLast.items.map(({ title, targets }) => [title, targets.simkl]),
    [['Local 121', 'pending'], ['Local 122', 'pending'], ['Local 123', 'pending']]);
  assert.deepEqual((await status('?history=all', other)).historyPage.items, []);
  assert.equal((await service.raw('/api/status?history=simkl&page=6')).status, 401);
  for (const query of ['history=unknown', 'history=local&page=0', 'history=local&page=1e2', 'page=2']) {
    assert.equal((await service.raw('/api/status?' + query, { cookie: owner })).status, 400);
  }
});

test('only the authorized local collector can claim a browser-requested Apple TV pairing', async (t) => {
  const service = await fixture(t);
  await service.start();
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  const automatic = await readLocalCollectorKey(service.data, 'owner');
  const { key: manual } = await getJson(await service.raw('/api/collector/key', { cookie, body: {} }), 201);
  const device = 'atv-' + 'f'.repeat(32);
  const agent = randomUUID();
  const poll = (token, result) => service.raw('/api/collector/pairing', { token, body: { agent, devices: [device], result } });
  assert.equal((await poll(manual)).status, 401);
  assert.deepEqual(await getJson(await poll(automatic), 202), {});
  const start = () => service.raw('/api/pairing', { cookie, body: { device, action: 'start' } });
  const status = await getJson(await service.raw('/api/status', { cookie }));
  assert.deepEqual(status.automatic.pairing.devices, [device]);
  assert.equal((await service.raw('/api/pairing', { body: { device, action: 'start' } })).status, 401);
  await getJson(await start());
  const work = await getJson(await poll(automatic), 202);
  assert.equal(work.start, device);
  assert.deepEqual(await getJson(await poll(automatic, { id: work.active, status: 'waiting' }), 202), { active: work.active });
  await getJson(await service.raw('/api/pairing', { cookie, body: { device, action: 'pin', pin: '0123' } }));
  assert.deepEqual(await getJson(await poll(automatic), 202), { active: work.active, pin: '0123' });
  assert.deepEqual(await getJson(await poll(automatic, { id: work.active, status: 'paired' }), 202), {});
  assert.equal((await getJson(await service.raw('/api/status', { cookie }))).automatic.pairing.attempt.status, 'paired');
});

test('OIDC keeps unlinked identities separate and signs linked identities into their local accounts', async (t) => {
  const tls = await mkdtemp(join(tmpdir(), 'streamrr-oidc-'));
  const certFile = join(tls, 'cert.pem');
  const keyFile = join(tls, 'key.pem');
  t.after(() => rm(tls, { recursive: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', keyFile, '-out', certFile,
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const clientId = 'fixture-client';
  const sign = (value) => createSign('RSA-SHA256').update(value).sign(privateKey, 'base64url');
  let issuer;
  let nonce;
  let subject = 'oidc-user';
  const calls = [];
  const oidc = https.createServer({ cert: await readFile(certFile), key: await readFile(keyFile) }, async (req, res) => {
    let data;
    if (req.url === '/.well-known/openid-configuration') {
      data = { issuer, authorization_endpoint: `${issuer}authorize`, token_endpoint: `${issuer}token`, jwks_uri: `${issuer}jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] };
    } else if (req.url === '/jwks') {
      data = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' }] };
    } else if (req.url === '/token') {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push(new URLSearchParams(body));
      const now = Math.floor(Date.now() / 1000);
      const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const parts = [encode({ alg: 'RS256', kid: 'fixture' }), encode({ iss: issuer, sub: subject, aud: clientId,
        preferred_username: 'owner', nonce, iat: now, exp: now + 60 })].join('.');
      data = { token_type: 'Bearer', access_token: 'fixture-token', id_token: `${parts}.${sign(parts)}` };
    } else { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  });
  issuer = `https://127.0.0.1:${await listen(oidc)}/`;
  t.after(() => close(oidc));
  const service = await fixture(t, (base) => ({ STREAMRR_PUBLIC_URL: base, OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId,
    NODE_EXTRA_CA_CERTS: certFile, STREAMRR_ADMIN_USERNAME: 'owner', STREAMRR_ADMIN_PASSWORD: password }));
  await service.start();
  const local = signInCookie(await service.raw('/api/login', { body: { username: 'owner', password } }));
  const begin = async () => {
    const response = await service.raw('/auth/oidc');
    const location = new URL(response.headers.get('Location'));
    const transaction = response.headers.getSetCookie()[0].split(';')[0];
    assert.equal(location.origin, new URL(issuer).origin);
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    nonce = location.searchParams.get('nonce');
    return { transaction, state: location.searchParams.get('state') };
  };
  const first = await begin();
  const wrong = await service.raw('/auth/oidc/callback?state=wrong&code=fixture', { cookie: first.transaction });
  assert.equal(wrong.headers.get('Location'), '/?auth=oidc');
  assert.equal(calls.length, 0);
  const mismatched = await begin();
  nonce = 'wrong-nonce';
  const invalidNonce = await service.raw(`/auth/oidc/callback?state=${mismatched.state}&code=fixture`, { cookie: mismatched.transaction });
  assert.equal(invalidNonce.headers.get('Location'), '/?auth=oidc');
  const next = await begin();
  const callback = `/auth/oidc/callback?state=${next.state}&code=fixture`;
  const result = await service.raw(callback, { cookie: next.transaction });
  assert.equal(result.headers.get('Location'), '/');
  assert.match(calls[1].get('code_verifier'), /^[A-Za-z0-9_-]{43}$/);
  const identity = signInCookie(result);
  await getJson(await service.raw('/api/profile', { cookie: identity,
    body: { username: 'renamed', email: '', gravatar: false, password } }), 403);
  assert.deepEqual((await getJson(await service.raw('/api/me', { cookie: identity }))).user,
    { username: 'owner', provider: 'oidc', admin: false });
  assert.deepEqual((await getJson(await service.raw('/api/status', { cookie: identity }))).events, []);
  const { key } = await getJson(await service.raw('/api/collector/key', { cookie: identity, body: {} }), 201);
  const telemetry = await service.raw('/api/collector/players', { token: key, body: { device: 'oidc-player', playback: { state: 'idle' } } });
  assert.equal(telemetry.status, 202);
  const watch = { id: randomUUID(), title: 'Test episode', platform: 'Prime Video', tmdb: '42', episode: { season: 1, number: 1 },
    watchedAt: '2024-02-04T18:00:00.000Z' };
  await getJson(await service.raw('/api/collector/watches', { token: key, body: { ...watch, owner: 'owner' } }), 201);
  const status = await getJson(await service.raw('/api/status', { cookie: identity }));
  assert.equal(status.automatic.managedCollector, true);
  assert.equal(status.automatic.players[0].entity, 'oidc-player');
  assert.equal(status.events[0].id, watch.id);
  const localStatus = await getJson(await service.raw('/api/status', { cookie: local }));
  assert.equal(localStatus.automatic.managedCollector, false);
  assert.deepEqual(localStatus.automatic.players, []);
  assert.deepEqual(localStatus.events, []);
  assert.equal((await service.raw(callback, { cookie: next.transaction })).headers.get('Location'), '/?auth=oidc');
  assert.equal(calls.length, 2);
  const { key: localKey } = await getJson(await service.raw('/api/collector/key', { cookie: local, body: {} }), 201);
  const localWatch = { ...watch, id: randomUUID() };
  await getJson(await service.raw('/api/collector/watches', { token: localKey, body: localWatch }), 201);

  const startLink = (cookie, suppliedPassword = password, origin) => service.raw('/api/oidc/link', {
    cookie, origin, body: { password: suppliedPassword },
  });
  assert.equal((await startLink()).status, 401);
  assert.equal((await startLink(identity)).status, 403);
  assert.equal((await startLink(local, 'incorrect')).status, 401);
  assert.equal((await startLink(local, password, 'https://other.invalid')).status, 403);
  async function beginLink() {
    const response = await startLink(local);
    const transaction = response.headers.getSetCookie()[0].split(';')[0];
    const location = new URL((await getJson(response)).url);
    assert.equal(location.origin, new URL(issuer).origin);
    assert.equal(location.searchParams.get('prompt'), 'login');
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    nonce = location.searchParams.get('nonce');
    return { transaction, callback: '/auth/oidc/callback?code=fixture&state=' + location.searchParams.get('state') };
  }
  const finishLink = (link, cookie) => service.raw(link.callback, { cookie: [link.transaction, cookie].filter(Boolean).join('; ') });
  const conflict = await beginLink();
  assert.equal((await finishLink(conflict, local)).headers.get('Location'), '/?oidc-link=conflict');
  subject = 'linked-identity';
  const noSession = await beginLink();
  assert.equal((await finishLink(noSession)).headers.get('Location'), '/?oidc-link=failed');
  assert.equal((await finishLink(noSession, local)).headers.get('Location'), '/?auth=oidc');
  const alternate = signInCookie(await service.raw('/api/login', { body: { username: 'owner', password } }));
  const wrongSession = await beginLink();
  assert.equal((await finishLink(wrongSession, alternate)).headers.get('Location'), '/?oidc-link=failed');
  assert.equal((await getJson(await service.raw('/api/profile', { cookie: local }))).oidcLinked, false);

  const binding = await beginLink();
  assert.equal((await finishLink(binding, local)).headers.get('Location'), '/?oidc-link=linked');
  assert.equal((await getJson(await service.raw('/api/profile', { cookie: local }))).oidcLinked, true);
  assert.equal((await startLink(local)).status, 409);

  await service.stop();
  await service.start();
  assert.deepEqual((await getJson(await service.raw('/api/me', { cookie: identity }))).user,
    { username: 'owner', provider: 'oidc', admin: false });
  const linkedSignIn = await begin();
  const linked = signInCookie(await service.raw('/auth/oidc/callback?code=fixture&state=' + linkedSignIn.state, { cookie: linkedSignIn.transaction }));
  assert.deepEqual((await getJson(await service.raw('/api/me', { cookie: linked }))).user,
    { username: 'owner', provider: 'local', admin: true });
  const linkedStatus = await getJson(await service.raw('/api/status', { cookie: linked }));
  assert.deepEqual(linkedStatus.deliverySchedule, localStatus.deliverySchedule);
  assert.equal(linkedStatus.events[0].id, localWatch.id);
  assert.deepEqual((await getJson(await service.raw('/api/users', { cookie: linked }))).users,
    [{ username: 'owner', provider: 'local', admin: true }, { username: 'owner', provider: 'oidc', admin: false }]);
});


test('shutdown saves a late tracker acknowledgment and leaves the next delivery for restart', async (t) => {
  const key = randomBytes(32).toString('base64url');
  const received = [];
  const gate = Promise.withResolvers();
  const tracker = http.createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    received.push(JSON.parse(input).Item.ProviderIds.Tmdb);
    if (received.length === 1) await gate.promise;
    res.writeHead(200).end();
  });
  const url = `http://127.0.0.1:${await listen(tracker)}`;
  t.after(() => { gate.resolve(); return close(tracker); });
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: key }),
    YAMTRACK_URL: url, YAMTRACK_ENV_OWNER: 'owner', YAMTRACK_TOKEN: 'fixture-shutdown-token' }));
  await service.start();
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  const status = () => service.raw('/api/status', { cookie }).then((response) => getJson(response));
  for (const tmdb of ['41', '42']) {
    const body = { id: randomUUID(), platform: 'Netflix', title: 'Fixture', tmdb, watchedAt: new Date().toISOString() };
    await getJson(await service.raw('/api/collector/watches', { token: key, body }), 201);
  }
  await waitFor(async () => received.length === 1);
  const stopping = service.stop();
  await waitFor(async () => service.raw('/health').then(res => !res.ok, () => true));
  gate.resolve();
  assert.deepEqual(await stopping, [0, null]);
  assert.deepEqual(received, ['41']);
  const records = (await readFile(join(service.data, 'logs', 'streamrr.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).event);
  assert.ok(records.indexOf('service.stopping') >= 0);
  assert.ok(records.indexOf('tracker.delivery_completed') > records.indexOf('service.stopping'));
  assert.equal(records.at(-1), 'service.stopped');
  await service.start();
  await waitFor(async () => (await status()).events.every(item => item.targets.yamtrack === 'sent'));
  assert.deepEqual(received, ['41', '42']);
  assert.deepEqual(await service.stop('SIGINT'), [0, null]);
});

test('a stalled webhook cannot hold shutdown indefinitely or be replayed after restart', { timeout: 16000 }, async (t) => {
  const key = randomBytes(32).toString('base64url');
  let requests = 0;
  const tracker = http.createServer((req) => {
    req.resume();
    requests++;
  });
  const url = `http://127.0.0.1:${await listen(tracker)}`;
  t.after(() => { tracker.closeAllConnections(); return close(tracker); });
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: key }),
    YAMTRACK_URL: url, YAMTRACK_ENV_OWNER: 'owner', YAMTRACK_TOKEN: 'fixture-stalled-token' }));
  await service.start();
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  const body = { id: randomUUID(), platform: 'Netflix', title: 'Fixture', tmdb: '45', watchedAt: new Date().toISOString() };
  await getJson(await service.raw('/api/collector/watches', { token: key, body }), 201);
  await waitFor(async () => requests === 1);
  const started = performance.now();
  assert.deepEqual(await service.stop(), [1, null]);
  assert.ok(performance.now() - started < 10000);
  const journal = await readFile(join(service.data, 'logs', 'streamrr.jsonl'), 'utf8');
  assert.match(journal, /"event":"service.shutdown_timeout"/);
  await service.start();
  const status = await getJson(await service.raw('/api/status', { cookie }));
  assert.equal(status.events[0].targets.yamtrack, 'uncertain');
  assert.equal(requests, 1);
});

test('Yamtrack receives unattended writes and ambiguous responses are not retried', async (t) => {
  const key = randomBytes(32).toString('base64url');
  const yamtrackToken = 'yamtrack-fixture-token-long';
  const received = [];
  const yam = http.createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    received.push({ path: req.url, body: JSON.parse(input) });
    res.writeHead(received.length === 1 ? 200 : 503).end();
  });
  const url = `http://127.0.0.1:${await listen(yam)}`;
  t.after(() => close(yam));
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: key }),
    YAMTRACK_URL: url, YAMTRACK_ENV_OWNER: 'owner', YAMTRACK_TOKEN: yamtrackToken }));
  await service.start();
  let cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  const call = async (path, body) => getJson(await service.raw(path, { cookie, body }));
  assert.equal((await call('/api/status')).yamtrack, true);
  const first = { id: randomUUID(), title: 'Test episode', platform: 'Netflix', episode: { season: 2, number: 4 },
    tmdb: '42', watchedAt: '2024-02-04T18:00:00.000Z' };
  const second = { ...first, id: randomUUID(), episode: undefined, tmdb: '43' };
  for (const body of [first, second]) await getJson(await service.raw('/api/collector/watches', { token: key, body }), 201);
  await waitFor(async () => (await call('/api/status')).events[0].targets.yamtrack === 'uncertain');
  assert.deepEqual((await call('/api/status')).events[0].deliveryIssues, { yamtrack: 'unavailable' });
  assert.equal(received[0].path, `/webhook/jellyfin/${yamtrackToken}`);
  assert.deepEqual(received[0].body.Series.ProviderIds, { Tmdb: '42' });
  assert.equal(received[0].body.Item.IndexNumber, 4);
  assert.equal((await call('/api/status')).events[1].targets.yamtrack, 'sent');
  await call('/api/retry', { id: second.id });
  await service.stop();
  await service.start();
  cookie = signInCookie(await service.raw('/api/login', { body: { username: 'owner', password } }));
  assert.equal((await call('/api/status')).events[0].targets.yamtrack, 'uncertain');
  const page = await call('/api/status?history=all&page=1');
  assert.deepEqual(page.historyPage.items.find(({ id }) => id === second.id).deliveryIssues, { yamtrack: 'unavailable' });
  assert.equal(received.length, 2);
});

test('Floppy and Yamtrack retry explicit rate limits independently after restart', async (t) => {
  const key = randomBytes(32).toString('base64url');
  const yamtrackToken = 'yamtrack-throttle-token-long';
  const replies = { floppy: [], yamtrack: [] };
  const tracker = http.createServer((req, res) => {
    const target = req.url === '/api/v1/scrobble/' ? 'floppy' : 'yamtrack';
    if (target === 'yamtrack') assert.equal(req.url, `/webhook/jellyfin/${yamtrackToken}`);
    req.resume();
    const attempts = replies[target];
    attempts.push({ at: Date.now(), idempotency: req.headers['idempotency-key'] });
    if (attempts.length === 1) {
      res.writeHead(429, { 'Retry-After': target === 'floppy' ? '2' : '3' }).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"detail":"accepted"}');
  });
  const url = `http://127.0.0.1:${await listen(tracker)}`;
  t.after(() => close(tracker));
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: key }),
    FLOPPY_URL: url, FLOPPY_ENV_OWNER: 'owner', FLOPPY_API_KEY: 'test-floppy-key',
    YAMTRACK_URL: url, YAMTRACK_ENV_OWNER: 'owner', YAMTRACK_TOKEN: yamtrackToken }));
  await service.start();
  const credentials = { body: { username: 'owner', password } };
  let cookie = signInCookie(await service.raw('/api/setup', credentials));
  const call = async (path, body) => getJson(await service.raw(path, { cookie, body }));
  const watch = { id: randomUUID(), title: 'Test episode', platform: 'Netflix', episode: { season: 2, number: 4 },
    tmdb: '42', watchedAt: '2024-02-04T18:00:00.000Z' };
  await getJson(await service.raw('/api/collector/watches', { token: key, body: watch }), 201);
  await waitFor(async () => {
    const issues = (await call('/api/status')).events[0].deliveryIssues;
    return issues?.floppy === 'rate-limited' && issues?.yamtrack === 'rate-limited';
  });
  const delayed = await call('/api/status');
  assert.deepEqual(delayed.events[0].targets, { floppy: 'pending', yamtrack: 'pending' });
  assert.deepEqual(delayed.events[0].deliveryIssues, { floppy: 'rate-limited', yamtrack: 'rate-limited' });
  assert.deepEqual(delayed.deliverySchedule.simkl, { connected: false });
  assert.equal(delayed.deliverySchedule.floppy.connected, true);
  assert.ok(Date.parse(delayed.deliverySchedule.floppy.retryAt) >= replies.floppy[0].at + 2000);
  assert.equal(delayed.deliverySchedule.yamtrack.connected, true);
  assert.ok(Date.parse(delayed.deliverySchedule.yamtrack.retryAt) >= replies.yamtrack[0].at + 3000);
  assert.doesNotMatch(JSON.stringify(delayed.deliverySchedule), /test-floppy-key|yamtrack-throttle-token-long/);
  await service.stop();
  await service.start();
  cookie = signInCookie(await service.raw('/api/login', credentials));
  await waitFor(async () => (await call('/api/status')).events[0].targets.yamtrack === 'sent');
  const delivered = await call('/api/status');
  assert.deepEqual(delivered.events[0].targets, { floppy: 'sent', yamtrack: 'sent' });
  assert.deepEqual(delivered.events[0].deliveryIssues, {});
  assert.deepEqual(delivered.deliverySchedule.floppy, { connected: true });
  assert.deepEqual(delivered.deliverySchedule.yamtrack, { connected: true });
  assert.deepEqual(replies.floppy.map(({ idempotency }) => idempotency), [watch.id, watch.id]);
  assert.equal(replies.yamtrack.length, 2);
  assert.ok(replies.floppy[1].at - replies.floppy[0].at >= 2000);
  assert.ok(replies.yamtrack[1].at - replies.yamtrack[0].at >= 3000);
  assert.ok(replies.floppy[1].at < replies.yamtrack[1].at);
});

test('Yamtrack settings keep tokens and unattended delivery isolated per account', async (t) => {
  const ownerKey = 'collector-yamtrack-owner-0123456789';
  const otherKey = 'collector-yamtrack-other-0123456789';
  const ownerToken = 'owner-yamtrack-webhook-token';
  const otherToken = 'other-yamtrack-webhook-token';
  const received = [];
  const yam = http.createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    received.push([req.url, JSON.parse(input).Series.ProviderIds.Tmdb]);
    res.writeHead(200).end();
  });
  const url = `http://127.0.0.1:${await listen(yam)}`;
  t.after(() => close(yam));
  const service = await fixture(t, () => ({ YAMTRACK_ALLOWED_URLS: `${url}/, ${url}`,
    STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: ownerKey, other: otherKey }) }));
  await service.start();
  assert.equal((await service.raw('/api/yamtrack', { body: { url, token: ownerToken } })).status, 401);
  const credentials = (username) => ({ body: { username, password } });
  let owner = signInCookie(await service.raw('/api/setup', credentials('owner')));
  await getJson(await service.raw('/api/users', { cookie: owner, ...credentials('other') }));
  let other = signInCookie(await service.raw('/api/login', credentials('other')));
  const settings = async (cookie, body, code) => getJson(await service.raw('/api/yamtrack', { cookie, body }), code);
  const status = async (cookie) => getJson(await service.raw('/api/status', { cookie }));
  const watch = async (token, tmdb) => getJson(await service.raw('/api/collector/watches', { token, body: {
    id: randomUUID(), title: 'Test series', platform: 'Prime Video', episode: { season: 1, number: 1 },
    tmdb, watchedAt: '2024-02-04T18:00:00.000Z',
  } }), 201);
  await watch(ownerKey, '41');
  assert.deepEqual((await status(owner)).events[0].targets, {});
  await settings(owner, { url: 'http://unlisted.invalid', token: ownerToken }, 400);
  await settings(owner, { url, token: 'a short token' }, 400);
  assert.deepEqual(received, []);
  const configured = await settings(owner, { url, token: ownerToken });
  assert.deepEqual(configured.yamtrackUrls, [url]);
  assert.equal(configured.yamtrackUrl, url);
  assert.doesNotMatch(JSON.stringify(configured), new RegExp(ownerToken));
  assert.equal((await status(other)).yamtrack, false);
  await watch(ownerKey, '42');
  await waitFor(async () => (await status(owner)).events[0].targets.yamtrack === 'sent');
  assert.deepEqual((await status(owner)).events[1].targets, {});
  await settings(other, { url, token: otherToken });
  await watch(otherKey, '43');
  await waitFor(async () => (await status(other)).events[0].targets.yamtrack === 'sent');
  assert.deepEqual(received, [[`/webhook/jellyfin/${ownerToken}`, '42'], [`/webhook/jellyfin/${otherToken}`, '43']]);
  await settings(owner, { disconnect: true });
  await service.stop();
  await service.start();
  owner = signInCookie(await service.raw('/api/login', credentials('owner')));
  other = signInCookie(await service.raw('/api/login', credentials('other')));
  assert.equal((await status(owner)).yamtrack, false);
  assert.equal((await status(other)).yamtrack, true);
  await watch(ownerKey, '44');
  assert.deepEqual((await status(owner)).events[0].targets, {});
  assert.equal(received.length, 2);
});

test('history edits are account scoped, reject stale revisions and survive collector retries', async (t) => {
  const key = randomBytes(32).toString('base64url');
  const service = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: key }) }));
  await service.start();
  const cookie = signInCookie(await service.raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await service.raw('/api/users', { cookie, body: { username: 'other', password } }));
  const other = signInCookie(await service.raw('/api/login', { body: { username: 'other', password } }));
  const watch = { id: randomUUID(), title: 'Film', tmdb: '45', platform: 'Netflix', watchedAt: new Date().toISOString() };
  const submit = () => service.raw('/api/collector/watches', { token: key, body: watch });
  const list = async () => (await getJson(await service.raw('/api/status', { cookie }))).events;
  await getJson(await submit(), 201);
  const [{ id, revision }] = await list();
  const body = { action: 'correct', id, revision, kind: 'episode', title: 'Series', episode: { season: 2, number: 5 } };
  assert.equal((await service.raw('/api/history', { body })).status, 401);
  assert.equal((await service.raw('/api/history', { cookie: other, body })).status, 404);
  assert.equal((await service.raw('/api/history', { cookie, body: { ...body, episode: null } })).status, 400);
  await getJson(await service.raw('/api/history', { cookie, body }));
  assert.equal((await service.raw('/api/history', { cookie, body: { ...body, action: 'delete' } })).status, 409);
  await getJson(await submit());
  const [corrected] = await list();
  assert.deepEqual(corrected.episode, body.episode);
  assert.deepEqual(corrected.ids, {});
  assert.deepEqual(corrected.targets, {});
  assert.equal(corrected.watchedAt, watch.watchedAt);
  await getJson(await service.raw('/api/history', { cookie, body: { action: 'delete', id, revision: corrected.revision } }));
  await service.stop();
  await service.start();
  await getJson(await submit());
  assert.deepEqual(await list(), []);
  assert.equal((await getJson(await service.raw('/api/statistics', { cookie }))).total, 0);
});

test('installation assets are public while subscriptions and series progress require a session', async (t) => {
  const service = await fixture(t);
  await service.start();
  const response = await service.raw('/manifest.webmanifest');
  assert.match(response.headers.get('content-type'), /application\/manifest\+json/);
  const manifest = await response.json();
  for (const icon of manifest.icons) {
    const bytes = Buffer.from(await (await service.raw(icon.src)).arrayBuffer());
    assert.equal(bytes.readUInt32BE(16) + 'x' + bytes.readUInt32BE(20), icon.sizes);
  }
  assert.equal((await service.raw('/sw.js')).status, 200);
  assert.equal((await service.raw('/offline.html')).status, 200);
  assert.equal((await service.raw('/api/statistics/series')).status, 401);
  assert.equal((await service.raw('/api/push', { body: { action: 'status' } })).status, 401);
});

test('dashboard, private playback windows and annual history are scoped to one account across restarts', async (t) => {
  const token = randomBytes(32).toString('hex');
  const metrics = randomBytes(32).toString('hex');
  const service = await fixture(t, () => ({
    STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: token }), SCROBLRR_METRICS_TOKEN: metrics,
  }));
  const { start, stop, raw } = service;
  await start();
  const setup = signInCookie(await raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await raw('/api/users', { cookie: setup, body: { username: 'other', password } }));
  const login = async (username) => signInCookie(await raw('/api/login', { body: { username, password } }));
  let cookie = await login('owner');
  const post = async (path, body, status) => getJson(await raw(path, { cookie, body }), status);
  const dashboard = { order: ['readers', 'playing', 'sync', 'history'], hidden: ['sync'] };
  await post('/api/dashboard', { ...dashboard, hidden: dashboard.order }, 400);
  await post('/api/dashboard', { order: [...dashboard.order.slice(1), 'sync'], hidden: [] }, 400);
  await post('/api/dashboard', dashboard);
  await post('/api/notifications', { identificationAlerts: true });
  await post('/api/private', { minutes: -1 }, 400);
  const { privateUntil } = await post('/api/private', { minutes: 15 });
  assert.ok(privateUntil > Date.now());
  const body = { id: randomUUID(), title: 'Private fixture', platform: 'Netflix', tmdb: '42', watchedAt: new Date().toISOString() };
  const submit = async (watch, code = 200) => getJson(await raw('/api/collector/watches', { token, body: watch }), code);
  assert.deepEqual(await submit(body), { saved: false });
  await stop();
  await start();
  cookie = await login('owner');
  const state = await getJson(await raw('/api/status', { cookie }));
  assert.equal(state.privateUntil, privateUntil);
  assert.deepEqual(state.dashboard, dashboard);
  assert.equal(state.identificationAlerts, true);
  assert.deepEqual(state.automatic.waiting, { items: [], count: 0, blocked: 0 });
  // A pre-window watch can reach the server late. The timestamp determines privacy.
  const watch = { ...body, id: randomUUID(), title: 'Public fixture', watchedAt: '2021-01-02T12:34:56Z' };
  assert.equal((await submit(watch, 201)).saved, true);
  assert.equal((await post('/api/private', { minutes: 0 })).privateUntil, 0);
  assert.equal((await submit(body)).saved, false);
  assert.equal((await submit(watch)).saved, false);
  const other = await login('other');
  const separate = await getJson(await raw('/api/status', { cookie: other }));
  assert.deepEqual(separate.dashboard.hidden, []);
  assert.equal(separate.identificationAlerts, false);
  assert.equal(separate.privateUntil, 0);
  const details = '/api/media?id=' + watch.id;
  assert.equal((await raw(details)).status, 401);
  assert.equal((await raw(details, { cookie: other })).status, 404);
  const year = '/api/statistics/year?year=2021&zone=UTC';
  assert.equal((await raw(year)).status, 401);
  assert.equal((await getJson(await raw(year, { cookie: other }))).total, 0);
  assert.equal((await raw('/api/statistics/year?year=2021', { cookie })).status, 400);
  assert.equal((await raw('/metrics', { cookie })).status, 401);
  assert.equal((await raw('/metrics', { token })).status, 401);
  const output = await raw('/metrics', { token: metrics });
  assert.equal(output.status, 200);
  assert.match(output.headers.get('content-type'), /text\/plain/);
  const text = await output.text();
  assert.match(text, /scroblrr_watches_total 1\n/);
  assert.doesNotMatch(text, /owner|fixture|Netflix/);
});

test('dashboard streams invalidate only the owning account and the diagnostic excludes personal data', { timeout: 15000 }, async (t) => {
  const token = 'library-test-' + 'b'.repeat(32);
  const { start, raw } = await fixture(t, () => ({ STREAMRR_COLLECTOR_TOKENS: JSON.stringify({ owner: token }) }));
  await start();
  for (const route of ['events', 'library', 'series', 'activity', 'diagnostic']) {
    assert.equal((await raw('/api/' + route)).status, 401);
  }
  const cookie = signInCookie(await raw('/api/setup', { body: { username: 'owner', password } }));
  await getJson(await raw('/api/users', { cookie, body: { username: 'viewer', password } }));
  const viewer = signInCookie(await raw('/api/login', { body: { username: 'viewer', password } }));
  const account = (await raw('/api/me', { cookie })).headers.get('x-scroblrr-account');
  assert.ok(account);
  assert.equal((await raw('/api/status', { cookie, account })).status, 200);
  assert.equal((await raw('/api/status', { cookie: viewer, account })).status, 401);
  assert.equal((await raw('/api/private', { cookie: viewer, account, body: { minutes: 15 } })).status, 401);
  assert.equal((await getJson(await raw('/api/status', { cookie: viewer }))).privateUntil, 0);
  const listen = async (session) => {
    const response = await raw('/api/events', { cookie: session });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    t.after(() => reader.cancel());
    assert.match((await reader.read()).value, /data: ready/);
    return reader;
  };
  const stream = await listen(cookie);
  const other = await listen(viewer);
  const otherRead = other.read();
  const id = randomUUID();
  const body = { id, platform: 'Netflix', title: 'Rêve de test', tmdb: '42', watchedAt: new Date().toISOString() };
  assert.equal((await raw('/api/collector/watches', { token, body })).status, 201);
  assert.equal((await stream.read()).value.trim(), 'data: changed');
  assert.equal(await Promise.race([otherRead.then(() => 'data'), delay(450, 'quiet')]), 'quiet');
  const results = await getJson(await raw('/api/library?q=reve', { cookie }));
  assert.equal(results.items[0].id, id);
  assert.equal((await getJson(await raw('/api/library', { cookie: viewer }))).total, 0);
  assert.equal((await raw('/api/library?page=1.5', { cookie })).status, 400);
  assert.equal((await raw('/api/library?repeats=yes', { cookie })).status, 400);
  assert.deepEqual((await getJson(await raw('/api/activity', { cookie: viewer }))).sessions, []);
  assert.deepEqual((await getJson(await raw('/api/series', { cookie: viewer }))).upcoming, []);
  const report = await raw('/api/diagnostic', { cookie: viewer });
  assert.match(report.headers.get('content-disposition'), /attachment/);
  const summary = await getJson(report);
  assert.equal(summary.backup, undefined);
  for (const value of [id, token, body.title, 'owner', 'viewer']) assert.ok(!JSON.stringify(summary).includes(value));
  await getJson(await raw('/api/logout', { cookie, body: {} }));
  assert.equal((await stream.read()).done, true);
  await other.cancel();
});

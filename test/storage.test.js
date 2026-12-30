import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { createSnapshot, priorWatches, recentExits, restoreSnapshot, snapshots, startBackups } from '../backup.js';
import { DatabaseSync } from 'node:sqlite';
import { openCredentialKey } from '../credentials.js';
import { readObservedTimes } from '../history.js';
import { CatalogRateLimitError } from '../catalog.js';
import { openPlaybackMonitor } from '../playback.js';
import { openWorkspace } from '../workspace.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-storage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const accountId = randomUUID();
  const data = join(root, 'data');
  const backups = join(root, 'backups');
  const file = join(data, 'users', accountId, 'state.json');
  await mkdir(join(data, 'users', accountId), { recursive: true });
  const credentialKey = await openCredentialKey(data, { directory: join(root, 'keys') });
  const options = { floppyUrls: [], credentialKey, accountId };
  return { root, data, backups, file, options, open: () => openWorkspace(file, options) };
}

const movie = () => ({ id: randomUUID(), title: 'Private fixture', watchedAt: new Date().toISOString(),
  tmdb: '123', platform: 'Netflix', observedSeconds: 3600 });

test('upgrade recovers strong recent exits once from the journal and authenticated playback snapshots', async (t) => {
  const { data, backups, options, open } = await fixture(t);
  const { credentialKey: key, accountId: owner } = options;
  const file = join(data, 'playback.json');
  const device = 'apple-tv';
  const entity = `push:${owner}:${device}`;
  const now = Date.now();
  const day = 86400000;
  const episode = { season: 2, number: 4 };
  const paused = { owner, device, id: randomUUID(), at: now - 600000, platform: 'Disney+', title: 'Example',
    episode, duration: 1371, position: 1280, observed: 1273, reason: 'paused' };
  const anime = { owner, device, id: randomUUID(), at: now - 3 * day, platform: 'Crunchyroll', title: 'Unique episode title',
    duration: 1397, position: 1389, observed: 1240, reason: 'terminal_without_end_evidence' };
  const players = { [entity]: { owner, session: { id: paused.id, media: { title: paused.title, platform: paused.platform,
    episode, episodeTitle: 'Translated title', duration: paused.duration } }, lastOutcome: { watchId: paused.id, outcome: 'paused' } } };
  const save = (missed) => writeFile(file, JSON.stringify({ players, missed, pending: [] }));
  await save([anime, { ...anime, id: randomUUID(), owner: randomUUID() }, { ...anime, id: randomUUID(), at: now - 8 * day }]);
  await createSnapshot(data, backups, key);
  const logs = [];
  const archivedExits = (since) => recentExits(backups, key, since, { log: (...args) => logs.push(args) });
  assert.deepEqual(await recentExits(backups, randomBytes(32), 0, { log: (...args) => logs.push(args) }), []);
  assert.equal(logs[0][1], 'backup.playback_unavailable');
  const otherAccount = { ...anime, owner: randomUUID() };
  await save([paused, otherAccount, { ...paused, id: randomUUID(), observed: 0 }, { ...paused, id: randomUUID(), position: 0 },
    { ...paused, id: randomUUID(), reason: 'continuity_window_elapsed' }, { ...paused, id: randomUUID(), at: now + day }]);
  await createSnapshot(data, backups, key);
  const ws = await open();
  const calls = [];
  const monitor = { file, clock: () => now, archivedExits, findOwner: (id) => id === owner && { id },
    crunchyrollPreview: { lookup: ({ episodeTitle }) => episodeTitle === anime.title && { title: 'Series', episode } },
    resolve: async (media) => media.episode && { tmdb: media.platform === 'Disney+' ? '1' : '2' },
    record: async (account, event, allow) => {
      assert.equal(account.id, owner);
      calls.push(event.id);
      return ws.recordPlayback(event, allow);
    } };
  // Simulate a restart between durable queueing and the first workspace write.
  await openPlaybackMonitor(monitor);
  const queued = JSON.parse(await readFile(file));
  assert.deepEqual(queued.pending.map((item) => item.id), [paused.id, anime.id]);
  assert.deepEqual(queued.missed.find((item) => item.id === anime.id), otherAccount);
  assert.equal(queued.players[entity].session.qualified, true);
  assert.equal(queued.players[entity].lastOutcome.outcome, 'confirmed');
  const player = await openPlaybackMonitor(monitor);
  await player.tick();
  const watches = ws.status().events;
  assert.equal(watches.length, 2);
  for (const exit of [paused, anime]) {
    const event = watches.find(({ id }) => id === exit.id);
    assert.ok(event.recovered);
    assert.deepEqual(event.episode, episode);
    assert.equal(event.watchedAt, new Date(exit.at).toISOString());
    assert.ok(event.ids.tmdb);
  }
  const count = calls.length;
  await (await openPlaybackMonitor(monitor)).tick();
  assert.equal(calls.length, count);
});

test('encrypted snapshots restore an isolated database, retain only recent backups and reject damage', async (t) => {
  const { root, data, backups, file, options, open } = await fixture(t);
  const key = options.credentialKey;
  const ws = await open();
  const item = movie();
  await ws.recordPlayback(item);
  await writeFile(join(data, 'sessions.json'), '{}');
  await writeFile(join(data, 'accounts.json'), JSON.stringify([{ id: options.accountId }]));
  const pairing = join(data, 'lan', options.accountId);
  await mkdir(pairing, { recursive: true });
  await writeFile(join(data, 'lan', 'owner.json'), JSON.stringify(options.accountId));
  await writeFile(join(pairing, 'appletv.json'), '{"paired":true}');
  await writeFile(join(pairing, 'appletv.host'), '192.0.2.1');
  await writeFile(join(pairing, 'other.json'), '{}');
  const snapshot = () => createSnapshot(data, backups, key, 2);
  const first = await snapshot();
  const second = await snapshot();
  await ws.recordPlayback(movie());
  const third = await snapshot();
  assert.deepEqual(await snapshots(backups), [third, second]);
  assert.ok(!(await snapshots(backups)).includes(first));
  const source = join(backups, second);
  const target = join(root, 'restore');
  const { manifest } = JSON.parse(await readFile(join(source, 'manifest.json')));
  assert.ok(!manifest.files.some((f) => /sessions|credentials\.key/.test(f.name)));
  const index = manifest.files.findIndex((f) => f.name.endsWith('.sqlite'));
  const encrypted = join(source, String(index));
  assert.equal((await readFile(encrypted)).includes(item.title), false);
  await assert.rejects(restoreSnapshot(source, target, randomBytes(32)), /authentication/);
  await restoreSnapshot(source, target, key);
  await assert.rejects(restoreSnapshot(source, target, key), /new destination/);
  const restoredPairing = join(target, 'lan', options.accountId);
  assert.equal(await readFile(join(restoredPairing, 'appletv.host'), 'utf8'), '192.0.2.1');
  assert.equal(await readFile(join(restoredPairing, 'appletv.json'), 'utf8'), '{"paired":true}');
  assert.equal(JSON.parse(await readFile(join(target, 'lan', 'owner.json'))), options.accountId);
  await assert.rejects(readFile(join(restoredPairing, 'other.json')), { code: 'ENOENT' });
  const restored = await openWorkspace(file.replace(data, target), options);
  assert.deepEqual(restored.status().events.map((event) => event.id), [item.id]);
  assert.equal(restored.statistics().seconds, 3600);
  assert.equal(ws.statistics().total, 2);
  await writeFile(encrypted, 'damaged');
  await assert.rejects(restoreSnapshot(source, join(root, 'broken'), key));
  await assert.rejects(readFile(join(root, 'broken', 'accounts.json')), { code: 'ENOENT' });
});

test('scheduled recovery drills validate startup and new snapshots offline before retention', async (t) => {
  const { root, data, backups, options, open } = await fixture(t);
  const scratch = join(root, 'scratch');
  await mkdir(scratch);
  const env = process.env;
  process.env = { ...env, TMPDIR: scratch, SCROBLRR_BACKUP_DIR: backups,
    SCROBLRR_BACKUP_HOURS: '2', SCROBLRR_BACKUP_KEEP: '1' };
  t.after(() => { process.env = env; });
  const ws = await open();
  await ws.recordPlayback(movie());
  const first = await createSnapshot(data, backups, options.credentialKey);
  const accounts = join(data, 'accounts.json');
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const logs = [];
  const control = new AbortController();
  t.after(() => control.abort());
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Number(first.split('-')[1]) + 1000 });
  const status = startBackups(data, options.credentialKey, { log: (...args) => logs.push(args) }, control.signal);
  await t.waitFor(() => assert.equal(status().status, 'verified'));
  assert.deepEqual(await snapshots(backups), [first]);
  assert.deepEqual(await readdir(scratch), []);
  await writeFile(accounts, 'invalid private data');
  t.mock.timers.tick(2 * 3600000);
  await t.waitFor(() => assert.equal(status().status, 'failed'));
  assert.deepEqual(await readdir(backups), [first]);
  assert.deepEqual(await readdir(scratch), []);
  await writeFile(accounts, '{}');
  t.mock.timers.tick(3600000);
  await t.waitFor(() => assert.equal(status().status, 'verified'));
  const remaining = await snapshots(backups);
  assert.equal(remaining.length, 1);
  assert.notEqual(remaining[0], first);
  assert.deepEqual(await readdir(scratch), []);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(logs.map((entry) => entry[1]), ['backup.restore_verified', 'backup.failed',
    'backup.completed', 'backup.restore_verified']);
  assert.doesNotMatch(JSON.stringify(logs), /private data|Private fixture/);
});

test('legacy history migration rolls back duplicates and resumes after an interrupted marker update', async (t) => {
  const { open, file } = await fixture(t);
  const row = { ...movie(), targets: {} };
  const duplicate = JSON.stringify({ events: [row, row] });
  await writeFile(file, duplicate);
  await assert.rejects(open(), /UNIQUE/);
  assert.equal(await readFile(file, 'utf8'), duplicate);
  const original = JSON.stringify({ events: [row] });
  await writeFile(file, original);
  await open();
  await writeFile(file, JSON.stringify({ events: [{ ...row, platform: 'Prime Video' }] }));
  await assert.rejects(open(), /Conflicting history/);
  await writeFile(file, original);
  const ws = await open();
  assert.equal(ws.statistics().total, 1);
  assert.equal(JSON.parse(await readFile(file)).events, undefined);
  await rename(file + '.sqlite', file + '.moved');
  await assert.rejects(open(), { code: 'ENOENT' });
  assert.equal(ws.status().events[0].id, row.id);
});

test('statistics group completed watches across pages and only use attributable observed time', async (t) => {
  const { data, options, file } = await fixture(t);
  const events = Array.from({ length: 25 }, () => ({ ...movie(), observedSeconds: undefined, targets: {},
    title: 'Series', episode: { season: 1, number: 2 }, type: 'tv' }));
  await writeFile(file, JSON.stringify({ events }));
  await mkdir(join(data, 'logs'));
  const signal = { event: 'playback.snapshot', completed: true, previousWatchId: events[0].id,
    accountId: options.accountId, previousObserved: 1300 };
  await writeFile(join(data, 'logs', 'streamrr.jsonl.2'), [signal, { ...signal, accountId: 'other', previousObserved: 1400 },
    { ...signal, previousWatchId: events[1].id, completed: false }].map((e) => JSON.stringify(e)).join('\n'));
  const ws = await openWorkspace(file, { ...options, observations: () => readObservedTimes(data) });
  assert.equal(ws.statistics().seconds, 1300);
  const film = { ...movie(), platform: 'Apple TV' };
  await ws.recordPlayback(film);
  await ws.recordPlayback(film);
  const stats = ws.statistics();
  assert.deepEqual([stats.total, stats.measured, stats.episodes, stats.movies, stats.seconds], [26, 2, 25, 1, 4900]);
  assert.deepEqual(stats.platforms.map((p) => [p.name, p.count]), [['Netflix', 25], ['Apple TV', 1]]);
  assert.equal(stats.series[0].count, 25);
  assert.equal(stats.series[0].seconds, 1300);
});

test('reader alerts survive restart, ignore idle players and clear on recovery without duplicate email', async (t) => {
  const { data, open, options } = await fixture(t);
  let now = Date.now();
  const user = { id: options.accountId };
  const monitor = await openPlaybackMonitor({ file: join(data, 'playback.json'), clock: () => now });
  const send = (device, state) => monitor.ingest(user, { device, observedAt: now, playback: { state, attributes: {
    app_name: 'Netflix', media_title: 'Fixture', media_duration: 2000, media_position: 5, media_content_type: 'movie',
  } } });
  await send('screen', 'playing');
  await send('idle', 'idle');
  let ws = await open();
  await ws.route('/api/notifications', { enabled: true });
  now += 59999;
  assert.deepEqual(monitor.interruptedReaders(user), []);
  now++;
  assert.deepEqual(monitor.interruptedReaders({ id: 'other' }), []);
  assert.equal(await ws.refreshAlerts(monitor.interruptedReaders(user)), true);
  ws = await open();
  assert.equal(await ws.refreshAlerts(monitor.interruptedReaders(user)), false);
  assert.deepEqual(ws.status().alerts.map((a) => a.reader), ['screen']);
  await send('screen', 'paused');
  await ws.refreshAlerts(monitor.interruptedReaders(user));
  assert.ok(ws.status().alerts[0].closedAt);
});

test('failed deliveries alert the owning account and resolve after successful retry', async (t) => {
  const { options, file } = await fixture(t);
  const url = 'https://tracker.invalid';
  let fail = true;
  t.mock.method(globalThis, 'fetch', async () => fail ? new Response(null, { status: 400 }) : Response.json({ detail: 'accepted' }));
  const ws = await openWorkspace(file, { ...options, floppyUrls: [url], envFloppy: { url, key: 'fixture' } });
  const item = movie();
  await ws.recordPlayback(item);
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.floppy, 'failed'));
  assert.equal(await ws.refreshAlerts([]), false);
  assert.equal(ws.status().alerts[0].tracker, 'floppy');
  assert.equal(JSON.stringify(ws.status().alerts).includes(item.title), false);
  fail = false;
  await ws.route('/api/retry', { id: item.id });
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.floppy, 'sent'));
  await ws.refreshAlerts([]);
  assert.ok(ws.status().alerts[0].closedAt);
});

test('monthly time uses local boundaries and series completion requires each distinct episode', async (t) => {
  const { file, options } = await fixture(t);
  const catalog = { resolver() {}, seriesRun: async () => ({ status: 'ended', episodes: ['1:1', '1:2'] }) };
  const ws = await openWorkspace(file, { ...options, catalog });
  const add = (number, date, observedSeconds) => ws.recordPlayback({ ...movie(), watchedAt: date,
    observedSeconds, episode: { season: 1, number } });
  await add(1, '2025-03-01T04:30:00Z', 600);
  await add(1, '2025-03-01T05:30:00Z', 450);
  assert.equal((await ws.seriesProgress(0)).items[0].status, 'incomplete');
  await add(2, '2025-04-01T03:30:00Z', undefined);
  const { days, monthly } = ws.calendar('2025-03', 'America/New_York');
  assert.equal(days.length, 2);
  assert.deepEqual(monthly, { measured: 1, previousMeasured: 1, previousSeconds: 600, seconds: 450,
    platforms: [{ name: 'Netflix', count: 2, seconds: 450, periods: [1, 0, 0, 1] }] });
  assert.equal((await ws.seriesProgress(0)).items[0].status, 'complete');
  catalog.seriesRun = async () => ({ status: 'running' });
  assert.equal((await ws.seriesProgress(0)).items[0].status, 'running');
  catalog.seriesRun = async () => { throw new Error('offline'); };
  assert.equal((await ws.seriesProgress(0)).items[0].status, 'unavailable');
});

test('push subscriptions are encrypted and scoped, alert once, and prune expired devices', async (t) => {
  const { open, options, file } = await fixture(t);
  const sent = [];
  options.sendPush = async (subscription, payload, config) => {
    const details = generateRequestDetails(subscription, payload, config);
    sent.push({ payload, encrypted: details.body.length > payload.length });
    if (subscription.endpoint.endsWith('/expired')) throw Object.assign(new Error(), { statusCode: 410 });
  };
  const ws = await open();
  const route = (body) => ws.route('/api/push', body);
  const { publicKey } = await route({ action: 'status' });
  const keys = { auth: randomBytes(16).toString('base64url'), p256dh: generateVAPIDKeys().publicKey };
  const subscribe = (endpoint, key = publicKey) => route({ publicKey: key, action: 'subscribe', subscription: { endpoint, keys } });
  const endpoint = 'https://web.push.apple.com/fixture';
  const expired = 'https://fcm.googleapis.com/fcm/send/expired';
  for (const url of ['http://127.0.0.1/', 'https://web.push.apple.com.invalid/test', 'https://web.push.apple.com:8080/a']) {
    await assert.rejects(subscribe(url), { status: 400 });
  }
  await assert.rejects(subscribe(endpoint, 'other-account'), { status: 409 });
  await subscribe(endpoint);
  await subscribe(endpoint);
  await subscribe(expired);
  const disk = await readFile(file, 'utf8');
  for (const value of [publicKey, endpoint, keys.auth]) {
    assert.ok(!disk.includes(value));
    assert.ok(!JSON.stringify(ws.status()).includes(value));
  }
  const restored = await open();
  assert.deepEqual(await restored.route('/api/push', { action: 'status', endpoint }), { publicKey, subscribed: true });
  await restored.refreshAlerts(['Private reader']);
  await restored.refreshAlerts(['Private reader']);
  assert.deepEqual(sent, Array(2).fill({ payload: 'alert', encrypted: true }));
  assert.equal((await restored.route('/api/push', { action: 'status', endpoint: expired })).subscribed, false);
  await restored.route('/api/push', { action: 'unsubscribe', endpoint, publicKey });
  await restored.refreshAlerts([]);
  await restored.refreshAlerts(['Private reader']);
  assert.equal(sent.length, 2);
});

async function identificationFixture(t, resolve) {
  const { data, file, options } = await fixture(t);
  const owner = { id: options.accountId };
  const journal = join(data, 'playback.json');
  const pending = { ...movie(), tmdb: undefined, duration: 3900 };
  const unrelated = { ...movie(), tmdb: undefined };
  const entries = [pending, unrelated].map(({ id, title, duration, platform }) => ({
    id, entity: 'tv', owner: owner.id, at: Date.now(), next: Date.now() + 3600000, recorded: true,
    media: { title, platform, duration, providerContentId: '12345678' },
  }));
  await writeFile(journal, JSON.stringify({ players: {}, pending: entries }));
  const ws = await openWorkspace(file, { ...options,
    requestIdentification: (watch, correction) => monitor.requestIdentification(owner, watch, correction) });
  for (const item of [pending, unrelated]) await ws.recordPlayback(item, true);
  const open = (clock) => openPlaybackMonitor({ file: journal, clock, findOwner: (id) => id === owner.id ? owner : undefined,
    resolve, findIdentifiedWatches: (_, ids) => ws.identifiedWatches(ids),
    record: (_, ...args) => ws.recordPlayback(...args) });
  let monitor = await open();
  const current = () => ws.status().events.find((item) => item.id === pending.id);
  const edit = (values = {}) => ws.route('/api/history', { id: pending.id, revision: current().revision, action: 'identify', ...values });
  const remaining = async () => JSON.parse(await readFile(journal, 'utf8')).pending;
  return { ws, get monitor() { return monitor; }, owner, current, edit, remaining, pending, unrelated,
    async restart(clock) { monitor = await open(clock); } };
}

test('startup repairs an interrupted edit without overwriting the next retry on another restart', async (t) => {
  const { data, file, options } = await fixture(t);
  const journal = join(data, 'playback.json');
  const owner = { id: options.accountId };
  const watchedAt = new Date(Date.now() - 40 * 86400000).toISOString();
  const original = { ...movie(), watchedAt, duration: 5400 };
  // Simulate interruption between the SQLite commit and the playback journal write.
  const ws = await openWorkspace(file, { ...options, requestIdentification: async () => {} });
  await ws.recordPlayback(original);
  const previous = ws.status().events[0];
  await ws.route('/api/history', { id: previous.id, revision: previous.revision, action: 'correct',
    kind: 'movie', title: 'Revised title' });
  let now = Date.now();
  const requests = [];
  const restart = async () => {
    const account = await openWorkspace(file, options);
    const monitor = await openPlaybackMonitor({ file: journal, clock: () => now, findOwner: () => owner,
      pendingCorrections: account.pendingCorrections(),
      findIdentifiedWatches: (_, ids) => account.identifiedWatches(ids),
      resolve: (media) => { requests.push(media.title); return requests.length > 1 ? { tmdb: '91' } : undefined; },
      record: (_, ...args) => account.recordPlayback(...args) });
    await monitor.tick();
    return account.status().events[0];
  };
  assert.equal((await restart()).catalogPending, true);
  assert.equal((await restart()).catalogPending, true);
  assert.deepEqual(requests, ['Revised title']);
  now += 6 * 3600000;
  const saved = await restart();
  assert.equal(saved.ids.tmdb, '91');
  assert.equal(saved.watchedAt, watchedAt);
  assert.deepEqual(saved.targets, {});
  assert.equal((await restart()).catalogPending, false);
  assert.deepEqual(requests, ['Revised title', 'Revised title']);
});

test('a deferred correction with an explicit TMDB ID still gets its lookup after restart', async (t) => {
  const until = Date.now() + 600000;
  const requests = [];
  const p = await identificationFixture(t, (media) => {
    requests.push(media.title);
    if (requests.length === 1) throw new CatalogRateLimitError(until);
    return { tmdb: '91', tvdb: '92' };
  });
  await p.edit();
  await t.waitFor(async () => assert.equal((await p.remaining())[0].rateLimited, true));
  await p.edit({ action: 'correct', title: 'Edited series', kind: 'episode', episode: { season: 1, number: 2 }, tmdb: '91' });
  let now = until - 1;
  await p.restart(() => now);
  await p.monitor.tick();
  assert.deepEqual(requests, [p.pending.title]);
  now++;
  await p.monitor.tick();
  assert.deepEqual(requests, [p.pending.title, 'Edited series']);
  assert.deepEqual(p.current().ids, { tmdb: '91', tvdb: '92' });
  assert.deepEqual(p.current().targets, {});
  assert.equal(p.current().catalogPending, false);
});

for (const recorded of [false, true]) test(`two accounts can independently ${recorded ? 'identify' : 'save'} the same watch ID`, async (t) => {
  const { data } = await fixture(t);
  const file = join(data, 'playback.json');
  const id = randomUUID();
  const pending = ['first', 'second'].map((owner) => ({ id, owner, entity: owner, recorded, at: Date.now(), next: 0,
    media: { title: owner, platform: 'Netflix', duration: 5400 } }));
  await writeFile(file, JSON.stringify({ players: {}, pending }));
  const saved = [];
  const monitor = await openPlaybackMonitor({ file, findOwner: (id) => ({ id }),
    resolve: (_, owner) => owner.id === 'second' ? { tmdb: '90' } : undefined,
    record: (owner, watch) => { saved.push([owner.id, watch.title, watch.tmdb]); return true; } });
  await monitor.tick();
  assert.deepEqual(saved, [...(recorded ? [] : [['first', 'first', undefined], ['second', 'second', undefined]]),
    ['second', 'second', '90']]);
  const queue = JSON.parse(await readFile(file, 'utf8')).pending;
  assert.deepEqual(queue.map((entry) => [entry.owner, entry.media.title, entry.lookup]), [['first', 'first', 'no-match']]);
});

test('a scheduled batch skips a later watch already retried while the first lookup was pending', async (t) => {
  const { data } = await fixture(t);
  const file = join(data, 'playback.json');
  const owner = { id: 'alice' };
  const pending = ['first', 'second'].map((title) => ({ id: randomUUID(), owner: owner.id, entity: 'tv', recorded: true,
    at: Date.now(), next: 0, media: { title, platform: 'Netflix', duration: 5400 } }));
  await writeFile(file, JSON.stringify({ players: {}, pending }));
  const first = Promise.withResolvers();
  const requests = [];
  const monitor = await openPlaybackMonitor({ file, findOwner: () => owner, record: () => true,
    resolve: (media) => { requests.push(media.title); return media.title === 'first' ? first.promise : { tmdb: '55' }; } });
  const tick = monitor.tick();
  await t.waitFor(() => assert.deepEqual(requests, ['first']));
  await monitor.requestIdentification(owner, { ...pending[1].media, id: pending[1].id, ids: {}, watchedAt: new Date().toISOString() });
  await t.waitFor(async () => assert.equal(JSON.parse(await readFile(file, 'utf8')).pending.length, 1));
  first.resolve();
  await tick;
  assert.deepEqual(requests, ['first', 'second']);
});

test('immediate identification bypasses one deadline, coalesces clicks and leaves other watches alone', async (t) => {
  const response = Promise.withResolvers();
  const requests = [];
  const p = await identificationFixture(t, (media) => { requests.push(media); return response.promise; });
  const revision = p.current().revision;
  await assert.rejects(p.edit({ revision: 'stale' }), { status: 409 });
  await assert.rejects(p.edit({ id: randomUUID() }), { status: 404 });
  await Promise.all([p.edit(), p.edit()]);
  assert.equal(p.monitor.catalogDiagnostics(p.owner, [p.current()])[p.pending.id].state, 'identifying');
  await p.monitor.tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].providerContentId, '12345678');
  response.resolve({ tmdb: '45' });
  await t.waitFor(async () => assert.deepEqual((await p.remaining()).map((item) => item.id), [p.unrelated.id]));
  assert.deepEqual(p.current().ids, { tmdb: '45' });
  assert.equal(p.current().watchedAt, p.pending.watchedAt);
  await assert.rejects(p.edit({ revision }), { status: 409 });
  await assert.rejects(p.edit(), { status: 409 });
});

test('local edits immediately look up corrected fields, preserve runtime and reject stale responses', async (t) => {
  const old = Promise.withResolvers();
  const lookups = [];
  const p = await identificationFixture(t, (media) => {
    lookups.push(media);
    if (media.title === p.pending.title) return old.promise;
    return { title: 'Catalog label', tmdb: '777', episode: { season: 7, number: 9 } };
  });
  await p.edit();
  const episode = { season: 2, number: 4 };
  await p.edit({ action: 'correct', title: 'Correct series', kind: 'episode', episode });
  await t.waitFor(() => assert.equal(p.current().ids.tmdb, '777'));
  old.resolve({ tmdb: '123' });
  await t.waitFor(async () => assert.equal((await p.remaining()).length, 1));
  assert.equal(lookups.length, 2);
  assert.equal(lookups[1].duration, 3900);
  assert.equal(lookups[1].providerContentId, undefined);
  assert.deepEqual(lookups[1].episode, episode);
  const result = p.current();
  assert.equal(result.title, 'Correct series');
  assert.equal(result.ids.tmdb, '777');
  assert.deepEqual(result.episode, episode);
  assert.equal(result.corrected, true);
  assert.equal(result.catalogPending, false);
  assert.equal(result.observedSeconds, 3600);
  assert.deepEqual(result.targets, {});
  await p.edit({ action: 'correct', title: 'Correct series', kind: 'episode', episode, tmdb: '999' });
  await t.waitFor(() => assert.equal(lookups.length, 3));
  await t.waitFor(async () => assert.equal((await p.remaining()).length, 1));
  assert.equal(p.current().ids.tmdb, '999');
});

test('an unmatched edit remains retryable and a deleted watch cannot be restored by a late match', async (t) => {
  const response = Promise.withResolvers();
  let attempts = 0;
  const p = await identificationFixture(t, () => ++attempts === 1 ? undefined : response.promise);
  await p.edit({ action: 'correct', title: 'Unlisted movie', kind: 'movie' });
  await t.waitFor(async () => assert.equal((await p.remaining())[0].lookup, 'no-match'));
  await p.monitor.tick();
  assert.equal(p.current().catalogPending, true);
  assert.equal((await p.remaining())[0].media.title, 'Unlisted movie');
  await p.edit();
  await p.edit({ action: 'delete' });
  response.resolve({ tmdb: '456' });
  await t.waitFor(async () => assert.equal((await p.remaining()).length, 1));
  assert.equal(p.current(), undefined);
  assert.equal(attempts, 2);
});

test('an expired correction can be retried and stays scheduled after a fresh no-match', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  let attempts = 0;
  const p = await identificationFixture(t, () => { attempts++; });
  await p.edit({ action: 'correct', title: 'Revised title', kind: 'movie' });
  await t.waitFor(async () => assert.equal((await p.remaining())[0].lookup, 'no-match'));
  t.mock.timers.tick(30 * 86400000);
  await p.monitor.tick();
  assert.equal((await p.remaining()).length, 0);
  assert.equal(p.ws.pendingCorrections().length, 0);
  await p.edit();
  await t.waitFor(async () => assert.equal((await p.remaining())[0].lookup, 'no-match'));
  await p.monitor.tick();
  assert.equal(p.ws.pendingCorrections().length, 1);
  assert.equal((await p.remaining()).length, 1);
  assert.equal(p.current().watchedAt, p.pending.watchedAt);
  assert.equal(attempts, 2);
});

test('a provider cooldown survives a manual retry and a local correction', async (t) => {
  const until = Date.now() + 600000;
  let attempts = 0;
  const p = await identificationFixture(t, () => { attempts++; throw new CatalogRateLimitError(until); });
  await p.edit();
  await t.waitFor(async () => assert.equal((await p.remaining())[0].rateLimited, true));
  await assert.rejects(p.edit(), { status: 429 });
  await p.edit({ action: 'correct', title: 'Edited movie', kind: 'movie' });
  await p.monitor.tick();
  const [entry] = await p.remaining();
  assert.equal(entry.next, until);
  assert.equal(entry.media.title, 'Edited movie');
  assert.equal(attempts, 1);
});

test('a local correction cannot race an active delivery or replay a prior receipt', async (t) => {
  const { file, options } = await fixture(t);
  const url = 'https://tracker.invalid';
  const delivery = Promise.withResolvers();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return delivery.promise;
  });
  const ws = await openWorkspace(file, { ...options, floppyUrls: [url], envFloppy: { url, key: 'fixture' } });
  const item = movie();
  await ws.recordPlayback(item);
  await t.waitFor(() => assert.equal(requests, 1));
  const edit = (action) => ws.route('/api/history', { id: item.id, revision: ws.status().events[0].revision,
    action, kind: 'movie', title: 'Corrected', tmdb: '789' });
  await assert.rejects(edit('delete'), { status: 409 });
  await assert.rejects(edit('correct'), { status: 409 });
  delivery.resolve(Response.json({ detail: 'accepted' }));
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.floppy, 'sent'));
  await edit('correct');
  const [changed] = ws.status().events;
  assert.deepEqual(changed.previousTrackers, ['floppy']);
  assert.deepEqual(changed.ids, { tmdb: '789' });
  assert.deepEqual(changed.targets, {});
  assert.equal(await ws.recordPlayback(item), false);
  assert.equal(requests, 1);
});

test('catalog reconciliation keeps pending and unknown watches while clearing corrected, matched and deleted IDs', async (t) => {
  const { open } = await fixture(t);
  const ws = await open();
  const items = [movie(), movie(), movie(), movie()];
  for (const [i, item] of items.entries()) {
    if (i !== 0) delete item.tmdb;
    await ws.recordPlayback(item, true);
  }
  const [matched, corrected, deleted, pending] = items.map((item) => item.id);
  const revision = (id) => ws.status().events.find((item) => item.id === id).revision;
  await ws.route('/api/history', { id: corrected, revision: revision(corrected), action: 'correct', title: 'Edited', kind: 'movie' });
  await ws.route('/api/history', { id: deleted, revision: revision(deleted), action: 'delete' });
  const ids = new Set([matched, corrected, deleted, pending, randomUUID()]);
  assert.deepEqual(ws.identifiedWatches(ids), new Set([matched, corrected, deleted]));
  assert.deepEqual(ws.identifiedWatches(new Set([pending])), new Set());
});

test('an edit preserves the original unsent account only and sends the resolved episode once', async (t) => {
  const { file, options } = await fixture(t);
  const url = 'https://tracker.invalid';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({ detail: 'accepted' });
  });
  const requests = [];
  const ws = await openWorkspace(file, { ...options, floppyUrls: [url], envFloppy: { url, key: 'before' },
    requestIdentification: async (watch, revision) => requests.push({ watch, revision }) });
  const item = { ...movie(), tmdb: undefined, duration: 4000 };
  await ws.recordPlayback(item, true);
  const current = () => ws.status().events[0];
  const edit = (number) => ws.route('/api/history', { id: item.id, revision: current().revision, action: 'correct',
    kind: 'episode', title: 'Edited series', episode: { season: 2, number } });
  await edit(4);
  await edit(5);
  assert.deepEqual(current().targets, { floppy: 'awaiting-id' });
  assert.equal(calls.length, 0);
  const identify = ({ watch, revision }) => ws.recordPlayback({ ...watch, tmdb: '34' }, false, revision);
  assert.equal(await identify(requests[0]), false);
  assert.equal(await identify(requests[1]), true);
  await t.waitFor(() => assert.equal(current().targets.floppy, 'sent'));
  await edit(6);
  assert.equal(await identify(requests[2]), true);
  assert.deepEqual(current().previousTrackers, ['floppy']);
  assert.deepEqual(current().targets, {});
  assert.equal(calls.length, 1);
  assert.equal(current().watchedAt, item.watchedAt);
  assert.equal(current().observedSeconds, item.observedSeconds);
});

test('legacy corrections recover only original waiting bindings from authenticated history', async (t) => {
  const { data, backups, file, options } = await fixture(t);
  const url = 'https://tracker.invalid';
  const config = { ...options, floppyUrls: [url], envFloppy: { url, key: 'before' } };
  const initial = await openWorkspace(file, config);
  const items = Array.from({ length: 4 }, () => ({ ...movie(), tmdb: undefined }));
  for (const item of items) await initial.recordPlayback(item, true);
  await createSnapshot(data, backups, options.credentialKey);
  const db = new DatabaseSync(file + '.sqlite');
  try {
    const save = db.prepare('UPDATE watches SET payload=? WHERE id=?');
    for (const [index, item] of items.entries()) {
      const row = { ...item, title: 'Revised', type: 'tv', episode: { season: 1, number: 2 }, ids: {}, automated: true,
        corrected: true, catalogRequestedAt: Date.now(), catalogPending: true, targets: {}, previousTrackers: [] };
      if (index === 1) row.previousTrackers = ['floppy'];
      if (index === 2) row.platform = 'Disney+';
      if (index === 3) row.bindings = {};
      save.run(JSON.stringify(row), item.id);
    }
  } finally { db.close(); }
  await createSnapshot(data, backups, options.credentialKey);
  const logger = { log() {} };
  const read = (owner, key) => priorWatches(backups, key, owner, items, logger);
  assert.equal((await read(randomUUID(), options.credentialKey)).size, 0);
  assert.equal((await read(options.accountId, randomBytes(32))).size, 0);
  const restore = async (edits) => priorWatches(backups, options.credentialKey, options.accountId, edits, logger);
  const ws = await openWorkspace(file, { ...config, priorWatches: restore });
  const targets = (item) => ws.status().events.find((event) => event.id === item.id).targets;
  assert.deepEqual(items.map(targets), [{ floppy: 'awaiting-id' }, {}, {}, {}]);
  const requests = ws.pendingCorrections();
  const next = await openWorkspace(file, { ...config, envFloppy: { url, key: 'after' }, priorWatches: restore });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({}); });
  const { watch, correction } = requests.find(({ watch }) => watch.id === items[0].id);
  await next.recordPlayback({ ...watch, tmdb: '24' }, false, correction);
  assert.deepEqual(next.status().events.find((e) => e.id === watch.id).targets, {});
  assert.equal(calls, 0);
});

test('a corrected episode on a general platform retains verified anime numbering through dispatch', async (t) => {
  const { data, file, options } = await fixture(t);
  const owner = { id: options.accountId };
  const writes = [];
  await writeFile(file, JSON.stringify({ auth: { clientId: 'fixture', access: 'fixture', expiresAt: Date.now() + 600000 } }));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname === '/search/id') return Response.json([{ type: 'anime', ids: { simkl: 21 } }]);
    if (url.pathname === '/anime/21') return Response.json({ type: 'anime', ids: { simkl: 21, tmdb: '34', tvdb: '25' } });
    if (url.pathname === '/anime/episodes/21') return Response.json([{ aired: true, episode: 7, tvdb: { season: 2, episode: 3 } }]);
    writes.push(JSON.parse(init.body));
    return Response.json({ added: { episodes: 1, movies: 0, shows: 0 }, not_found: {} });
  });
  const ws = await openWorkspace(file, { ...options,
    requestIdentification: (watch, correction) => monitor.requestIdentification(owner, watch, correction) });
  const monitor = await openPlaybackMonitor({ file: join(data, 'playback.json'), findOwner: () => owner,
    resolve: () => ({ anime: true, tmdb: '34', tvdb: '25' }),
    record: (_, ...args) => ws.recordPlayback(...args) });
  const item = { ...movie(), platform: 'Prime Video', tmdb: undefined, duration: 1410, observedSeconds: 1350 };
  await ws.recordPlayback(item, true);
  await ws.route('/api/history', { id: item.id, revision: ws.status().events[0].revision,
    action: 'correct', title: item.title, kind: 'episode', episode: { season: 2, number: 3 } });
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'sent'));
  assert.equal(ws.status().events[0].type, 'anime');
  assert.deepEqual(writes, [{ anime: [{ ids: { simkl: 21 }, watched_at: item.watchedAt,
    seasons: [{ number: 1, episodes: [{ number: 7 }] }] }] }]);
});

import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../workspace.js';

async function fixture(t, catalog = {}) {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-insights-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return openWorkspace(join(root, 'state.json'), { credentialKey: randomBytes(32), accountId: 'owner',
    floppyUrls: [], catalog: { resolver: () => undefined, ...catalog } });
}

const episode = (number, watchedAt) => ({ id: randomUUID(), title: 'Fixture', tmdb: '42',
  episode: { season: 1, number }, watchedAt, observedSeconds: 240, platform: 'Netflix' });

test('season progress counts unique plays and excludes future releases, even after catalog failure', async (t) => {
  let offline = false;
  const ws = await fixture(t, { details: async () => {
    if (offline) throw new Error('offline');
    return { status: 'running', synopsis: 'Example', genres: ['Comedy'], episodes: [
      { season: 2, number: 1, available: false }, { season: 1, number: 1, title: 'First' },
      { season: 1, number: 2, available: true }] };
  } });
  const first = episode(1, '2022-01-01T10:00:00Z');
  await ws.recordPlayback(first);
  await ws.recordPlayback(episode(1, '2022-01-01T12:00:00Z'));
  const detail = await ws.details(first.id);
  assert.equal(detail.watchedCount, 1);
  assert.equal(detail.totalCount, 2);
  assert.equal(detail.seasons[0].episodes[0].title, 'First');
  assert.equal(detail.seasons[0].episodes[1].watched, false);
  assert.equal(detail.seasons[1].episodes[0].available, false);
  assert.equal(detail.synopsis, 'Example');
  offline = true;
  const fallback = await ws.details(first.id);
  assert.equal(fallback.completeCatalog, false);
  assert.equal(fallback.watchedCount, 1);
  await assert.rejects(ws.details(randomUUID()), { status: 404 });
});

test('annual reports use the requested time zone and cache genres separately for films and shows', async (t) => {
  const lookups = [];
  const ws = await fixture(t, { genres: async (watch) => {
    lookups.push(watch.type);
    return watch.episode ? ['Comedy', 'Comedy'] : ['Action'];
  } });
  await ws.recordPlayback(episode(1, '2021-12-31T23:30:00Z'));
  await ws.recordPlayback(episode(2, '2022-03-27T01:01:00Z'));
  await ws.recordPlayback({ ...episode(3, '2022-12-31T23:00:00Z'), episode: undefined });
  const annual = () => ws.annual('2022', 'Europe/Paris');
  const results = annual();
  assert.equal(results.total, 2);
  assert.equal(results.months[0], 1);
  assert.equal(results.hours[0], 1);
  assert.equal(results.hours[3], 1);
  assert.equal(results.seconds, 480);
  assert.equal(results.series[0].count, 2);
  await t.waitFor(() => assert.equal(annual().classified, 2));
  assert.deepEqual(annual().genres, [{ name: 'Comedy', count: 2 }]);
  assert.deepEqual(lookups, ['tv']);
  assert.equal(ws.annual('2022', 'UTC').movies, 1);
  await t.waitFor(() => assert.equal(ws.annual('2022', 'UTC').classified, 2));
  assert.deepEqual(lookups, ['tv', 'movies']);
  assert.throws(() => ws.annual('200x', 'UTC'), { status: 400 });
  assert.throws(() => ws.annual('2022', 'Paris/Europe'), { status: 400 });
});

test('a blocked identification opens one opt-in alert, updates its count and closes automatically', async (t) => {
  const ws = await fixture(t);
  const refresh = (blocked) => ws.refreshAlerts([], { blocked });
  await refresh(1);
  assert.deepEqual(ws.status().alerts, []);
  await ws.route('/api/notifications', { enabled: true });
  await ws.route('/api/notifications', { identificationAlerts: true });
  assert.equal(await refresh(1), true);
  assert.equal(await refresh(2), false);
  const [alert] = ws.status().alerts;
  assert.equal(alert.type, 'identification');
  assert.equal(alert.count, 2);
  assert.equal(await refresh(0), false);
  assert.ok(ws.status().alerts[0].closedAt);
});

test('private windows expire automatically but reject late observations indefinitely', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const workspace = await fixture(t);
  await workspace.route('/api/private', { minutes: 15 });
  const hidden = episode(1, new Date(now + 60000).toISOString());
  t.mock.timers.tick(15 * 60000);
  assert.equal(workspace.status().privateUntil, 0);
  assert.equal(await workspace.recordPlayback(episode(2, new Date().toISOString())), true);
  t.mock.timers.tick(31 * 86400000);
  await workspace.route('/api/private', { minutes: 60 });
  t.mock.timers.tick(1);
  await workspace.route('/api/private', { minutes: 0 });
  assert.equal(await workspace.recordPlayback(hidden), 'ignored');
  assert.equal(workspace.status().events.length, 1);
});

test('deleting the last watch evicts its genres, even with an enrichment in flight', async (t) => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const ws = await fixture(t, { genres: async () => ++calls === 1 ? pending.promise : ['Drama'] });
  const annual = () => ws.annual('2021', 'UTC');
  const save = () => ws.recordPlayback(episode(1, '2021-01-02T10:01:00Z'));
  const remove = () => ws.route('/api/history', { ...ws.status().events[0], action: 'delete' });
  await save();
  assert.equal(annual().enriching, true);
  await remove();
  pending.resolve(['Drama']);
  await new Promise((resolve) => setImmediate(resolve));
  await save();
  assert.equal(annual().classified, 0);
  await t.waitFor(() => assert.equal(annual().classified, 1));
  assert.equal(calls, 2);
  await remove();
  await save();
  assert.equal(annual().classified, 0);
  assert.equal(calls, 3);
});

test('an empty detail response cannot erase a known genre before it expires', async (t) => {
  let available = true;
  const ws = await fixture(t, { details: async () => ({ genres: available ? ['Comedy'] : [] }) });
  const first = episode(1, '2022-01-01T10:00:00Z');
  await ws.recordPlayback(first);
  await ws.details(first.id);
  assert.equal(ws.annual('2022', 'UTC').classified, 1);
  available = false;
  await ws.details(first.id);
  assert.equal(ws.annual('2022', 'UTC').classified, 1);
});

test('reloading a report respects a catalog cooldown across all titles', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let calls = 0;
  const ws = await fixture(t, { genres: async () => {
    calls++;
    throw Object.assign(new Error('Busy'), { retryAt: Date.now() + 60000 });
  } });
  await ws.recordPlayback(episode(1, '2022-01-01T10:00:00Z'));
  const load = () => ws.annual('2022', 'UTC');
  load();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(59999);
  load();
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  load();
  assert.equal(calls, 2);
});

test('a series detail in flight refuses a stale episode selection even if the series ID is unchanged', async (t) => {
  const pending = Promise.withResolvers();
  const ws = await fixture(t, { details: () => pending.promise });
  const first = episode(1, '2022-01-01T10:00:00Z');
  await ws.recordPlayback(first);
  const received = ws.details(first.id);
  await ws.route('/api/history', { ...ws.status().events[0], kind: 'episode', action: 'correct',
    tmdb: first.tmdb, episode: { season: 1, number: 2 } });
  pending.resolve({});
  await assert.rejects(received, { status: 409 });
});

test('repeated reports respect the time zone, genre expiry and corrections including deletion', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const ws = await fixture(t, { details: async () => ({ genres: ['Drama'] }) });
  const first = episode(1, '2021-12-31T23:30:00Z');
  const annual = () => ws.annual('2022', 'Europe/Paris');
  const month = () => ws.calendar('2022-01', 'Europe/Paris');
  const filtered = () => ws.status({ source: 'all', page: 1,
    filters: { q: 'Fixture', from: null, until: null } }).historyPage;
  assert.equal(annual().total, 0);
  assert.equal(month().days.length, 0);
  assert.equal(filtered().total, 0);
  await ws.recordPlayback(first);
  await ws.details(first.id);
  for (let i = 0; i < 2; i++) {
    assert.equal(annual().classified, 1);
    assert.equal(month().days[0].count, 1);
    assert.equal(filtered().items[0].id, first.id);
  }
  assert.equal(ws.calendar('2022-01', 'UTC').days.length, 0);
  t.mock.timers.tick(30 * 86400000);
  assert.equal(annual().classified, 0);
  await ws.route('/api/history', { ...ws.status().events[0], kind: 'movie', action: 'correct',
    tmdb: '43', title: 'Revised' });
  assert.equal(annual().movies, 1);
  assert.equal(filtered().total, 0);
  await ws.route('/api/history', { ...ws.status().events[0], action: 'delete' });
  assert.equal(annual().total, 0);
  assert.equal(month().days.length, 0);
});

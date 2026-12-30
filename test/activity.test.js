import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activity, diagnostic } from '../activity.js';
import { openHistory } from '../history.js';
import { openWorkspace } from '../workspace.js';

test('library numbers repeat viewings across pages without merging episodes, movies or unverified titles', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-library-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = await openWorkspace(join(root, 'state.json'), { credentialKey: randomBytes(32),
    accountId: 'owner', floppyUrls: [] });
  const start = Date.now() - 3 * 86400000;
  async function watch(index, episode, tmdb = '12') {
    const id = randomUUID();
    await service.recordPlayback({ id, title: 'Les Étoiles', tmdb, platform: index === 1 ? 'Prime Video' : 'Netflix',
      episode, observedSeconds: 240, watchedAt: new Date(start + index * 3600000).toISOString() }, true);
    return id;
  }
  const episode = { season: 2, number: 1 };
  const first = await watch(0, episode);
  await watch(1, episode);
  for (let i = 2; i < 23; i++) await watch(i, { season: 2, number: i });
  await watch(23);
  await watch(24, undefined, '');
  await watch(25, undefined, '');
  const library = (q = '', repeats = false, page = 1) => service.library(q, repeats, page);
  assert.equal(library('etoiles').total, 26);
  assert.equal(library().items.length, 20);
  assert.equal(library('', false, 2).items.at(-1).id, first);
  assert.equal(library('Prime Video').items[0].viewing, 2);
  assert.deepEqual(library('S02E01').items.map(({ viewing }) => viewing), [2, 1]);
  assert.equal(library('', true).total, 2);
  assert.equal(library().repeats, 1);
  assert.equal(library().repeatedSeconds, 240);
  const before = service.status().events.find((entry) => entry.id === first);
  await service.route('/api/history', { ...before, action: 'delete' });
  assert.equal(library().repeats, 0);
  assert.deepEqual(service.activity([{ id: first }]).sessions, []);
});

test('library clamps a disappearing page and refreshes search and counts when a watch changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = Array.from({ length: 21 }, (_, index) => ({
    id: randomUUID(), title: 'Série', watchedAt: new Date(1700000000000 + index * 1000).toISOString(),
    platform: 'Netflix', episode: { season: 2, number: 12 }, ids: { tmdb: '123' }, targets: {}, observedSeconds: 30,
  }));
  const db = await openHistory(join(root, 'history'), 'owner', { events });
  assert.equal(db.library('', false, 2).items[0].viewing, 1);
  db.remove(events[20].id);
  const page = db.library('', false, 2);
  assert.deepEqual([page.total, page.pageCount, page.page, page.items.length], [20, 1, 1, 20]);
  db.put({ ...events[1], targets: { simkl: 'sent' } });
  assert.equal(db.health()[0].status, 'sent');
  assert.equal(db.library('serie', true, 1).repeatedSeconds, 570);
  db.put({ ...events[0], title: 'Correction', ids: { tmdb: '124' }, targets: { simkl: 'failed' }, corrected: true });
  assert.equal(db.health().find(({ status }) => status === 'failed').count, 1);
  assert.equal(db.library('serie', true, 1).repeatedSeconds, 540);
  assert.equal(db.library('correction', false, 1).items[0].viewings, 1);
  db.put({ ...events[0], watchedAt: new Date(1700000100000).toISOString() });
  assert.equal(db.library('S02E12', false, 1).items[0].viewing, 20);
  assert.equal(db.library('missing', false, 10).page, 1);
});

test('the reliability report accounts for observed delivery delays and anonymous diagnostics never copy labels', () => {
  const sessions = ['a', 'b', 'c'].map((id, i) => ({ id, device: 'Private reader', title: 'Private title',
    platform: i < 2 ? 'Netflix' : 'Disney+', interruptions: i }));
  const watches = new Map([['a', { recovered: true, watchedAt: '2026-01-01T10:00:00Z',
    receipts: { simkl: { sentAt: '2026-01-01T10:00:20Z' } } }], ['b', { catalogPending: true }]]);
  const result = activity(sessions, watches);
  assert.equal(result.readers.length, 2);
  assert.equal(result.readers[0].pending, 1);
  assert.equal(result.readers[0].deliverySeconds, 20);
  assert.equal(result.readers[0].recovered, 1);
  const data = diagnostic(result, { count: 1, blocked: 0 }, { providers: { private: { state: 'limited' } },
    deliveries: [{ tracker: 'Private', status: 'failed', count: 2 }] }, { status: 'verified', path: 'Private' });
  assert.equal(data.catalogs.limited, 1);
  assert.equal(data.backup, 'verified');
  assert.equal(data.deliveries.failed, 2);
  assert.equal(data.interruptions, 3);
  assert.doesNotMatch(JSON.stringify(data), /private|Netflix|Disney|2026-/i);
});

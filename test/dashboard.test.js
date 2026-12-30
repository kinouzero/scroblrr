import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotRefresh } from '../public/activity.js';
import { dashboardState, fetchMonth, groupWatches, remainingEpisodes, renderOnChange, retryDateFormat,
  waitingDetails } from '../public/dashboard.js';

test('a completed or canceled SIMKL request clears omitted credentials without dropping the selected history page', () => {
  const previous = { connected: false, pending: { code: 'fixture' }, error: 'expired', floppyUrl: 'https://example.test',
    historyPage: { page: 2 }, automatic: { players: [] } };
  for (const connected of [true, false]) {
    const updated = dashboardState({ connected, events: [], history: [] }, previous);
    assert.deepEqual(updated, { connected, historyPage: previous.historyPage, automatic: previous.automatic });
  }
  const poll = { connected: false, historyPage: { page: 1 }, automatic: { players: [{ entity: 'tv' }] } };
  assert.deepEqual(dashboardState(poll, previous), poll);
});

test('slow dashboard responses keep rendering during live traffic and drop superseded pages', async () => {
  const reads = [];
  const displayed = [];
  const refresh = snapshotRefresh(async (obsolete) => {
    const gate = Promise.withResolvers();
    reads.push(gate);
    const page = await gate.promise;
    if (!obsolete()) displayed.push(page);
  });
  const initial = refresh();
  void refresh();
  void refresh();
  assert.equal(reads.length, 1);
  reads[0].resolve(1);
  await initial;
  assert.deepEqual(displayed, [1]);
  assert.equal(reads.length, 2);
  void refresh(true);
  void refresh();
  reads[1].resolve(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads.length, 3);
  reads[2].resolve(2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(displayed, [1, 2]);
});

test('calendar retries the same local month after a failed request across a year boundary', async () => {
  const displayed = new Date(2026, 0, 1);
  const months = [];
  async function request(url) {
    const query = new URL(url, 'https://example.test/').searchParams;
    months.push(query.get('month'));
    assert.ok(query.get('zone'));
    if (months.length === 1) throw new Error('unavailable');
    return { total: 4 };
  }
  await assert.rejects(fetchMonth(request, displayed, -1), /unavailable/);
  const { month, data } = await fetchMonth(request, displayed, -1);
  assert.deepEqual(months, ['2025-12', '2025-12']);
  assert.deepEqual(displayed, new Date(2026, 0, 1));
  assert.deepEqual(month, new Date(2025, 11, 1));
  assert.equal(data.total, 4);
});

test('unchanged snapshots retain rendered content while updates, clearing and recovery trigger a refresh', () => {
  const rendered = [];
  const refresh = renderOnChange((value) => rendered.push(value?.count));
  const waiting = { count: 1 };
  refresh(waiting);
  refresh({ count: 1 });
  waiting.count++;
  refresh(waiting);
  refresh(null);
  refresh(null);
  refresh(waiting);
  assert.deepEqual(rendered, [1, 2, undefined, 2]);
});

test('a partial catalog has a distinct pending reason and keeps the scheduled retry visible', () => {
  const item = { platform: 'Crunchyroll', state: 'identifying', reason: 'incomplete', retryAt: Date.UTC(2026, 11, 31, 0, 16) };
  const details = waitingDetails(item);
  assert.match(details, /catalogue incomplet/i);
  assert.ok(details.includes(retryDateFormat.format(item.retryAt)));
  for (const reason of ['no-match', 'unavailable']) {
    assert.doesNotMatch(waitingDetails({ ...item, reason }), /catalogue incomplet/i);
  }
  assert.doesNotMatch(waitingDetails({ ...item, retryAt: undefined }), /nouvel essai/i);
});

function watch(number, overrides = {}) {
  const watchedAt = new Date(2026, 1, 10, 10 + number).toISOString();
  return { id: String(number), title: 'Example', episode: { season: 2, number }, watchedAt,
    platform: 'Netflix', ids: { tmdb: 123 }, targets: { simkl: 'sent' }, ...overrides };
}

test('history groups consecutive episodes while retaining each delivery and repeat viewing', () => {
  const entries = [watch(5), watch(4, { targets: { simkl: 'failed' } }), watch(3),
    watch(3, { id: 'repeat' }), watch(2), watch(1, { episode: undefined })];
  const groups = groupWatches(entries);
  assert.deepEqual(groups.map((group) => group.map((item) => item.id)), [['5', '4', '3'], ['repeat', '2'], ['1']]);
  assert.deepEqual(groups.flat(), entries);
  assert.equal(groups[0][1].targets.simkl, 'failed');
  assert.deepEqual(groupWatches([]), []);
});

test('history never groups across local days, skipped episodes or different media', () => {
  const newer = watch(3);
  for (const older of [watch(1), watch(2, { episode: { season: 1, number: 2 } }),
    watch(2, { title: 'Other' }), watch(2, { platform: 'CANAL+' }), watch(2, { ids: { tmdb: 456 } }),
    watch(2, { watchedAt: new Date(2026, 1, 9, 23, 59).toISOString() })]) {
    assert.deepEqual(groupWatches([newer, older]), [[newer], [older]]);
  }
});

test('remaining episodes retain the season, skip watched and unaired episodes and never fill gaps by guessing', () => {
  const seasons = [
    { season: 1, episodes: [{ number: 1, watched: true, available: true }, { number: 3, watched: false, available: true }] },
    { season: 2, episodes: [{ number: 1, watched: false, available: true }, { number: 2, watched: false, available: false }] },
  ];
  assert.deepEqual(remainingEpisodes(seasons), [
    { number: 3, watched: false, available: true, season: 1 },
    { number: 1, watched: false, available: true, season: 2 },
  ]);
  assert.deepEqual(remainingEpisodes([]), []);
});

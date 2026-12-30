import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkSimkl } from '../simkl.js';
import { openWorkspace } from '../workspace.js';

const accepted = () => Response.json({ added: { movies: 1, shows: 0, episodes: 0 }, not_found: {} });
const absent = () => Response.json([{ result: false, simkl: 88, list: null, last_watched_at: null }]);
const url = 'https://tracker.invalid';
const watch = () => ({ id: randomUUID(), platform: 'Netflix', title: 'Private fixture',
  tmdb: '42', watchedAt: new Date().toISOString() });

async function account(t, connections = {}, events = []) {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-receipts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const auth = { clientId: 'fixture', access: 'fixture-access', refresh: 'fixture-refresh', expiresAt: now + 86400000 };
  await writeFile(file, JSON.stringify({ auth, events }));
  const options = { credentialKey: randomBytes(32), accountId: 'user', floppyUrls: [url], ...connections };
  let control;
  t.after(() => control.abort());
  return async () => {
    control?.abort();
    control = new AbortController();
    return openWorkspace(file, { ...options, shutdownSignal: control.signal });
  };
}

test('lost SIMKL response is reconciled after restart by checking just the original episode', async (t) => {
  const open = await account(t);
  const event = { ...watch(), episode: { season: 2, number: 9 } };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const endpoint = new URL(input);
    requests.push({ path: endpoint.pathname, body: JSON.parse(options.body), params: endpoint.searchParams });
    if (endpoint.pathname === '/sync/history') throw new TypeError('Lost response');
    return Response.json([{ simkl: 88, result: true, seasons: [{ number: 2, episodes: [
      { number: 9, watched: true, last_watched_at: event.watchedAt },
    ] }] }]);
  });
  const ws = await open();
  await ws.recordPlayback(event);
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'uncertain'));
  const restarted = await open();
  t.mock.timers.tick(299999);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  await t.waitFor(() => assert.equal(restarted.status().events[0].receipts.simkl.state, 'verified'));
  assert.equal(restarted.status().events[0].targets.simkl, 'sent');
  assert.deepEqual(requests.map(({ path }) => path), ['/sync/history', '/sync/watched']);
  assert.deepEqual(requests[1].body, [{ type: 'show', ids: { tmdb: '42' }, season: 2, episode: 9 }]);
  assert.equal(requests[1].params.get('extended'), 'episodes');
  assert.equal(restarted.status().events.length, 1);
  const reopened = await open();
  t.mock.timers.tick(86400000);
  assert.equal(requests.length, 2);
  assert.equal(reopened.status().events[0].receipts.simkl.state, 'verified');
});

test('SIMKL requires two explicit negatives and repairs an uncertain write at most once', async (t) => {
  const open = await account(t);
  const writes = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const endpoint = new URL(input);
    if (endpoint.pathname === '/sync/history') {
      writes.push([endpoint.searchParams.has('allow_rewatch'), options.body]);
      return new Response(null, { status: 503 });
    }
    reads++;
    return absent();
  });
  let ws = await open();
  await ws.recordPlayback(watch());
  const item = () => ws.status().events[0];
  await t.waitFor(() => assert.equal(item().targets.simkl, 'uncertain'));
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.equal(Date.parse(item().receipts.simkl.retryAt), Date.now() + 300000));
  assert.equal(writes.length, 1);
  assert.equal(reads, 1);
  ws = await open();
  t.mock.timers.tick(300000);
  await t.waitFor(() => {
    assert.equal(writes.length, 2);
    assert.equal(item().targets.simkl, 'uncertain');
  });
  assert.equal(writes[0][0], false);
  assert.deepEqual(writes[0], writes[1]);
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.equal(Date.parse(item().receipts.simkl.retryAt), Date.now() + 300000));
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.equal(item().receipts.simkl.state, 'missing'));
  t.mock.timers.tick(86400000);
  assert.equal(writes.length, 2);
  assert.equal(reads, 4);
  assert.equal(item().targets.simkl, 'uncertain');
});

test('a late SIMKL verification cannot replay a watch or advance a disconnected account', async (t) => {
  const open = await account(t);
  const answer = Promise.withResolvers();
  let reads = 0;
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const path = new URL(input).pathname;
    if (path === '/oauth2/revoke') return Response.json({});
    if (path === '/sync/history') {
      writes++;
      throw new TypeError('Lost response');
    }
    if (++reads === 1) return absent();
    return answer.promise;
  });
  const ws = await open();
  await ws.recordPlayback(watch());
  const item = () => ws.status().events[0];
  await t.waitFor(() => assert.equal(item().targets.simkl, 'uncertain'));
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.ok(item().receipts.simkl.checkedAt));
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.equal(reads, 2));
  await ws.route('/api/disconnect', {});
  answer.resolve(absent());
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3600000);
  assert.equal(writes, 1);
  assert.equal(item().targets.simkl, 'uncertain');
  assert.equal(item().receipts.simkl.state, 'unconfirmed');
});

test('Floppy checks the exact episode and timestamp while Yamtrack retains only the webhook acknowledgment', async (t) => {
  const open = await account(t, { envFloppy: { url, key: 'secret' }, envYamtrack: { url, token: 'test-webhook-token' } });
  const event = { ...watch(), episode: { season: 2, number: 7 } };
  const lookups = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const { pathname } = new URL(input);
    if (pathname === '/sync/history') return accepted();
    if (pathname === '/sync/watched') return Response.json([{ simkl: 33, result: true, list: 'watching' }]);
    if (options.method === 'POST') return Response.json({ detail: 'accepted' });
    lookups.push(pathname);
    return Response.json({ results: [{ entry_type: 'episode', end_date: event.watchedAt }] });
  });
  const ws = await open();
  await ws.recordPlayback(event);
  const item = () => ws.status().events[0];
  await t.waitFor(() => assert.ok(Object.values(item().targets).every((state) => state === 'sent')));
  t.mock.timers.tick(300000);
  await t.waitFor(() => {
    assert.equal(item().receipts.floppy.state, 'verified');
    assert.equal(item().receipts.simkl.state, 'acknowledged');
  });
  assert.equal(item().receipts.yamtrack.state, 'acknowledged');
  assert.deepEqual(lookups, ['/api/v1/media/tv/tmdb/42/2/7/history/']);
  assert.doesNotMatch(JSON.stringify(item()), /secret|test-webhook-token|bindings|mapped/);
});

test('denied or unsupported receipt checks never cause another write, even across a restart', async (t) => {
  const open = await account(t, { envFloppy: { url, key: 'secret' } });
  let simklWrites = 0;
  let floppyWrites = 0;
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const { pathname } = new URL(input);
    if (pathname === '/sync/history') {
      simklWrites++;
      throw new TypeError('Lost response');
    }
    if (pathname === '/api/v1/scrobble/') {
      floppyWrites++;
      return Response.json({ detail: 'accepted' });
    }
    reads.push(pathname);
    if (pathname === '/sync/watched') return Response.json({ error: 'insufficient_scope' }, { status: 403 });
    assert.equal(options.method ?? 'GET', 'GET');
    return new Response(null, { status: 404 });
  });
  let workspace = await open();
  const event = watch();
  await workspace.recordPlayback(event);
  const item = () => workspace.status().events[0];
  await t.waitFor(() => assert.deepEqual(item().targets, { simkl: 'uncertain', floppy: 'sent' }));
  t.mock.timers.tick(300000);
  await t.waitFor(() => {
    assert.equal(item().receipts.simkl.state, 'unconfirmed');
    assert.equal(item().receipts.floppy.state, 'acknowledged');
  });
  workspace = await open();
  await workspace.route('/api/retry', { id: event.id });
  t.mock.timers.tick(3600000);
  assert.equal(simklWrites, 1);
  assert.equal(floppyWrites, 1);
  assert.deepEqual(reads.sort(), ['/api/v1/media/movie/tmdb/42/history/', '/sync/watched']);
});

test('a revoked SIMKL login during a receipt lookup stops verification and preserves the original acknowledgment', async (t) => {
  const open = await account(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const path = new URL(input).pathname;
    requests.push(path);
    if (path === '/sync/history') return accepted();
    if (path === '/sync/watched') return new Response(null, { status: 401 });
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  });
  const ws = await open();
  await ws.recordPlayback(watch());
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'sent'));
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.equal(ws.status().connected, false));
  t.mock.timers.tick(3600000);
  assert.equal(ws.status().events[0].targets.simkl, 'sent');
  assert.equal(ws.status().events[0].receipts.simkl.state, 'unconfirmed');
  assert.deepEqual(requests, ['/sync/history', '/sync/watched', '/oauth2/token']);
});

test('sparse or conflicting SIMKL responses cannot establish an absent watch', async () => {
  const event = { ...watch(), ids: { tmdb: '42' }, type: 'movies', targets: { simkl: 'uncertain' } };
  for (const data of [null, [], [{ result: 'not_found' }], [{ result: false }], [{ simkl: 8, result: false }],
    [{ simkl: 8, result: false, list: null, last_watched_at: null, seasons: {} }],
    [{ simkl: 8, result: false, list: null, last_watched_at: null, error: 'invalid_grant' }],
    [{ simkl: 8, result: false, list: null, last_watched_at: null, ids: { tmdb: '999' } }],
    [{ simkl: 8, result: true, last_watched_at: '2021-01-03T11:11:12Z' }]]) {
    assert.equal(await checkSimkl(async () => data, event), undefined);
  }
  const mapped = { id: 8, episode: { season: 1, number: 101 } };
  const anime = { ...event, type: 'anime', episode: { season: 3, number: 1 } };
  await checkSimkl(async (_, { body }) => {
    assert.deepEqual(body, [{ type: 'anime', ids: { simkl: 8 }, season: 1, episode: 101 }]);
  }, anime, mapped);
});

test('a rejected SIMKL repair is never requeued after a long cooldown or manual retry', async (t) => {
  const open = await account(t);
  const event = watch();
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (input) => {
    if (new URL(input).pathname === '/sync/watched') return absent();
    if (++writes === 1) throw new TypeError('Lost response');
    return Response.json({ error: 'user_limit_exceeded' }, { status: 429, headers: { 'Retry-After': '3600' } });
  });
  let ws = await open();
  await ws.recordPlayback(event);
  const item = () => ws.status().events[0];
  await t.waitFor(() => assert.equal(item().targets.simkl, 'uncertain'));
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.ok(item().receipts.simkl.checkedAt));
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.equal(item().deliveryIssues.simkl, 'rate-limited'));
  ws = await open();
  await ws.route('/api/retry', { id: event.id });
  t.mock.timers.tick(3600000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, 2);
  assert.equal(item().targets.simkl, 'uncertain');
  assert.equal(item().receipts.simkl.state, 'missing');
});

test('a queued SIMKL repair expires before dispatch even if the workspace was offline', async (t) => {
  const sentAt = new Date(Date.now() - 31 * 60000).toISOString();
  const open = await account(t, {}, [{ ...watch(), watchedAt: sentAt, ids: { tmdb: '42' }, type: 'movies',
    targets: { simkl: 'pending' }, receipts: { simkl: { sentAt, state: 'checking', repaired: true } } }]);
  const requests = t.mock.method(globalThis, 'fetch', async () => accepted());
  const ws = await open();
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'uncertain'));
  assert.equal(ws.status().events[0].receipts.simkl.state, 'missing');
  assert.equal(requests.mock.callCount(), 0);
});

test('a late write response from a closed workspace cannot requeue a verified watch', async (t) => {
  const open = await account(t);
  const event = watch();
  const answer = Promise.withResolvers();
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (input) => {
    if (new URL(input).pathname === '/sync/watched') {
      return Response.json([{ simkl: 88, result: true, last_watched_at: event.watchedAt }]);
    }
    writes++;
    return answer.promise;
  });
  const ws = await open();
  await ws.recordPlayback(event);
  await t.waitFor(() => assert.equal(writes, 1));
  const restarted = await open();
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.equal(restarted.status().events[0].receipts.simkl.state, 'verified'));
  answer.resolve(Response.json({ error: 'rate_limit' }, { status: 429 }));
  await new Promise((resolve) => setImmediate(resolve));
  const final = await open();
  t.mock.timers.tick(60000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, 1);
  assert.equal(final.status().events[0].receipts.simkl.state, 'verified');
});

test('a due receipt gets a turn before fresh writes after a destination cooldown', async (t) => {
  const open = await account(t);
  const first = watch();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const path = new URL(input).pathname;
    calls.push(path);
    if (path === '/sync/watched') return Response.json([{ simkl: 88, result: true, last_watched_at: first.watchedAt }]);
    if (calls.length === 2) {
      return Response.json({ error: 'user_limit_exceeded' }, { status: 429, headers: { 'Retry-After': '600' } });
    }
    return accepted();
  });
  const ws = await open();
  await ws.recordPlayback(first);
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'sent'));
  t.mock.timers.tick(1200);
  await ws.recordPlayback({ ...watch(), tmdb: '43' });
  await t.waitFor(() => assert.equal(ws.status().events[0].deliveryIssues?.simkl, 'rate-limited'));
  t.mock.timers.tick(599999);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'sent'));
  assert.deepEqual(calls, ['/sync/history', '/sync/history', '/sync/watched', '/sync/history']);
});

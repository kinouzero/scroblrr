import { savedHistory } from './helpers/history.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { credentialCodec } from '../credentials.js';
import { openAccounts } from '../accounts.js';
import { CatalogRateLimitError, openCatalog } from '../catalog.js';
import { openWorkspace as openAccountWorkspace } from '../workspace.js';

const credentialKey = randomBytes(32);
const openWorkspace = (file, options) => openAccountWorkspace(file, { credentialKey, accountId: 'owner', ...options });

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-reliability-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const watch = () => ({ id: randomUUID(), title: 'Fixture', platform: 'Netflix', watchedAt: new Date().toISOString() });
const auth = () => ({ clientId: 'fixture', access: 'fixture-access', refresh: 'fixture-refresh', expiresAt: Date.now() + 600000 });
const settle = (workspace) => assert.rejects(workspace.route('/unknown', {}), { status: 404 });

test('connection tests use account or draft credentials without saving drafts or submitting watches', async (t) => {
  const file = join(await directory(t), 'state.json');
  const url = 'https://tracker.invalid/base';
  const other = 'https://second.invalid';
  await writeFile(file, JSON.stringify({ auth: auth() }));
  const calls = [];
  const fetcher = async (target, options) => {
    const { origin, pathname } = new URL(target);
    calls.push([origin + pathname, options.method ?? 'GET', options.headers.Authorization ?? options.headers['X-API-Key'],
      options.body, options.redirect, Boolean(options.signal)]);
    if (pathname === '/users/settings') return Response.json({ account: { id: 42 } });
    if (pathname === '/3/configuration') return Response.json({ images: { secure_base_url: 'https://example.invalid/' } });
    if (pathname.endsWith('/user/preferences/')) return Response.json({ preferences: { language: 'en' } });
    return new Response(null);
  };
  t.mock.method(globalThis, 'fetch', fetcher);
  const catalog = await openCatalog({ fetcher });
  const ws = await openWorkspace(file, { floppyUrls: [url, other], envFloppy: { url, key: 'saved' },
    envYamtrack: { url, token: 'saved-webhook-token' }, catalog });
  const test = (service, config) => ws.route('/api/connections/test', { service, config });
  const before = await readFile(file, 'utf8');
  for (const [service, config] of [['simkl'], ['floppy'], ['floppy', { url: other, apiKey: 'draft' }],
    ['yamtrack'], ['yamtrack', { url, token: 'draft-webhook-token' }], ['tmdb', { token: 'test-catalog-credential' }]]) {
    assert.deepEqual(await test(service, config), { ok: true });
  }
  assert.deepEqual(calls, [
    ['https://api.simkl.com/users/settings', 'GET', 'Bearer fixture-access', undefined, 'error', true],
    [url + '/api/v1/user/preferences/', 'GET', 'saved', undefined, 'error', true],
    [other + '/api/v1/user/preferences/', 'GET', 'draft', undefined, 'error', true],
    [url + '/webhook/jellyfin/saved-webhook-token', 'POST', undefined, '{"Event":"Test"}', 'error', true],
    [url + '/webhook/jellyfin/draft-webhook-token', 'POST', undefined, '{"Event":"Test"}', 'error', true],
    ['https://api.themoviedb.org/3/configuration', 'GET', 'Bearer test-catalog-credential', undefined, 'error', true],
  ]);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(ws.status().events, []);
  assert.equal(ws.status().catalogPersonal, false);
  assert.equal(ws.status().floppyUrl, url);
  await ws.route('/api/catalog', { token: 'test-catalog-credential' });
  assert.deepEqual(await test('tmdb'), { ok: true });
  assert.equal(calls.at(-1)[2], 'Bearer test-catalog-credential');
});

test('connection checks reject missing credentials, unknown services and untrusted destinations before fetching', async (t) => {
  const file = join(await directory(t), 'state.json');
  const url = 'https://tracker.invalid';
  const send = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  const ws = await openWorkspace(file, { floppyUrls: [url], yamtrackUrls: [url] });
  const test = (service, config) => ws.route('/api/connections/test', { service, config });
  for (const service of ['simkl', 'floppy', 'yamtrack', 'tmdb']) await assert.rejects(test(service), { status: 409 });
  await ws.route('/api/floppy', { url, apiKey: 'saved' });
  await assert.rejects(test('unknown'), { status: 400 });
  await assert.rejects(test('simkl', { token: 'external' }), { status: 400 });
  await assert.rejects(test('floppy', { url: 'https://unlisted.invalid', apiKey: 'key' }), { status: 400 });
  await assert.rejects(test('floppy', { url }), { status: 400 });
  await assert.rejects(test('yamtrack', { url, token: 'token-with-slash/invalid' }), { status: 400 });
  await assert.rejects(test('yamtrack', { url: url + '/elsewhere', token: 'fixture-webhook-token' }), { status: 400 });
  assert.equal(send.mock.callCount(), 0);
});

test('connection tests reject proxy login pages, sanitize upstream errors and honor throttling', async (t) => {
  const file = join(await directory(t), 'state.json');
  const url = 'https://tracker.invalid';
  let reply;
  const send = t.mock.method(globalThis, 'fetch', async () => reply());
  const ws = await openWorkspace(file, { floppyUrls: [url], envFloppy: { url, key: 'saved' },
    envYamtrack: { url, token: 'fixture-webhook-token' }, catalog: await openCatalog() });
  const test = (service, config) => ws.route('/api/connections/test', { service, config });
  reply = () => new Response('<html>login</html>');
  for (const service of ['floppy', 'yamtrack', 'tmdb']) {
    await assert.rejects(test(service, service === 'tmdb' ? { token: 'test-catalog-credential' } : undefined), { status: 502 });
  }
  reply = () => new Response('private response', { status: 401 });
  await assert.rejects(test('yamtrack'), (error) => error.status === 422 && !error.message.includes('private'));
  reply = () => { throw new TypeError('private request URL'); };
  await assert.rejects(test('floppy'), (error) => error.status === 502 && !error.message.includes('private'));
  reply = () => { throw new DOMException('timeout', 'TimeoutError'); };
  await assert.rejects(test('floppy'), { status: 504 });
  reply = () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  await assert.rejects(test('yamtrack'), { status: 429 });
  const count = send.mock.callCount();
  await assert.rejects(test('yamtrack'), { status: 429 });
  assert.equal(send.mock.callCount(), count);
  assert.equal(ws.status().deliverySchedule.yamtrack.retryAt, undefined);
});

test('a slow connection test cannot block history or report a stale success after disconnecting', async (t) => {
  const file = join(await directory(t), 'state.json');
  const url = 'https://tracker.invalid';
  const reply = Promise.withResolvers();
  const send = t.mock.method(globalThis, 'fetch', () => reply.promise);
  const ws = await openWorkspace(file, { floppyUrls: [url], envFloppy: { url, key: 'saved' } });
  const test = () => ws.route('/api/connections/test', { service: 'floppy' });
  const pending = test().catch((error) => error);
  await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
  try {
    await assert.rejects(test(), { status: 409 });
    await ws.route('/api/floppy', { disconnect: true });
    assert.equal(await ws.recordPlayback(watch(), true), true);
  } finally { reply.resolve(Response.json({ preferences: {} })); }
  assert.equal((await pending).status, 409);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(ws.status().floppy, false);
});

test('a SIMKL test shares an expiring token refresh with a real delivery', async (t) => {
  const file = join(await directory(t), 'state.json');
  await writeFile(file, JSON.stringify({ auth: { ...auth(), expiresAt: 0 } }));
  const release = Promise.withResolvers();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url.pathname);
    if (url.pathname === '/oauth2/token') {
      await release.promise;
      return Response.json({ access_token: 'fresh', refresh_token: 'updated', expires_in: 3600, scope: 'media:read media:write' });
    }
    assert.equal(options.headers.Authorization, 'Bearer fresh');
    if (url.pathname === '/users/settings') return Response.json({ account: { id: 123 } });
    return Response.json({ added: { movies: 1, shows: 0, episodes: 0 }, not_found: {} });
  });
  const ws = await openWorkspace(file, { floppyUrls: [] });
  const test = ws.route('/api/connections/test', { service: 'simkl' });
  await ws.recordPlayback({ ...watch(), tmdb: '45' });
  await settle(ws);
  release.resolve();
  assert.deepEqual(await test, { ok: true });
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'sent'));
  assert.deepEqual(calls.sort(), ['/oauth2/token', '/sync/history', '/users/settings']);
});

test('a SIMKL test reports invalid authorization without disconnecting the account', async (t) => {
  const file = join(await directory(t), 'state.json');
  await writeFile(file, JSON.stringify({ auth: { ...auth(), expiresAt: 0 } }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
  const ws = await openWorkspace(file, { floppyUrls: [] });
  const before = await readFile(file, 'utf8');
  await assert.rejects(ws.route('/api/connections/test', { service: 'simkl' }), { status: 422 });
  assert.equal(ws.status().connected, true);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('a stalled SIMKL write cannot delay local history or deliveries to other trackers', async (t) => {
  const file = join(await directory(t), 'state.json');
  const url = 'https://tracker.invalid';
  await writeFile(file, JSON.stringify({ auth: auth() }));
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sent = { simkl: [], floppy: [], yamtrack: [] };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const body = JSON.parse(options.body);
    if (new URL(input).hostname === 'api.simkl.com') {
      sent.simkl.push(body.movies[0].ids.tmdb);
      started.resolve();
      await release.promise;
      return Response.json({ added: { movies: 1, shows: 0, episodes: 0 }, not_found: {} });
    }
    if (body.Item) sent.yamtrack.push(body.Item.ProviderIds.Tmdb);
    else sent.floppy.push(body.ids.tmdb);
    return Response.json({ detail: 'accepted' });
  });
  const ws = await openWorkspace(file, { floppyUrls: [url], envFloppy: { url, key: 'fixture' },
    envYamtrack: { url, token: 'fixture-webhook-token' } });
  const first = { ...watch(), tmdb: '41' };
  const second = { ...watch(), tmdb: '42' };
  await ws.recordPlayback(first);
  await started.promise;
  const save = ws.recordPlayback(second);
  try {
    await t.waitFor(() => assert.ok(ws.status().events.length === 2 &&
      ws.status().events.every(e => e.targets.floppy === 'sent' && e.targets.yamtrack === 'sent')), { timeout: 1000 });
    assert.equal(await save, true);
    assert.equal(await ws.recordPlayback(first), false);
    const { events } = savedHistory(file);
    assert.equal(events.find(e => e.id === first.id).targets.simkl, 'dispatching');
    assert.equal(events.find(e => e.id === second.id).targets.simkl, 'pending');
    assert.deepEqual(sent, { simkl: ['41'], floppy: ['41', '42'], yamtrack: ['41', '42'] });
  } finally {
    release.resolve();
    await save;
  }
  await t.waitFor(() => assert.ok(ws.status().events.every(e => e.targets.simkl === 'sent')), { timeout: 3500 });
  assert.deepEqual(sent.simkl, ['41', '42']);
  const { events } = savedHistory(file);
  assert.ok(events.every(e => Object.values(e.targets).every(status => status === 'sent')));
});

test('a restart never replays interrupted SIMKL or Yamtrack writes', async (t) => {
  const file = join(await directory(t), 'state.json');
  const url = 'https://tracker.invalid';
  const event = { ...watch(), ids: { tmdb: '42' }, type: 'movies',
    targets: { simkl: 'dispatching', yamtrack: 'dispatching', floppy: 'pending' } };
  await writeFile(file, JSON.stringify({ auth: auth(), events: [event] }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    calls.push(new URL(input).pathname);
    return Response.json({ detail: 'accepted' });
  });
  const options = { floppyUrls: [url], envFloppy: { url, key: 'fixture' },
    envYamtrack: { url, token: 'fixture-webhook-token' } };
  const ws = await openWorkspace(file, options);
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.floppy, 'sent'));
  const reopened = await openWorkspace(file, options);
  assert.deepEqual(reopened.status().events[0].targets, { simkl: 'uncertain', yamtrack: 'uncertain', floppy: 'sent' });
  assert.deepEqual(calls, ['/api/v1/scrobble/']);
});

test('a late SIMKL token refresh cannot restore a disconnected account or submit history', async (t) => {
  const file = join(await directory(t), 'state.json');
  await writeFile(file, JSON.stringify({ auth: { ...auth(), expiresAt: 0 } }));
  const refresh = Promise.withResolvers();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url.pathname);
    if (url.pathname === '/oauth2/token') await refresh.promise;
    return Response.json({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600, scope: 'media:write' });
  });
  const ws = await openWorkspace(file, { floppyUrls: [] });
  await ws.recordPlayback({ ...watch(), tmdb: '42' });
  await t.waitFor(() => assert.deepEqual(calls, ['/oauth2/token']));
  await ws.route('/api/disconnect', {});
  refresh.resolve();
  await t.waitFor(() => assert.ok(ws.status().events[0].deliveryIssues?.simkl));
  assert.equal((await openWorkspace(file, { floppyUrls: [] })).status().connected, false);
  assert.deepEqual(calls, ['/oauth2/token', '/oauth2/revoke']);
});

test('late arrivals sort before pagination and the old library is archived once without credentials', async (t) => {
  const dir = await directory(t);
  const file = join(dir, 'state.json');
  const library = { items: ['fixture'] };
  const events = Array.from({ length: 20 }, (_, i) => ({ ...watch(), watchedAt: new Date(i * 1000).toISOString(), targets: {} }));
  await writeFile(file, JSON.stringify({ auth: auth(), library, events, simklWriteAt: Date.now() + 3600000 }));
  const ws = await openWorkspace(file, { floppyUrls: [] });
  const earlier = { ...watch(), tmdb: 42, watchedAt: new Date(500).toISOString() };
  await ws.recordPlayback(earlier);
  const reopened = await openWorkspace(file, { floppyUrls: [] });
  assert.equal(reopened.status({ source: 'all', page: 1 }).historyPage.items.at(-1).id, earlier.id);
  assert.equal(reopened.status({ source: 'all', page: 2 }).historyPage.items[0].id, events[0].id);
  const archives = (await readdir(dir)).filter((name) => name.includes('.legacy-'));
  assert.equal(archives.length, 1);
  assert.deepEqual(JSON.parse(await readFile(join(dir, archives[0]))), { library });
  assert.equal(JSON.parse(await readFile(file)).library, undefined);
});

test('queued watches stay with the original connections across replacement and restart', async (t) => {
  const file = join(await directory(t), 'state.json');
  const urls = ['https://first.invalid', 'https://other.invalid'];
  const options = { floppyUrls: urls, yamtrackUrls: urls };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(new URL(url).hostname);
    return Response.json({ detail: 'accepted' });
  });
  await writeFile(file, JSON.stringify({ auth: auth() }));
  const ws = await openWorkspace(file, options);
  await ws.route('/api/floppy', { url: urls[0], apiKey: 'fixture' });
  await ws.route('/api/yamtrack', { url: urls[0], token: 'fixture-original-token' });
  const item = watch();
  await ws.recordPlayback(item, true);
  await ws.route('/api/floppy', { disconnect: true });
  await ws.route('/api/floppy', { url: urls[1], apiKey: 'fixture' });
  await ws.route('/api/yamtrack', { url: urls[0], token: 'fixture-different-token' });
  await ws.route('/api/disconnect', {});
  assert.deepEqual(calls, ['api.simkl.com']);
  calls.length = 0;
  const codec = credentialCodec(credentialKey, 'owner');
  const { state } = codec.open(JSON.parse(await readFile(file)));
  await writeFile(file, JSON.stringify(codec.seal({ ...state, auth: auth() })));
  const reopened = await openWorkspace(file, options);
  await reopened.recordPlayback({ ...item, tmdb: 42 });
  await settle(reopened);
  const saved = reopened.status().events[0];
  assert.deepEqual(saved.targets, { floppy: 'connection-changed', simkl: 'connection-changed', yamtrack: 'connection-changed' });
  assert.equal(saved.bindings, undefined);
  assert.deepEqual(calls, []);
  await reopened.route('/api/floppy', { url: urls[0], apiKey: 'fixture' });
  await t.waitFor(() => assert.equal(reopened.status().events[0].targets.floppy, 'sent'));
  assert.deepEqual(calls, ['first.invalid']);
});

test('normal SIMKL refresh retains the binding and a zero-add response is never resent', async (t) => {
  const file = join(await directory(t), 'state.json');
  await writeFile(file, JSON.stringify({ auth: { ...auth(), expiresAt: 0 } }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url.pathname);
    if (url.pathname === '/oauth2/token') return Response.json({ access_token: 'new', refresh_token: 'new-refresh',
      expires_in: 3600, scope: 'media:write' });
    return Response.json({ added: { movies: 0, episodes: 0, shows: 0 }, not_found: { movies: [], shows: [], episodes: [] } });
  });
  const ws = await openWorkspace(file, { floppyUrls: [] });
  const item = { ...watch(), tmdb: '123' };
  await ws.recordPlayback(item);
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'unchanged'));
  const reopened = await openWorkspace(file, { floppyUrls: [] });
  assert.equal(await reopened.recordPlayback(item), false);
  assert.equal(reopened.status().events[0].targets.simkl, 'unchanged');
  assert.deepEqual(calls, ['/oauth2/token', '/sync/history']);
});

test('a temporary SIMKL refresh failure defers the original write across restart', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  await writeFile(file, JSON.stringify({ auth: { ...auth(), expiresAt: 0 } }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url.pathname);
    if (calls.length === 1) return new Response(null, { status: 503 });
    if (url.pathname === '/oauth2/token') return Response.json({ access_token: 'new', refresh_token: 'new-refresh',
      expires_in: 3600, scope: 'media:write' });
    return Response.json({ added: { movies: 1, episodes: 0, shows: 0 }, not_found: {} });
  });
  const shutdown = new AbortController();
  const ws = await openWorkspace(file, { floppyUrls: [], shutdownSignal: shutdown.signal });
  const item = { ...watch(), tmdb: '123' };
  await ws.recordPlayback(item);
  await t.waitFor(() => assert.equal(ws.status().events[0].deliveryIssues?.simkl, 'unavailable'));
  assert.equal(ws.status().events[0].targets.simkl, 'pending');
  shutdown.abort();
  const reopened = await openWorkspace(file, { floppyUrls: [] });
  const retryAt = Date.parse(reopened.status().deliverySchedule.simkl.retryAt);
  assert.ok(retryAt >= now + 60000);
  t.mock.timers.tick(retryAt - now - 1);
  await settle(reopened);
  assert.deepEqual(calls, ['/oauth2/token']);
  t.mock.timers.tick(1);
  await t.waitFor(() => assert.equal(reopened.status().events[0].targets.simkl, 'sent'));
  assert.equal(reopened.status().events[0].id, item.id);
  assert.deepEqual(calls, ['/oauth2/token', '/oauth2/token', '/sync/history']);
});

test('a SIMKL 401 followed by a refresh timeout remains retryable until the write succeeds', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  await writeFile(file, JSON.stringify({ auth: auth() }));
  let refreshes = 0;
  let accepted = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname === '/oauth2/token') {
      if (++refreshes === 1) throw new DOMException('Timed out', 'TimeoutError');
      return Response.json({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600, scope: 'media:write' });
    }
    if (options.headers.Authorization !== 'Bearer new') return new Response(null, { status: 401 });
    accepted++;
    return Response.json({ added: { movies: 1, episodes: 0, shows: 0 }, not_found: {} });
  });
  const ws = await openWorkspace(file, { floppyUrls: [] });
  await ws.recordPlayback({ ...watch(), tmdb: '123' });
  await t.waitFor(() => assert.equal(ws.status().events[0].deliveryIssues?.simkl, 'network'));
  assert.equal(ws.status().events[0].targets.simkl, 'pending');
  assert.equal(accepted, 0);
  t.mock.timers.tick(300000);
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'sent'));
  assert.equal(accepted, 1);
  assert.equal(refreshes, 2);
});

test('ambiguous SIMKL history responses stay protected from retries while explicit rejections can be retried', async (t) => {
  const dir = await directory(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  for (const [result, expected] of [['invalid', 'uncertain'], [503, 'uncertain'], [400, 'failed']]) {
    const file = join(dir, String(result));
    await writeFile(file, JSON.stringify({ auth: auth() }));
    let posts = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      if (++posts > 1) return Response.json({ added: { movies: 1, episodes: 0, shows: 0 }, not_found: {} });
      return result === 'invalid' ? new Response('incomplete') : new Response(null, { status: result });
    });
    const ws = await openWorkspace(file, { floppyUrls: [] });
    const item = { ...watch(), tmdb: '123' };
    await ws.recordPlayback(item);
    await t.waitFor(() => assert.ok(ws.status().events[0].deliveryIssues?.simkl));
    assert.equal(ws.status().events[0].targets.simkl, expected);
    const reopened = await openWorkspace(file, { floppyUrls: [] });
    await reopened.route('/api/retry', { id: item.id });
    t.mock.timers.tick(60000);
    if (expected === 'failed') await t.waitFor(() => assert.equal(reopened.status().events[0].targets.simkl, 'sent'));
    else assert.equal(reopened.status().events[0].targets.simkl, 'uncertain');
    assert.equal(posts, expected === 'failed' ? 2 : 1);
    globalThis.fetch.mock.restore();
  }
});

test('a private interval remains a boundary between public sessions after restart', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const ws = await openWorkspace(file, { floppyUrls: [] });
  await ws.route('/api/private', { minutes: 15 });
  t.mock.timers.tick(1000);
  await ws.route('/api/private', { minutes: 0 });
  const reopened = await openWorkspace(file, { floppyUrls: [] });
  assert.equal(reopened.isPrivate(now - 1), false);
  assert.equal(reopened.isPrivate(now + 1000), false);
  assert.equal(reopened.isPrivate(now + 2000, now - 1), true);
  assert.equal(reopened.isPrivate(now + 2000, now + 1000), false);
});

test('the TVDB schedule selects only eligible series and preserves a provider cooldown across restart', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const sample = { ...watch(), platform: 'Crunchyroll', ids: { tmdb: '44' }, episode: { season: 1, number: 2 },
    targets: { simkl: 'missing-id' }, bindings: { simkl: 'original' } };
  const events = [
    { ...sample, id: randomUUID(), title: 'Reconnected', bindings: { simkl: 'new' } },
    { ...sample, id: randomUUID(), title: 'Expired', watchedAt: new Date(now - 31 * 86400000).toISOString() },
    { ...sample, id: randomUUID(), title: 'After deadline', watchedAt: new Date(now - 30 * 86400000 + 1000).toISOString(), tvdbRetryAt: now + 1000 },
    { ...sample, id: randomUUID(), title: 'Later', tvdbRetryAt: now + 50000 },
    { ...sample, title: 'Due', tvdbRetryAt: now + 3000 },
  ];
  await writeFile(file, JSON.stringify({ auth: { ...auth(), connectionId: 'original' }, events }));
  const calls = [];
  const catalog = { resolver() {}, tvdbForSeries: async (title) => {
    calls.push(title);
    throw new CatalogRateLimitError(now + 900000);
  } };
  const ws = await openWorkspace(file, { floppyUrls: [], catalog });
  t.mock.timers.tick(2999);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  const find = (service) => service.status().events.find((item) => item.id === sample.id);
  await t.waitFor(() => assert.equal(find(ws).simklLookup.retryAt, new Date(now + 900000).toISOString()));
  assert.deepEqual(calls, ['Due']);
  const reopened = await openWorkspace(file, { floppyUrls: [], catalog });
  await assert.rejects(reopened.route('/api/history', { id: sample.id, action: 'identify', revision: find(reopened).revision }),
    { status: 429 });
  assert.deepEqual(calls, ['Due']);
});

test('Crunchyroll can recover a missing TVDB ID independently after restart', async (t) => {
  const file = join(await directory(t), 'state.json');
  const claim = (value) => ({ mainsnak: { datavalue: { value } } });
  const catalog = await openCatalog({ fetcher: async (url) => {
    if (url.searchParams.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q42' }] });
    return Response.json({ entities: { Q42: { labels: { en: { value: 'Fixture' } }, claims: {
      P4983: [claim('44')], P345: [claim('tt1234567')], P4835: [claim('25')],
    } } } });
  } });
  assert.equal(await catalog.tvdbForSeries('Fixture', '43'), undefined);
  await writeFile(file, JSON.stringify({ auth: auth(), simklWriteAt: Date.now() + 60000 }));
  const ws = await openWorkspace(file, { floppyUrls: [] });
  await ws.recordPlayback({ ...watch(), platform: 'Crunchyroll', tmdb: '44', episode: { season: 1, number: 2 } });
  await settle(ws);
  assert.equal(ws.status().events[0].targets.simkl, 'missing-id');
  assert.equal(ws.status().events[0].simklLookup.kind, 'series');
  const reopened = await openWorkspace(file, { floppyUrls: [], catalog });
  for (let i = 0; i < 100 && !reopened.status().events[0].ids.tvdb; i++) await delay(10);
  assert.deepEqual(reopened.status().events[0].ids, { tmdb: '44', tvdb: '25' });
  assert.equal(reopened.status().events[0].targets.simkl, 'pending');
});

test('SIMKL retries missing anime numbering across restart without resending to other trackers', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const url = 'https://tracker.invalid';
  const options = { floppyUrls: [url], envFloppy: { url, key: 'fixture' } };
  await writeFile(file, JSON.stringify({ auth: { ...auth(), expiresAt: now + 86400000 } }));
  const calls = [];
  const writes = [];
  let aired = false;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const path = new URL(input).pathname;
    calls.push(path);
    if (path === '/api/v1/scrobble/') return Response.json({ detail: 'accepted' });
    if (path === '/search/id') return Response.json([{ type: 'anime', ids: { simkl: 21 } }]);
    if (path === '/anime/21') return Response.json({ type: 'anime', ids: { simkl: 21, tmdb: '42', tvdb: '43' } });
    if (path === '/anime/episodes/21') return Response.json([{ aired, episode: 12, tvdb: { season: 2, episode: 3 } }]);
    if (path === '/sync/history') {
      writes.push(JSON.parse(options.body));
      return Response.json({ added: { episodes: 1, shows: 0, movies: 0 }, not_found: {} });
    }
    throw new Error('Unexpected request');
  });
  const item = { ...watch(), platform: 'Crunchyroll', tmdb: '42', tvdb: '43', episode: { season: 2, number: 3 } };
  const ws = await openWorkspace(file, options);
  await ws.recordPlayback(item);
  await t.waitFor(() => assert.deepEqual(ws.status().events[0].targets, { simkl: 'missing-id', floppy: 'sent' }));
  const [pending] = ws.status().events;
  assert.deepEqual(pending.targets, { simkl: 'missing-id', floppy: 'sent' });
  assert.deepEqual(pending.simklLookup, { kind: 'episode', retryAt: new Date(now + 600000).toISOString() });
  assert.equal(writes.length, 0);
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now + 599999 });
  const reopened = await openWorkspace(file, options);
  await settle(reopened);
  assert.equal(calls.filter(p => p === '/search/id').length, 1);
  t.mock.timers.tick(1);
  await t.waitFor(() => assert.equal(reopened.status().events[0].simklLookup?.retryAt, new Date(now + 1800000).toISOString()));
  aired = true;
  t.mock.timers.tick(1200000);
  await t.waitFor(() => assert.equal(reopened.status().events[0].targets.simkl, 'sent'));
  assert.equal(reopened.status().events[0].simklLookup, undefined);
  t.mock.timers.tick(86400000);
  await settle(reopened);
  assert.equal(calls.filter(p => p === '/api/v1/scrobble/').length, 1);
  assert.deepEqual(writes, [{ anime: [{ ids: { simkl: 21 }, watched_at: item.watchedAt,
    seasons: [{ number: 1, episodes: [{ number: 12 }] }] }] }]);
});

test('a requested SIMKL mapping bypasses its own delay while honoring the account cooldown', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const event = { ...watch(), platform: 'Crunchyroll', ids: { tmdb: '44', tvdb: '25' },
    episode: { season: 1, number: 2 }, targets: { simkl: 'missing-id', floppy: 'sent' },
    mappingRetry: { attempts: 2, at: now + 3600000 } };
  await writeFile(file, JSON.stringify({ auth: auth(), simklWriteAt: now + 5000, events: [event] }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url.pathname);
    return Response.json([]);
  });
  const ws = await openWorkspace(file, { floppyUrls: [] });
  await ws.route('/api/history', { id: event.id, revision: ws.status().events[0].revision, action: 'identify' });
  assert.equal(ws.status().events[0].simklLookup.retryAt, new Date(now + 5000).toISOString());
  assert.deepEqual(calls, []);
  t.mock.timers.tick(5000);
  await t.waitFor(() => assert.equal(ws.status().events[0].simklLookup?.retryAt, new Date(now + 5000 + 2400000).toISOString()));
  assert.deepEqual(calls, ['/search/id']);
  assert.equal(ws.status().events[0].targets.floppy, 'sent');
});

test('legacy SIMKL mapping retries honor quotas, expiry and the original connection', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const event = { ...watch(), watchedAt: new Date(now - 8 * 86400000).toISOString(),
    platform: 'Crunchyroll', ids: { tmdb: '44', tvdb: '25' },
    episode: { season: 1, number: 2 }, targets: { simkl: 'missing-id' } };
  await writeFile(file, JSON.stringify({ auth: { ...auth(), connectionId: 'original', expiresAt: now + 86400000 },
    simklWriteAt: now + 5000, events: [event, { ...event, id: randomUUID(), bindings: { simkl: 'other' } },
      { ...event, id: randomUUID(), watchedAt: new Date(now - 30 * 86400000).toISOString() }] }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url.pathname);
    return Response.json({ error: 'user_limit_exceeded' }, { status: 429, headers: { 'Retry-After': '3600' } });
  });
  const ws = await openWorkspace(file, { floppyUrls: [] });
  await settle(ws);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(5000);
  await t.waitFor(() => assert.equal(ws.status().events[0].deliveryIssues?.simkl, 'rate-limited'));
  const [waiting, changed, expired] = ws.status().events;
  assert.deepEqual(calls, ['/search/id']);
  assert.equal(waiting.simklLookup.retryAt, new Date(now + 3605000).toISOString());
  assert.equal(changed.targets.simkl, 'connection-changed');
  assert.equal(changed.simklLookup, undefined);
  assert.equal(expired.simklLookup.expired, true);
  t.mock.timers.tick(3599999);
  await settle(ws);
  assert.equal(calls.length, 1);
});

test('a temporary SIMKL lookup failure retries, but a lost history response does not', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  await writeFile(file, JSON.stringify({ auth: { ...auth(), expiresAt: now + 86400000 } }));
  const ws = await openWorkspace(file, { floppyUrls: [] });
  let lookups = 0;
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.pathname === '/search/id') {
      if (++lookups === 1) return new Response(null, { status: 503 });
      return Response.json([{ type: 'anime', ids: { simkl: 21 } }]);
    }
    if (url.pathname === '/anime/21') return Response.json({ type: 'anime', ids: { simkl: 21, tmdb: '42', tvdb: '43' } });
    if (url.pathname === '/anime/episodes/21') return Response.json([{ aired: true, episode: 12, tvdb: { season: 2, episode: 3 } }]);
    if (url.pathname === '/sync/history') posts++;
    throw new TypeError('Connection lost');
  });
  await ws.recordPlayback({ ...watch(), platform: 'Crunchyroll', tmdb: '42', tvdb: '43', episode: { season: 2, number: 3 } });
  await t.waitFor(() => assert.equal(ws.status().events[0].deliveryIssues?.simkl, 'unavailable'));
  assert.equal(posts, 0);
  t.mock.timers.tick(600000);
  await t.waitFor(() => assert.equal(ws.status().events[0].targets.simkl, 'uncertain'));
  await ws.route('/api/retry', { id: ws.status().events[0].id });
  assert.equal(ws.status().events[0].simklLookup, undefined);
  t.mock.timers.tick(86400000);
  await settle(ws);
  assert.equal(lookups, 2);
  assert.equal(posts, 1);
});

test('legacy password parameters upgrade only on a successful login and persist across restart', async (t) => {
  const dir = await directory(t);
  const file = join(dir, 'accounts.json');
  const password = 'example-local-password';
  const salt = 'test-salt';
  const hash = scryptSync(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 67108864 }).toString('hex');
  await writeFile(file, JSON.stringify([{ id: randomUUID(), username: 'owner', provider: 'local', password: { hash, salt } }]));
  const accounts = await openAccounts(dir, {});
  const req = { socket: {}, headers: {} };
  const res = { appendHeader() {} };
  await assert.rejects(accounts.login(req, res, { username: 'owner', password: 'wrong-password' }), { status: 401 });
  assert.equal(JSON.parse(await readFile(file))[0].password.version, undefined);
  await accounts.login(req, res, { username: 'owner', password });
  const updated = JSON.parse(await readFile(file))[0].password;
  assert.equal(updated.version, 2);
  assert.notEqual(updated.hash, hash);
  await (await openAccounts(dir, {})).login(req, res, { username: 'owner', password });
});

test('a slow catalog check cannot block private mode or overwrite a later disconnect', async (t) => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const catalog = { resolver: (token) => token && (() => {}), connect: async () => {
    started.resolve();
    await gate.promise;
    return 'fixture';
  } };
  const ws = await openWorkspace(join(await directory(t), 'state.json'), { floppyUrls: [], catalog });
  const connecting = ws.route('/api/catalog', { token: 'fixture' }).catch((error) => error);
  await started.promise;
  try {
    const privacy = ws.route('/api/private', { minutes: 15 });
    const disconnect = ws.route('/api/catalog', { disconnect: true });
    const result = await Promise.race([Promise.all([privacy, disconnect]), delay(500, null)]);
    assert.ok(result?.[0].privateUntil);
    assert.equal(result[1].catalogPersonal, false);
  } finally { gate.resolve(); }
  assert.equal((await connecting).status, 409);
  assert.equal(ws.status().catalogPersonal, false);
});

test('the dashboard learns about a SIMKL device code expiry even without player traffic', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    device_code: 'fixture', user_code: 'ABCD-1234', expires_in: 3, interval: 5,
  }));
  const pending = [];
  let ws;
  ws = await openWorkspace(join(await directory(t), 'state.json'), {
    floppyUrls: [], onChange: () => { if (ws) pending.push(Boolean(ws.status().pending)); },
  });
  await ws.route('/api/connect', { clientId: 'fixture-client' });
  t.mock.timers.tick(3000);
  assert.deepEqual(pending, [true, false]);
  assert.match(ws.status().error, /expiré/);
});

test('a SIMKL device poll can be cancelled while waiting without delaying local history or restoring access', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.pathname === '/oauth2/device') return Response.json({
      device_code: 'fixture', user_code: 'ABCD-1234', expires_in: 60, interval: 5,
    });
    assert.equal(url.pathname, '/oauth2/token');
    started.resolve();
    await gate.promise;
    return Response.json({ access_token: 'fixture', refresh_token: 'fixture', scope: 'media:write', expires_in: 600 });
  });
  const file = join(await directory(t), 'state.json');
  const ws = await openWorkspace(file, { floppyUrls: [] });
  await ws.route('/api/connect', { clientId: 'fixture-client' });
  t.mock.timers.tick(5000);
  await started.promise;
  try {
    const saved = ws.recordPlayback({ ...watch(), tmdb: '42' });
    const disconnected = ws.route('/api/disconnect', {});
    assert.equal(await Promise.race([saved, delay(500, false)]), true);
    assert.equal((await disconnected).pending, undefined);
  } finally { gate.resolve(); }
  await new Promise((resolve) => setImmediate(resolve));
  await settle(ws);
  const reopened = await openWorkspace(file, { floppyUrls: [] });
  assert.equal(reopened.status().connected, false);
  assert.deepEqual(reopened.status().events[0].targets, {});
});

test('SIMKL revocation permits local saves but blocks new remote writes until the outcome is known', async (t) => {
  for (const succeeds of [true, false]) {
    const file = join(await directory(t), 'state.json');
    await writeFile(file, JSON.stringify({ auth: auth() }));
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const calls = [];
    const remote = t.mock.method(globalThis, 'fetch', async (url) => {
      calls.push(url.pathname);
      if (url.pathname === '/oauth2/revoke') {
        started.resolve();
        await gate.promise;
        return Response.json({}, { status: succeeds ? 200 : 503 });
      }
      return Response.json({ added: { movies: 1, shows: 0, episodes: 0 }, not_found: {} });
    });
    const ws = await openWorkspace(file, { floppyUrls: [] });
    const disconnected = ws.route('/api/disconnect', {});
    await started.promise;
    try {
      const local = ws.recordPlayback({ ...watch(), tmdb: '42' });
      assert.equal(await Promise.race([local, delay(500, false)]), true);
      assert.deepEqual(calls, ['/oauth2/revoke']);
    } finally { gate.resolve(); }
    if (succeeds) {
      assert.equal((await disconnected).connected, false);
      assert.equal(calls.length, 1);
    } else {
      await assert.rejects(disconnected, { status: 503 });
      await t.waitFor(() => assert.equal(ws.status().events[0]?.targets.simkl, 'sent'));
      assert.deepEqual(calls, ['/oauth2/revoke', '/sync/history']);
    }
    remote.mock.restore();
  }
});

test('SIMKL authorization survives a pending response and keeps concurrent local preferences', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.pathname === '/oauth2/device') return Response.json({
      device_code: 'fixture', user_code: 'ABCD-1234', expires_in: 60, interval: 5,
    });
    if (++polls === 1) return Response.json({ error: 'authorization_pending' }, { status: 400 });
    return Response.json({ access_token: 'fixture', refresh_token: 'fixture', scope: 'media:write', expires_in: 600 });
  });
  const file = join(await directory(t), 'state.json');
  const ws = await openWorkspace(file, { floppyUrls: [] });
  await ws.route('/api/connect', { clientId: 'fixture-client' });
  t.mock.timers.tick(5000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ws.status().pending.code, 'ABCD-1234');
  await ws.route('/api/notifications', { identificationAlerts: true });
  t.mock.timers.tick(5000);
  await t.waitFor(() => assert.equal(ws.status().connected, true));
  assert.equal(ws.status().pending, undefined);
  const reopened = await openWorkspace(file, { floppyUrls: [] });
  assert.equal(reopened.status().connected, true);
  assert.equal(reopened.status().identificationAlerts, true);
});

for (const mode of ['scheduled', 'requested']) {
  test(`a ${mode} partial anime retry passes the episode evidence and sends only the missing destination`, async (t) => {
    const file = join(await directory(t), 'state.json');
    const event = { ...watch(), platform: 'Crunchyroll', ids: { tmdb: '44' }, type: 'tv', duration: 1420,
      episode: { season: 1, number: 2 }, targets: { simkl: 'missing-id', floppy: 'sent' },
      tvdbRetryAt: mode === 'requested' ? Date.now() + 600000 : 0 };
    event.receipts = { floppy: { state: 'acknowledged', sentAt: event.watchedAt } };
    await writeFile(file, JSON.stringify({ auth: auth(), events: [event] }));
    const lookups = [];
    const catalog = { resolver() {}, tvdbForSeries: async (...args) => { lookups.push(args); return '25'; } };
    const writes = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url.pathname === '/search/id') return Response.json([{ type: 'anime', ids: { simkl: 21 } }]);
      if (url.pathname === '/anime/21') return Response.json({ type: 'anime', ids: { simkl: 21, tmdb: '44', tvdb: '25' } });
      if (url.pathname === '/anime/episodes/21') return Response.json([{ aired: true, episode: 3, tvdb: { season: 1, episode: 2 } }]);
      writes.push([url.pathname, JSON.parse(init.body)]);
      return Response.json({ added: { episodes: 1, movies: 0, shows: 0 }, not_found: {} });
    });
    const ws = await openWorkspace(file, { floppyUrls: [], catalog });
    const current = () => ws.status().events[0];
    if (mode === 'requested') {
      assert.equal(lookups.length, 0);
      await ws.route('/api/history', { id: event.id, revision: current().revision, action: 'identify' });
    }
    await t.waitFor(() => assert.equal(current().targets.simkl, 'sent'));
    assert.deepEqual(lookups, [[event.title, '44', { platform: event.platform, episode: event.episode, duration: 1420 }]]);
    assert.deepEqual(writes, [['/sync/history', { anime: [{ ids: { simkl: 21 }, watched_at: event.watchedAt,
      seasons: [{ number: 1, episodes: [{ number: 3 }] }] }] }]]);
    assert.equal(current().receipts.floppy.state, 'acknowledged');
    assert.equal(current().receipts.floppy.sentAt, event.watchedAt);
  });
}

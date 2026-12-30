import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../workspace.js';
import { metricsEndpoint, webhookConfig } from '../operations.js';

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-operations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const watch = () => ({ id: randomUUID(), title: 'Fixture', tmdb: '42',
  platform: 'Netflix', watchedAt: new Date().toISOString() });

test('metrics and webhook are opt-in and fail closed on invalid configuration', async (t) => {
  const config = ['SCROBLRR_WEBHOOK_OWNER', 'SCROBLRR_WEBHOOK_URL', 'SCROBLRR_WEBHOOK_SECRET'];
  const original = process.env;
  process.env = { ...original };
  t.after(() => { process.env = original; });
  for (const key of config) {
    delete process.env[key];
    delete process.env[key + '_FILE'];
  }
  assert.equal(await webhookConfig(), undefined);
  const secret = randomBytes(32).toString('hex');
  process.env.SCROBLRR_WEBHOOK_SECRET = secret;
  process.env.SCROBLRR_WEBHOOK_OWNER = 'owner';
  for (const url of ['http://example.org/', 'https://owner@example.org/', 'https://example.org/#fragment']) {
    process.env.SCROBLRR_WEBHOOK_URL = url;
    await assert.rejects(webhookConfig(), /fixed HTTPS/);
  }
  process.env.SCROBLRR_WEBHOOK_URL = 'https://example.org/';
  const config1 = await webhookConfig();
  assert.ok(config1.binding);
  process.env.SCROBLRR_WEBHOOK_URL = 'https://example.org/new';
  assert.notEqual(config1.binding, (await webhookConfig()).binding);
  assert.throws(() => metricsEndpoint('short'));
  assert.equal(metricsEndpoint().authorized('Bearer undefined'), false);
  const metrics = metricsEndpoint(secret);
  assert.equal(metrics.authorized('Bearer ' + secret), true);
  assert.equal(metrics.authorized('Bearer ' + secret + 'a'), false);
  metrics.observe('webhook.failed');
  metrics.observe('Private session');
  const output = metrics.render({ state: 'stalled', restarts: 2, lastSignalAt: 123000 });
  assert.match(output, /scroblrr_collector_up 0\n/);
  assert.match(output, /scroblrr_collector_restarts_total 2\n/);
  assert.match(output, /scroblrr_webhook_errors_total 1\n/);
  assert.doesNotMatch(output, /Private session/);
});

test('outgoing jobs are signed, idempotent and bound to the original destination across restarts', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const credentialKey = randomBytes(32);
  const secret = randomBytes(32).toString('hex');
  const create = async (binding) => {
    const stop = new AbortController();
    t.after(() => stop.abort());
    const service = await openWorkspace(file, { accountId: 'owner', credentialKey, floppyUrls: [],
      shutdownSignal: stop.signal, webhook: { url: 'https://example.org/' + binding, secret, binding } });
    return { service, stop };
  };
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push({ url, ...options });
    if (sent.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
    return new Response(null, { status: 204 });
  });
  const original = await create('first');
  const item = watch();
  const unresolved = watch();
  await original.service.recordPlayback({ ...unresolved, tmdb: undefined }, true);
  await original.service.recordPlayback(item);
  assert.equal(await original.service.recordPlayback(item), false);
  assert.equal(original.service.status().events[0].bindings, undefined);
  t.mock.timers.tick(0);
  await t.waitFor(() => assert.equal(sent.length, 1));
  const { headers, body, redirect } = sent[0];
  assert.equal(redirect, 'manual');
  assert.equal(headers['Idempotency-Key'], item.id);
  const signature = createHmac('sha256', secret).update(headers['Scroblrr-Timestamp'] + '.' + body).digest('hex');
  assert.equal(headers['Scroblrr-Signature'], 'sha256=' + signature);
  assert.equal(JSON.parse(body).type, 'watch.completed');
  assert.doesNotMatch(body, /binding|owner|targets/);
  original.stop.abort();
  const changed = await create('second');
  await changed.service.recordPlayback(unresolved);
  t.mock.timers.tick(60000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
  changed.stop.abort();
  await create('first');
  t.mock.timers.tick(0);
  assert.equal(sent.length, 1);
  t.mock.timers.tick(540000);
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.equal(sent[1].url, 'https://example.org/first');
  assert.equal(sent[1].body, body);
  assert.notEqual(sent[1].headers['Scroblrr-Timestamp'], headers['Scroblrr-Timestamp']);
  t.mock.timers.tick(3600000);
  assert.equal(sent.length, 2);
});

test('release updates version aliases while preserving revision tags and rejecting registry races', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = await directory(t);
  await writeFile(join(root, 'skopeo'), `#!/bin/sh
if [ "$1" = copy ]; then
  echo "$7" >> "$RUNNER_TEMP/copies"
  touch "$RUNNER_TEMP/\${7##*:}"
  exit 0
fi
case "$3" in
  oci-archive:*) printf manifest; exit 0;;
  *:v1.2.3) if [ "$CASE" = failure ]; then echo unauthorized >&2; exit 1; fi;;
esac
if [ "$CASE" = same ] || [ -f "$RUNNER_TEMP/\${3##*:}" ]; then printf manifest; exit 0; fi
if [ "$CASE" = race ] && [ -f "$RUNNER_TEMP/copies" ]; then printf changed; exit 0; fi
if [ "$CASE" = rebuilt ]; then printf original; exit 0; fi
if [ "$CASE" = republish ]; then
  case "$3" in *:1.2.3|*:v1.2.3) printf previous; exit 0;; esac
fi
echo 'manifest unknown' >&2
exit 1
`, { mode: 0o700 });
  const run = (scenario) => spawnSync('bash', ['scripts/publish-image.sh'], { encoding: 'utf8', env: {
    PATH: root + ':' + process.env.PATH, CASE: scenario, RUNNER_TEMP: root, VERSION: '1.2.3',
    GITHUB_SHA: 'b'.repeat(40), GITHUB_REF_NAME: 'v1.2.3',
  } });
  assert.match(run('failure').stderr, /Unable to verify/);
  assert.equal(run('same').status, 0);
  await assert.rejects(readFile(join(root, 'copies')), { code: 'ENOENT' });
  assert.match(run('race').stderr, /changed during publication/);
  assert.equal((await readFile(join(root, 'copies'), 'utf8')).trim().split('\n').length, 1);
  assert.equal(run('new').status, 0);
  const copies = async () => (await readFile(join(root, 'copies'), 'utf8')).trim().split('\n')
    .map((line) => line.split(':').at(-1));
  const tags = ['sha-' + 'b'.repeat(40), '1.2.3', 'v1.2.3'];
  assert.deepEqual(await copies(), tags);
  for (const scenario of ['republish', 'rebuilt']) {
    for (const name of ['copies', ...tags]) await rm(join(root, name));
    const result = run(scenario);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await copies(), scenario === 'rebuilt' ? tags.slice(1) : tags);
  }
});

test('history edits cannot race a live webhook and deletion cancels queued deliveries', async (t) => {
  const file = join(await directory(t), 'state.json');
  const stop = new AbortController();
  t.after(() => stop.abort());
  const pending = Promise.withResolvers();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return pending.promise;
  });
  const workspace = await openWorkspace(file, { accountId: 'owner', credentialKey: randomBytes(32),
    floppyUrls: [], shutdownSignal: stop.signal,
    webhook: { url: 'https://example.org/', secret: randomBytes(32).toString('hex'), binding: 'first' } });
  const original = watch();
  await workspace.recordPlayback(original);
  await t.waitFor(() => assert.equal(requests, 1));
  const remove = (item) => workspace.route('/api/history', { ...item, action: 'delete' });
  await assert.rejects(remove(workspace.status().events[0]), { status: 409 });
  await workspace.recordPlayback(watch());
  await remove(workspace.status().events.find((item) => item.id !== original.id));
  pending.resolve(new Response(null, { status: 204 }));
  await t.waitFor(async () => remove(workspace.status().events[0]));
  assert.equal(workspace.status().events.length, 0);
  assert.equal(requests, 1);
});

test('a webhook cooldown covers the entire destination, new jobs and restarts', async (t) => {
  const file = join(await directory(t), 'state.json');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const credentialKey = randomBytes(32);
  const webhook = { url: 'https://example.org/', secret: randomBytes(32).toString('hex'), binding: 'first' };
  const open = async () => {
    const stop = new AbortController();
    t.after(() => stop.abort());
    const service = await openWorkspace(file, { accountId: 'owner', credentialKey, floppyUrls: [],
      shutdownSignal: stop.signal, webhook });
    return { service, stop };
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(options.headers['Idempotency-Key']);
    if (requests.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    return new Response(null, { status: 204 });
  });
  const original = await open();
  const watches = [watch(), watch(), watch()];
  for (const item of watches.slice(0, 2)) await original.service.recordPlayback(item);
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await tick(0);
  assert.equal(requests.length, 1);
  await tick(250);
  assert.equal(requests.length, 1);
  original.stop.abort();
  const restarted = await open();
  await restarted.service.recordPlayback(watches[2]);
  await tick(0);
  await tick(59749);
  assert.equal(requests.length, 1);
  await tick(1);
  await tick(250);
  await tick(250);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.slice(1).sort(), watches.map(({ id }) => id).sort());
});

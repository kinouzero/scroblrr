import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lanOwner, superviseWorker } from '../lan.js';

test('LAN discovery pins a local ID across renames and never falls back to another user', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lan-owner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = { provider: 'local', id: randomUUID(), username: 'first' };
  const second = { provider: 'local', id: randomUUID(), username: 'second' };
  const external = { provider: 'oidc', id: randomUUID(), username: 'external' };
  await assert.rejects(lanOwner(dir, [first, second]), /SCROBLRR_LAN_OWNER/);
  await assert.rejects(lanOwner(dir, [first, external], 'external'), /SCROBLRR_LAN_OWNER/);
  assert.equal(await lanOwner(dir, [first, external]), first.id);
  assert.equal(await lanOwner(dir, [second, { ...first, username: 'renamed' }]), first.id);
  await assert.rejects(lanOwner(dir, [second]), /SCROBLRR_LAN_OWNER/);
  assert.equal(await lanOwner(dir, [first, second], 'second'), second.id);
});

test('the LAN watchdog checks worker heartbeats independently of playback and stops on shutdown', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  const commands = [];
  const child = { kill: (name) => commands.push(name) };
  const health = { restarts: 0 };
  const logger = { log() {} };
  const shutdown = new AbortController();
  const cleanup = superviseWorker(child, health, shutdown.signal, logger);
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(10000);
    health.lastSignalAt = Date.now();
  }
  t.mock.timers.tick(59999);
  assert.deepEqual(commands, []);
  t.mock.timers.tick(1);
  assert.equal(health.state, 'stalled');
  assert.deepEqual(commands, ['SIGTERM']);
  t.mock.timers.tick(5000);
  assert.deepEqual(commands, ['SIGTERM', 'SIGKILL']);
  cleanup();
  assert.equal(health.restarts, 1);
  const close = superviseWorker(child, health, shutdown.signal, logger);
  shutdown.abort();
  close();
  t.mock.timers.tick(90000);
  assert.deepEqual(commands, ['SIGTERM', 'SIGKILL', 'SIGTERM']);
  assert.equal(health.restarts, 1);
});

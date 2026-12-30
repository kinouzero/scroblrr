import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { openPairing } from '../pairing.js';

const owner = { id: 'owner' };
const other = { id: 'other' };
const device = 'atv-' + 'a'.repeat(32);
const second = 'atv-' + 'b'.repeat(32);

test('pairing wakes only its dashboard on discovery and status changes, without broadcasting codes', () => {
  const updates = [];
  const broker = openPairing(Date.now, undefined, (...args) => updates.push(args));
  const poll = { agent: randomUUID(), devices: [device] };
  broker.exchange(owner, poll);
  broker.exchange(owner, poll);
  assert.deepEqual(updates.splice(0), [[owner.id]]);
  broker.request(owner, { device, action: 'start' });
  const { active } = broker.exchange(owner, poll);
  broker.exchange(owner, { ...poll, result: { id: active, status: 'waiting' } });
  assert.deepEqual(updates.splice(0), [[owner.id], [owner.id], [owner.id]]);
  broker.request(owner, { device, action: 'pin', pin: '1234' });
  broker.exchange(owner, poll);
  broker.exchange(owner, { ...poll, result: { id: active, status: 'paired' } });
  assert.deepEqual(updates.splice(0), [[owner.id], [owner.id], [owner.id]]);
  broker.exchange(other, { ...poll, devices: [] });
  assert.deepEqual(updates, []);
});

test('discovery schedules no pairing and a PIN reaches only the selected collector once', () => {
  const broker = openPairing();
  const agent = randomUUID();
  const devices = [device, second];
  assert.deepEqual(broker.exchange(owner, { agent, devices }), {});
  assert.throws(() => broker.request(other, { device, action: 'start' }), { status: 409 });
  assert.throws(() => broker.request(owner, { device: '192.0.2.1', action: 'start' }), { status: 400 });

  broker.request(owner, { device, action: 'start' });
  assert.throws(() => broker.request(owner, { device: second, action: 'start' }), { status: 409 });
  const start = broker.exchange(owner, { agent, devices });
  assert.equal(start.start, device);
  assert.deepEqual(broker.exchange(owner, { agent, devices }), { active: start.active });
  assert.throws(() => broker.request(owner, { device, action: 'pin', pin: '0123' }), { status: 400 });
  broker.exchange(owner, { agent, devices, result: { id: start.active, status: 'waiting' } });
  assert.throws(() => broker.request(owner, { device, action: 'pin', pin: 123 }), { status: 400 });
  assert.equal(broker.request(owner, { device, action: 'pin', pin: '0123' }).attempt.status, 'finishing');
  assert.doesNotMatch(JSON.stringify(broker.view(owner)), /0123/);
  assert.deepEqual(broker.exchange(other, { agent, devices }), {});
  assert.deepEqual(broker.exchange(owner, { agent: randomUUID(), devices }), {});
  assert.deepEqual(broker.exchange(owner, { agent, devices }), { active: start.active, pin: '0123' });
  assert.deepEqual(broker.exchange(owner, { agent, devices }), { active: start.active });
  broker.exchange(owner, { agent, devices: [second], result: { id: start.active, status: 'paired' } });
  assert.equal(broker.view(owner).attempt.status, 'paired');
});

test('cancellation and expiry stop the request without allowing repeated prompts', () => {
  let now = 0;
  const broker = openPairing(() => now);
  const agent = randomUUID();
  const devices = [device];
  broker.exchange(owner, { agent, devices });
  broker.request(owner, { device, action: 'start' });
  broker.exchange(owner, { agent, devices });
  broker.request(owner, { device, action: 'cancel' });
  assert.deepEqual(broker.exchange(owner, { agent, devices }), {});
  assert.throws(() => broker.request(owner, { device, action: 'start' }), { status: 429 });
  now = 60000;
  broker.exchange(owner, { agent, devices });
  broker.request(owner, { device, action: 'start' });
  now += 120001;
  assert.equal(broker.view(owner).attempt.status, 'expired');
  assert.deepEqual(broker.exchange(owner, { agent, devices }), {});
});

test('idle polling can skip a cycle but stale collectors stop advertising pairing', () => {
  let now = 0;
  const broker = openPairing(() => now);
  broker.exchange(owner, { agent: randomUUID(), devices: [device] });
  now = 16000;
  assert.deepEqual(broker.view(owner).devices, [device]);
  now = 26000;
  assert.deepEqual(broker.view(owner).devices, []);
});

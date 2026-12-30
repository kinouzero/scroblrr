import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openPlaybackMonitor, readPlayback } from '../playback.js';
import { addExit, waitingFor } from '../playback-evidence.js';
import { openLogger } from '../logger.js';

const start = Date.UTC(2024, 0, 1);
const user = { id: 'alice' };
const other = { id: 'bob' };
const day = 86400;

test('updating a credit exit only replaces evidence for the same account', () => {
  const first = { owner: user.id, id: 'one', at: start };
  const second = { ...first, owner: other.id };
  const update = { ...first, at: start + 45000 };
  assert.deepEqual(addExit([first, second], update), [update, second]);
});

test('waiting counts all distinct watches but only displays the latest twenty in stable order', () => {
  const now = start + 10 * day * 1000;
  const entry = (id, offset) => ({ id, owner: user.id, at: now - offset * 1000,
    media: { title: String(id), platform: 'Netflix' } });
  const recent = Array.from({ length: 28 }, (_, i) => entry(i, (i * 13) % 17));
  const waiting = waitingFor({
    players: {}, pending: [entry('old', day), ...recent, { ...entry('other', 0), owner: other.id }],
    reviews: [entry('old', 0), entry('older', 2 * day)], creditExits: [entry('uncertain', 3 * day)],
  }, user.id, now);
  assert.equal(waiting.count, 31);
  assert.equal(waiting.blocked, 2);
  assert.equal(waiting.oldestBlockedAt, now - 2 * day * 1000);
  assert.deepEqual(waiting.items.map((row) => row.title),
    recent.toSorted((a, b) => b.at - a.at).slice(0, 20).map((row) => row.media.title));
});

function episode(number, position, state = 'playing', extra = {}) {
  return { state, attributes: { app_name: 'Disney+', media_content_type: 'tvshow', media_series_title: 'Fixture',
    media_title: 'Chapter ' + number, media_series_tmdb_id: 43, media_season: 2, media_episode: number,
    media_duration: 600, media_position: position, ...extra } };
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-evidence-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = join(root, 'playback.json');
  const events = [];
  let now = start;
  const open = () => openPlaybackMonitor({ file, clock: () => now,
    findOwner: (id) => [user, other].find((account) => account.id === id),
    record: async (account, event) => events.push({ owner: account.id, ...event }), ...options });
  let monitor = await open();
  async function send(seconds, device, playback, account = user, observed = seconds) {
    now = start + seconds * 1000;
    assert.equal(await monitor.ingest(account, { device, playback, observedAt: start + observed * 1000 }), true);
  }
  return {
    events, send, file,
    get monitor() { return monitor; },
    async restart() { monitor = await open(); },
    async tick(seconds) { now = start + seconds * 1000; await monitor.tick(); },
    async play(number, from, to, { offset = 0, device = 'tv', account = user, extra } = {}) {
      for (let second = from; second <= to; second += 10) {
        await send(offset + second, device, episode(number, second, 'playing', extra), account);
      }
    },
  };
}

test('a reader handoff transfers measured ranges without double-counting overlap or filling a gap', async (t) => {
  for (const [next, expected] of [[290, 550], [300, 550], [310, 540]]) {
    const p = await setup(t);
    await p.play(1, 0, 300);
    await p.send(301, 'tv', { state: 'idle' });
    await p.restart();
    await p.play(1, next, 550, { offset: 100, device: 'phone' });
    await p.send(651, 'phone', { state: 'idle' });
    await p.tick(652);
    assert.deepEqual(p.events.map((event) => event.observedSeconds), [expected]);
    assert.deepEqual(p.monitor.health(user).missed, []);
  }
});

test('a resume never borrows evidence from another account, different episode, weak ID or implausible position', async (t) => {
  for (const variant of ['owner', 'episode', 'identifier', 'seek', 'stale', 'title-only', 'duration']) {
    const p = await setup(t);
    const extra = variant === 'title-only' ? { media_series_tmdb_id: undefined } : {};
    await p.play(1, 0, 300, { extra });
    await p.send(301, 'tv', { state: 'idle' });
    const account = variant === 'owner' ? other : user;
    const offset = variant === 'stale' ? 1000 : 100;
    if (variant === 'identifier') extra.media_series_tmdb_id = 888;
    if (variant === 'duration') extra.media_duration = 604;
    await p.play(variant === 'episode' ? 2 : 1, variant === 'seek' ? 350 : 300, 550,
      { device: 'phone', offset, account, extra });
    await p.send(offset + 551, 'phone', { state: 'idle' }, account);
    await p.tick(offset + 552);
    assert.deepEqual(p.events, [], variant);
  }
});

test('mirrored ends coalesce across restart but another viewer and a fresh rewatch are independent', async (t) => {
  const p = await setup(t);
  for (let second = 60; second <= 100; second += 10) {
    for (const [account, device] of [[user, 'tv'], [user, 'cast'], [other, 'tv']]) {
      await p.send(second, device, episode(1, second, 'playing', { media_duration: 100 }), account);
    }
  }
  await p.send(101, 'tv', { state: 'idle' });
  await p.tick(101);
  await p.restart();
  await p.send(102, 'cast', { state: 'idle' });
  await p.send(102, 'tv', { state: 'idle' }, other);
  await p.tick(102);
  assert.deepEqual(p.events.map((event) => event.owner), [user.id, other.id]);
  for (let second = 60; second <= 100; second += 10) {
    await p.send(second + 50, 'phone', episode(1, second, 'playing', { media_duration: 100 }));
  }
  await p.send(151, 'phone', { state: 'idle' });
  await p.tick(152);
  assert.equal(p.events.length, 3);
  assert.equal(new Set(p.events.map((event) => event.id)).size, 3);
});

test('three distinct observed handoffs recover only matching credit exits with the original timestamp', async (t) => {
  const p = await setup(t);
  await p.play(1, 0, 540);
  await p.send(543, 'tv', episode(1, 540, 'stopped'));
  await p.tick(544);
  assert.equal(p.events.length, 0);
  assert.equal(p.monitor.waiting(user).items[0].state, 'unconfirmed');
  for (const [i, number] of [2, 3, 2, 4].entries()) {
    const offset = (i + 1) * 600;
    await p.play(number, 0, 540, { offset });
    await p.send(offset + 542, 'tv', episode(number + 1, 0));
    await p.tick(offset + 543);
    if (number !== 4) assert.equal(p.events.some((event) => event.recovered), false);
    await p.restart();
  }
  const recovered = p.events.filter((event) => event.recovered);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].episode.number, 1);
  assert.equal(recovered[0].watchedAt, new Date(start + 543000).toISOString());
  await p.play(5, 0, 540, { offset: 3000 });
  await p.send(3542, 'tv', episode(5, 540, 'stopped'));
  await p.tick(3543);
  assert.equal(p.events.at(-1).episode.number, 5);
  assert.equal(p.monitor.waiting(user).count, 0);
  const count = p.events.length;
  for (const [index, variant] of ['different', 'other', 'pause', 'seek', 'early', 'late', 'rewind'].entries()) {
    const number = 6 + index;
    const offset = 3600 + index * 600;
    const account = variant === 'other' ? other : user;
    const extra = variant === 'different' ? { media_series_tmdb_id: 44 } : {};
    const position = variant === 'early' ? 520 : 540;
    await p.play(number, 0, variant === 'seek' ? 510 : position, { offset, account, extra });
    if (variant === 'seek') await p.send(offset + 512, 'tv', episode(number, position), account);
    if (variant === 'pause') await p.send(offset + 541, 'tv', episode(number, position, 'paused'), account);
    if (variant === 'rewind') {
      await p.send(offset + 541, 'tv', episode(number, 530));
      await p.send(offset + 551, 'tv', episode(number, 540));
    }
    const delay = variant === 'rewind' ? 12 : ['late', 'pause'].includes(variant) ? 30 : 3;
    await p.send(offset + position + delay, 'tv', episode(number, position, 'stopped', extra), account);
    await p.tick(offset + 575);
    assert.equal(p.events.length, count, variant);
  }
});

test('pending lookup alerts are private to the account and remain actionable for 30 days', async (t) => {
  let available = false;
  const p = await setup(t, { resolve: async () => available ? { tmdb: '43' } : undefined });
  await p.play(1, 0, 550, { extra: { media_series_tmdb_id: undefined } });
  await p.send(551, 'tv', { state: 'idle' });
  await p.tick(552);
  assert.equal(p.monitor.waiting(user).blocked, 0);
  await p.restart();
  await p.tick(551 + 8 * day);
  assert.equal(p.monitor.waiting(user).blocked, 1);
  assert.equal(p.monitor.waiting(user).oldestBlockedAt, start + 551000);
  assert.equal(p.monitor.waiting(other).count, 0);
  available = true;
  await p.tick(551 + 29 * day);
  assert.equal(p.monitor.waiting(user).count, 0);
  assert.equal(p.events.length, 2);
  assert.equal(p.events[1].id, p.events[0].id);
});

test('private playback removes preexisting coverage and drops late deliveries without tracking or logging titles', async (t) => {
  let privateMode = false;
  const logs = [];
  const p = await setup(t, { isPrivate: (id) => privateMode && id === user.id,
    logger: openLogger({ level: 'trace', output: (line) => logs.push(line) }) });
  await p.play(1, 0, 300);
  privateMode = true;
  await p.monitor.clearPrivatePlayback(user.id, start + 490000);
  logs.length = 0;
  await p.play(2, 310, 480);
  await p.send(485, 'tv', { state: 'idle' });
  assert.equal(logs.length, 0);
  assert.deepEqual(p.monitor.view(user), []);
  assert.equal(p.monitor.waiting(user).count, 0);
  assert.doesNotMatch(await readFile(p.file, 'utf8'), /Fixture/);
  await p.send(489, 'phone', episode(1, 40), other);
  assert.equal(p.monitor.view(other).length, 1);
  privateMode = false;
  await p.send(491, 'tv', episode(2, 480), user, 480);
  assert.deepEqual(p.monitor.view(user), []);
  await p.play(1, 300, 550, { offset: 200 });
  await p.send(751, 'tv', { state: 'idle' });
  await p.tick(752);
  assert.deepEqual(p.events, []);
});

test('only recognized native identifiers can enter the persistent lookup cache', () => {
  const id = '981504d1-821e-476b-bc74-b3e47981654e';
  for (const value of [id, 'https://example.test?token=private', 'file:///private', 'totally-unrelated']) {
    const reading = readPlayback(episode(1, 0, 'playing', { media_content_id: value }), start);
    assert.equal(reading.media.providerContentId, value === id ? id : undefined);
  }
});

test('one mirrored transition recorded before a private interval remains eligible after restart', async (t) => {
  let available = false;
  let privateMode = false;
  const p = await setup(t, { isPrivate: () => privateMode, crunchyrollPreview: {
    prefetch() {},
    lookup({ episodeTitle }) {
      if (available) return { title: 'Identified series', episode: { season: 1, number: Number(episodeTitle.at(-1)) } };
    },
  } });
  const anime = (number, position) => episode(number, position, 'playing', {
    app_name: 'Crunchyroll', media_content_type: 'video', media_content_id: `EPISODE-GE0000000${number}JAJP`,
    media_series_title: undefined, media_title: 'Distinctive episode ' + number, media_series_tmdb_id: undefined,
    media_episode: undefined, media_season: undefined, media_duration: 100,
  });
  for (let second = 0; second <= 90; second += 10) {
    for (const device of ['tv', 'cast']) await p.send(second, device, anime(1, second));
  }
  for (const device of ['tv', 'cast']) await p.send(94, device, anime(2, 0));
  assert.equal(p.monitor.waiting(user).count, 2);
  privateMode = true;
  await p.monitor.clearPrivatePlayback(user.id, start + 150000);
  await p.restart();
  available = true;
  await p.tick(105);
  assert.deepEqual(p.events, []);
  privateMode = false;
  await p.tick(155);
  assert.deepEqual(p.events.map((event) => event.episode.number), [1]);
  assert.equal(p.events[0].watchedAt, new Date(start + 94000).toISOString());
});

test('replay anonymized exit measurements without importing a title or a user identifier', async (t) => {
  // Retained durations, positions and observed totals from the original reports.
  // Samples between the first and last positions are reconstructed at a ten-second cadence.
  const cases = [
    { duration: 1371, position: 1280, observed: 1273, state: 'paused', app_name: 'Disney+' },
    { duration: 1397, position: 1389, observed: 1240, state: 'stopped', app_name: 'Crunchyroll' },
    { duration: 1491, position: 0, observed: 0, state: 'paused', app_name: 'Prime Video' },
  ];
  for (const { duration, position, observed, state, app_name } of cases) {
    const p = await setup(t);
    const extra = { media_duration: duration, app_name };
    await p.play(1, position - observed, position, { extra });
    await p.send(position + 1, 'tv', episode(1, position, state, extra));
    if (state === 'paused') assert.deepEqual(p.events, []);
    await p.restart();
    await p.send(position + 2, 'tv', { state: 'idle' });
    await p.send(position + 3, 'tv', { state: 'idle' });
    await p.tick(position + 4);
    assert.deepEqual(p.events.map((event) => event.observedSeconds), observed ? [observed] : []);
  }
});

test('a failed preview cannot block a verified fallback or turn an incomplete anime into a movie', async (t) => {
  const calls = [];
  let verified = false;
  const p = await setup(t, {
    crunchyrollPreview: { prefetch() {}, lookup() {}, async ensureReady() { throw new Error('Offline'); } },
    resolve: async (media) => verified && media.episodeLookup ?
      { title: 'Identified series', episode: { season: 1, number: 2 }, tmdb: '55', tvdb: '45' } : { tmdb: '55' },
    record: async (_, item) => {
      calls.push(item);
      return item.episode ? 'ignored' : 'awaiting-title';
    },
  });
  const extra = { app_name: 'Crunchyroll', media_content_type: 'video', media_content_id: 'EPISODE-GE00000002JAJP',
    media_series_title: undefined, media_title: 'Distinctive episode name', media_series_tmdb_id: undefined,
    media_episode: undefined, media_season: undefined };
  await p.play(2, 0, 550, { extra });
  await p.send(551, 'tv', { state: 'idle' });
  await p.tick(552);
  assert.equal(calls.length, 1);
  assert.equal(p.monitor.waiting(user).count, 1);
  verified = true;
  await p.tick(1200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, calls[1].id);
  assert.equal(calls[1].title, 'Identified series');
  assert.equal(p.monitor.waiting(user).count, 0);
  assert.equal(p.monitor.view(user)[0].lastOutcome.outcome, 'ignored');
});

test('a TV to phone to TV return keeps each observed segment once', async (t) => {
  const p = await setup(t);
  await p.play(1, 0, 180);
  await p.send(181, 'tv', { state: 'idle' });
  await p.play(1, 180, 360, { offset: 10, device: 'phone' });
  await p.send(371, 'phone', { state: 'idle' });
  await p.restart();
  await p.play(1, 360, 550, { offset: 20 });
  await p.send(571, 'tv', { state: 'idle' });
  await p.tick(572);
  assert.deepEqual(p.events.map((event) => event.observedSeconds), [550]);
});

test('a delayed collector retry still deduplicates by the observed end time', async (t) => {
  const p = await setup(t);
  for (let second = 60; second <= 100; second += 10) {
    for (const device of ['tv', 'cast']) {
      await p.send(second, device, episode(1, second, 'playing', { media_duration: 100 }));
    }
  }
  await p.send(101, 'tv', { state: 'idle' });
  await p.tick(200);
  await p.restart();
  await p.send(201, 'cast', { state: 'idle' }, user, 102);
  await p.tick(202);
  assert.equal(p.events.length, 1);
});

test('a credits pause after a rewind needs a fresh uninterrupted minute', async (t) => {
  const p = await setup(t);
  await p.play(1, 0, 540);
  await p.send(541, 'tv', episode(1, 530));
  await p.send(551, 'tv', episode(1, 540));
  await p.send(552, 'tv', episode(1, 540, 'paused'));
  await p.send(553, 'tv', { state: 'idle' });
  await p.tick(554);
  assert.deepEqual(p.events, []);
});

test('a live numbered anime keeps its verified IDs after a restart and an offline catalog', async (t) => {
  const identified = { title: 'Identified series', episode: { season: 1, number: 2 }, tmdb: '55', tvdb: '45' };
  let online = true;
  const p = await setup(t, {
    crunchyrollPreview: { prefetch() {}, lookup() {} },
    resolve: async (media) => online && media.episodeLookup ? identified : undefined,
  });
  const extra = { app_name: 'Crunchyroll', media_content_type: 'video', media_content_id: 'EPISODE-GE00000002JAJP',
    media_series_title: undefined, media_title: 'Distinctive episode name', media_series_tmdb_id: undefined,
    media_episode: undefined, media_season: undefined };
  await p.play(2, 0, 100, { extra });
  assert.equal(p.monitor.view(user)[0].preview.title, identified.title);
  online = false;
  await p.restart();
  await p.play(2, 110, 550, { extra });
  await p.send(551, 'tv', { state: 'idle' });
  await p.tick(552);
  assert.deepEqual(p.events.map(({ tmdb, tvdb }) => [tmdb, tvdb]), [['55', '45']]);
  assert.equal(p.monitor.waiting(user).count, 0);
});

test('a late idle or Disney+ handoff must not borrow a previous pass after rewinding', async (t) => {
  for (const exit of ['idle', 'disney']) {
    const p = await setup(t);
    const extra = exit === 'disney' ? { media_content_id: '98ba9586-1057-4e16-b9f7-af2022861981' } : {};
    await p.play(1, 0, 540, { extra });
    const tail = exit === 'disney' ? 10 : 40;
    await p.play(1, 540 - tail, 540, { offset: tail + 1, extra });
    await p.send(542 + tail, 'tv', exit === 'idle' ? { state: 'idle' } : episode(2, 0, 'playing',
      { media_content_id: '98ba9586-1057-4e16-b9f7-af2022861982' }));
    await p.tick(543 + tail);
    assert.deepEqual(p.events, [], exit);
  }
});

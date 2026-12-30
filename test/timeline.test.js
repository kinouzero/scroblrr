import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openPlaybackMonitor } from '../playback.js';

const start = Date.UTC(2026, 8, 1, 16);
const owner = { id: 'alice' };
const other = { id: 'bob' };
const movie = (position, state = 'playing', extra = {}) => ({ state, attributes: {
  app_name: 'Netflix', media_title: 'Fixture film', media_content_type: 'movie',
  media_duration: 100, media_position: position, media_tmdb_id: 43, ...extra,
} });
const episode = (platform, number, position, state = 'playing', extra = {}) =>
  movie(position, state, { app_name: platform, media_content_type: 'tvshow', media_series_title: 'Example show',
    media_title: 'Episode ' + number, media_series_tmdb_id: 100, media_season: 2, media_episode: number, ...extra });

async function setup(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'scroblrr-timeline-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'playback.json');
  const database = file + '.timeline.sqlite';
  let now = start;
  const items = [];
  const changes = [];
  const open = () => openPlaybackMonitor({ file, clock: () => now, findOwner: (id) => id === owner.id ? owner : other,
    record: async (account, item) => { items.push({ account, item }); },
    onChange: (id) => changes.push(id), ...overrides });
  let monitor = await open();
  return {
    file, database, items, changes,
    view: (user = owner) => monitor.timeline(user),
    readers: (user = owner) => monitor.view(user),
    async send(second, playback, user = owner, device = 'tv') {
      now = start + second * 1000;
      assert.equal(await monitor.ingest(user, { device, label: 'Living room', observedAt: now, playback }), true);
    },
    async tick(second) {
      if (second !== undefined) now = start + second * 1000;
      await monitor.tick();
    },
    async restart() { monitor = await open(); },
    async enterPrivate() { await monitor.clearPrivatePlayback(owner.id, now); },
    async simulateOlderRules() {
      // An earlier decision engine saved these snapshots but left their exits unconfirmed.
      // No workspace writes have happened yet. Preserve every normalized signal.
      assert.deepEqual(items, []);
      const db = new DatabaseSync(database);
      try {
        db.prepare(`UPDATE sessions SET version='previous', summary=json_set(summary,
          '$.outcome','unconfirmed','$.reason','terminal_without_end_evidence')`).run();
      } finally { db.close(); }
      await writeFile(file, JSON.stringify({ players: {}, pending: [] }));
      monitor = await open();
    },
  };
}

test('timeline records pauses, seeks and interruptions while keeping transport details and other accounts private', async (t) => {
  let privacy = false;
  let excluded = false;
  const p = await setup(t, { isPrivate: (id) => id === owner.id && privacy, hideTimeline: () => excluded });
  const play = (position, state) => movie(position, state, { media_content_id: 'https://player.invalid/secret-camera-path' });
  await p.send(0, play(0));
  await p.send(10, play(10));
  await p.send(11, play(10, 'paused'));
  await p.send(20, play(10));
  await p.send(22, play(73));
  await p.send(60, play(85));
  await p.send(61, { state: 'idle' });
  await p.tick();
  const [session] = p.view();
  assert.equal(session.device, 'Living room');
  assert.equal(session.platform, 'Netflix');
  assert.equal(session.observed, 10);
  assert.equal(session.interruptions, 1);
  assert.equal(session.outcome, 'unconfirmed');
  assert.deepEqual(session.events.map(({ type }) => type),
    ['start', 'pause', 'play', 'seek', 'interruption', 'play', 'stop', 'unconfirmed']);
  assert.deepEqual(session.events.find((event) => event.type === 'seek'),
    { type: 'seek', position: 73, from: 10, at: start + 22000 });
  assert.deepEqual(p.view(other), []);
  assert.deepEqual([...new Set(p.changes)], [owner.id]);
  assert.equal((await stat(p.database)).mode & 0o777, 0o600);
  const db = new DatabaseSync(p.database, { readOnly: true });
  try {
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM signals').all()), /secret-camera-path/);
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM sessions').all()), /secret-camera-path/);
  } finally { db.close(); }
  privacy = true;
  await p.enterPrivate();
  await p.send(65, movie(9));
  await p.send(66, movie(5), other);
  assert.deepEqual(p.view(), []);
  assert.equal(p.view(other).length, 1);
  privacy = false;
  await p.restart();
  assert.deepEqual(p.view(), [session]);
  excluded = true;
  assert.deepEqual(p.view(), []);
  excluded = false;
  await p.tick(7 * 86400 + 62);
  assert.deepEqual(p.view(), []);
  assert.equal(p.view(other).length, 1);
  assert.deepEqual(p.items, []);
});

test('frequent playback cannot postpone removal of expired evidence from storage', async (t) => {
  const p = await setup(t);
  await p.send(0, movie(0), other);
  const week = 7 * 86400;
  for (let second = 0; second <= 60; second += 10) await p.send(week - 30 + second, movie(second));
  const db = new DatabaseSync(p.database, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT owner FROM sessions').all().map(({ owner }) => owner), [owner.id]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM signals').get().n, 7);
  } finally { db.close(); }
});

test('old Disney+, CANAL+ and Crunchyroll signal patterns replay once with their original watch IDs and dates', async (t) => {
  // Synthetic timelines reproduce observed app behavior without retaining any personal titles or player identifiers.
  const p = await setup(t, { crunchyrollPreview: { prefetch() {}, lookup: () =>
    ({ title: 'Example animation', episode: { season: 1, number: 7 } }) } });
  const disney = (number, position) => episode('Disney+', number, position, 'playing', {
    media_duration: 2800, media_content_id: '00000000-0000-4000-8000-00000000000' + number });
  for (let at = 0; at <= 2450; at += 10) await p.send(at, disney(4, at));
  await p.send(2452, disney(3, 2800));
  await p.send(2453, { state: 'idle' });
  await p.send(2460, disney(5, 0));
  for (let at = 0; at <= 99; at += 3) await p.send(3000 + at, episode('CANAL+', 3, at), owner, 'canal');
  for (const at of [3105, 3117, 3129]) await p.send(at, episode('CANAL+', 3, 99), owner, 'canal');
  await p.send(3131, episode('CANAL+', 3, 99, 'paused'), owner, 'canal');
  for (let at = 0; at <= 90; at += 10) await p.send(4000 + at, movie(at, 'playing', {
    app_name: 'Crunchyroll', media_content_type: 'video', media_title: 'A distinctive episode title',
    media_content_id: 'EPISODE-GE00000007JAJP' }), owner, 'anime');
  await p.send(4092, { state: 'idle' }, owner, 'anime');
  const completed = p.view().filter(({ outcome }) => outcome === 'confirmed');
  assert.deepEqual(completed.map(({ platform }) => platform), ['Crunchyroll', 'CANAL+', 'Disney+']);
  await p.simulateOlderRules();
  assert.equal(p.view().filter(({ outcome }) => outcome === 'recovered').length, 3);
  await p.restart();
  await p.tick();
  await p.restart();
  await p.tick();
  assert.equal(p.items.length, 3);
  for (const entry of completed) {
    const saved = p.items.find(({ item }) => item.id === entry.id);
    assert.equal(saved.account.id, owner.id);
    assert.equal(saved.item.watchedAt, new Date(entry.at).toISOString());
    assert.deepEqual(saved.item.episode, entry.episode);
    assert.equal(saved.item.recovered, true);
  }
});

test('credits evidence survives empty pauses, a frozen player and an old archive without pause timestamps', async (t) => {
  const p = await setup(t);
  const show = (number, position) => episode('Crunchyroll', number, position, 'playing', { media_duration: 1200 });
  for (let at = 0; at <= 1080; at += 20) await p.send(at, show(1, at + 40));
  await p.send(1085, { state: 'paused' });
  await p.restart();
  await p.send(1190, show(2, 0));
  assert.equal(p.view()[1].outcome, 'confirmed');
  assert.equal(p.view()[1].observed, 1080);

  const frozen = (position, state) => episode('CANAL+', 4, position, state, { media_duration: 2000 });
  for (let at = 0; at <= 1960; at += 20) await p.send(1200 + at, frozen(at));
  for (let wait = 1; wait <= 171; wait += 10) {
    await p.send(3160 + wait, frozen(1960, wait === 71 ? 'playing' : 'paused'));
  }
  assert.equal(p.view()[0].outcome, 'paused');
  await p.send(3335, { state: 'idle' });
  assert.equal(p.view()[0].outcome, 'confirmed');

  const video = (position, state) => movie(position, state, { app_name: 'Prime Video', media_content_type: 'video',
    media_tmdb_id: undefined, media_duration: 1000 });
  for (let at = 0; at <= 860; at += 20) await p.send(3400 + at, video(at));
  await p.send(4262, video(955, 'paused'));
  await p.send(4263, video(960));
  await p.send(4278, video(975));
  await p.send(4279, video(955, 'paused'));
  assert.equal(p.view()[0].outcome, 'paused');
  await p.send(4289, { state: 'paused' });
  assert.equal(p.view()[0].outcome, 'confirmed');
  const db = new DatabaseSync(p.database);
  try {
    db.exec(`UPDATE signals SET sample=json_remove(sample, '$.at', '$.cleared')
      WHERE json_extract(sample, '$.cleared')=1`);
  } finally { db.close(); }
  await p.simulateOlderRules();
  await p.tick();
  await p.restart();
  await p.tick();
  assert.deepEqual(p.items.map(({ item }) => [item.platform, Date.parse(item.watchedAt) - start, item.recovered]), [
    ['Prime Video', 4289000, true], ['CANAL+', 3335000, true], ['Crunchyroll', 1190000, true],
  ]);
});

test('replay keeps the actual stop time across stale echoes and rejects resumes, movement and private exits', async (t) => {
  let privateExit = false;
  const p = await setup(t, { isPrivate: (_, at) => privateExit && at === start + 1015000 });
  for (const [index, device] of ['echo', 'resume', 'movement', 'private'].entries()) {
    const show = (position, state) => episode('Netflix', index + 1, position, state, { media_duration: 1000 });
    for (let at = 0; at <= 980; at += 20) await p.send(at, show(at), owner, device);
    for (let at = 981; at <= 1011; at += 10) await p.send(at, show(980, 'paused'), owner, device);
    await p.send(1012 + index, { state: 'idle' }, owner, device);
  }
  assert.ok(p.view().every(({ outcome }) => outcome === 'confirmed'));
  // Old versions kept appending signals after the first unrecognized stop.
  const db = new DatabaseSync(p.database);
  try {
    const at = start + 3600000;
    db.prepare(`INSERT INTO signals SELECT seq, signals+1,
      json_object('interval',12,'at',?,'state',CASE seq WHEN 2 THEN 'playing' ELSE 'paused' END,
        'playing',json(CASE seq WHEN 2 THEN 'true' ELSE 'false' END),
        'position',CASE seq WHEN 3 THEN 981 ELSE 980 END,
        'metadata',json((SELECT json_extract(sample,'$.metadata') FROM signals WHERE session=seq AND n=1)))
      FROM sessions`).run(at);
    db.prepare("UPDATE sessions SET signals=signals+1, updated=?, summary=json_set(summary,'$.at',?)").run(at, at);
  } finally { db.close(); }
  privateExit = true;
  await p.simulateOlderRules();
  await p.tick();
  assert.deepEqual(p.items.map(({ item }) => [item.episode.number, Date.parse(item.watchedAt) - start]), [[1, 1012000]]);
});

test('a late empty pause requires an uninterrupted transition to the correct next episode', async (t) => {
  const p = await setup(t);
  const show = (number, position) => episode('Netflix', number, position, 'playing', { media_duration: 600 });
  for (const device of ['gap', 'late-pause', 'expired', 'other', 'paused', 'short', 'late-start', 'unrelated', 'app']) {
    const send = (at, reading) => p.send(at, reading, owner, device);
    for (let at = device === 'short' ? 100 : 0; at <= 540; at += 20) await send(at, show(1, at));
    const pause = { state: 'paused', attributes: { app_name: device === 'app' ? 'Disney+' : 'Netflix' } };
    await send(device === 'late-pause' ? 600 : 542, device === 'unrelated' ? movie(null, 'paused') : pause);
    if (device === 'gap') await send(550, { state: 'unavailable' });
    if (device === 'expired') await send(629, pause);
    if (device !== 'paused') await send(device === 'expired' ? 640 : 610,
      show(device === 'other' ? 3 : 2, device === 'late-start' ? 40 : 0));
  }
  await p.simulateOlderRules();
  await p.tick();
  assert.deepEqual(p.items, []);
});

test('a frozen credits pause needs a prompt terminal report and uninterrupted reports at one position', async (t) => {
  const p = await setup(t);
  for (const device of ['gap', 'expired', 'resume', 'seek', 'paused']) {
    const send = (at, reading) => p.send(at, reading, owner, device);
    const show = (position, state) => episode('Netflix', 1, position, state, { media_duration: 1000 });
    for (let at = 0; at <= 980; at += 20) await send(at, show(at));
    for (let wait = 1; wait <= (device === 'expired' ? 191 : 61); wait += 10) {
      if (device === 'gap' && wait === 31) continue;
      const position = device === 'seek' && wait === 31 ? 960 : 980;
      await send(980 + wait, show(position, device === 'resume' && wait === 61 ? 'playing' : 'paused'));
    }
    if (device !== 'paused') await send(device === 'expired' ? 1172 : 1042, { state: 'idle' });
  }
  await p.simulateOlderRules();
  await p.tick();
  assert.deepEqual(p.items, []);
});

test('clearing a paused video cannot turn a seek, an unrelated pause or a missing signal into a watch', async (t) => {
  const p = await setup(t);
  for (const device of ['seek', 'different', 'incomplete', 'brief', 'expired', 'offline']) {
    const send = (at, reading) => p.send(at, reading, owner, device);
    const video = (position, state) => movie(position, state, { media_duration: 1000 });
    for (let at = device === 'brief' ? 200 : 0; at <= 860; at += 20) await send(at, video(at));
    await send(862, video(955, 'paused'));
    await send(863, video(960));
    await send(device === 'seek' ? 865 : 878, video(975));
    await send(879, video(device === 'different' ? 954 : 955, 'paused'));
    await send(device === 'expired' ? 905 : 885, device === 'incomplete' ? video(null, 'paused') :
      { state: device === 'offline' ? 'unavailable' : 'paused' });
  }
  await p.simulateOlderRules();
  await p.tick();
  assert.deepEqual(p.items, []);
});

for (const replay of [false, true]) test(`a resumed episode counts only measured ranges after a program switch (${replay ? 'replay' : 'live'})`, async (t) => {
  let identified = false;
  let unavailable;
  const match = { title: 'Fixture animation', episode: { season: 1, number: 7 } };
  const p = await setup(t, { hideTimeline: (_, id) => id === unavailable,
    crunchyrollPreview: { prefetch() {}, lookup: () => identified ? match : undefined } });
  const video = (position, state = 'playing') => movie(position, state, {
    app_name: 'Crunchyroll', media_content_type: 'video', media_duration: 1430,
    media_title: 'Distinctive episode name', media_content_id: 'EPISODE-GE00000007JAJP', media_tmdb_id: undefined,
  });
  for (let at = 0; at <= 90; at += 10) await p.send(at, video(at));
  for (let at = 91; at <= 401; at += 10) await p.send(at, video(at + 86));
  await p.send(402, video(176, 'paused'));
  await p.send(402.001, video(488, 'paused'));
  await p.send(412, video(488, 'paused'));
  await p.send(415, movie(10, 'paused'));
  assert.equal(p.view()[0].observed, 400);
  if (replay) unavailable = p.view()[0].id;
  await p.restart();
  for (let at = 0; at <= 825; at += 5) {
    if (at === 20) identified = true;
    await p.send(5700 + at, video(488 + at));
  }
  assert.equal(p.items.length, 0);
  await p.send(6528, { state: 'idle' });
  const id = p.view()[0].id;
  if (replay) {
    assert.equal(p.view()[0].observed, 825);
    assert.equal(p.view()[0].reason, 'insufficient_credits_coverage');
    await p.send(16000, { state: 'paused', attributes: { media_title: 'Incomplete' } });
    unavailable = undefined;
    const db = new DatabaseSync(p.database);
    try { db.exec("UPDATE sessions SET version='previous'"); } finally { db.close(); }
    await p.restart();
  }
  assert.equal(p.view()[0].outcome, replay ? 'recovered' : 'confirmed');
  assert.equal(p.view()[0].observed, 1225);
  await p.tick();
  await p.restart();
  await p.tick();
  assert.equal(p.items.length, 1);
  const { item } = p.items[0];
  assert.equal(item.id, id);
  assert.equal(item.watchedAt, new Date(start + 6528000).toISOString());
  assert.equal(item.observedSeconds, 1225);
  assert.deepEqual(item.episode, match.episode);
  assert.equal(p.view()[1].observed, 400);
});

test('resuming a video cannot import unrelated, incomplete, closed or hidden playback', async (t) => {
  for (const variant of ['account', 'reader', 'no ID', 'other ID', 'different position', 'seek', 'private',
    'hidden', 'expired', 'missing signal', 'already watched']) {
    let hidden;
    let privateStart;
    const p = await setup(t, { hideTimeline: (_, id) => id === hidden,
      isPrivate: (_, at) => privateStart !== undefined && at === privateStart });
    const video = (position, state, id = '12345678') => episode('Netflix', 3, position, state, {
      media_duration: 200, media_content_id: variant === 'no ID' ? undefined : id,
    });
    const end = variant === 'already watched' ? 200 : 80;
    for (let at = 0; at <= end; at += 10) await p.send(at, video(at));
    const stop = variant === 'seek' ? 110 : end;
    await p.send(end + 1, variant === 'already watched' ? { state: 'idle' } : video(stop, 'paused'));
    await p.send(end + 3, movie(5, 'paused'));
    if (variant === 'hidden') hidden = p.view()[0].id;
    if (variant === 'private') privateStart = start;
    if (variant === 'missing signal') {
      const db = new DatabaseSync(p.database);
      try { db.exec('DELETE FROM signals WHERE n=3'); } finally { db.close(); }
    }
    const user = variant === 'account' ? other : owner;
    const position = variant === 'different position' ? 83 : stop;
    await p.send(variant === 'expired' ? 8 * 86400 : 1000,
      video(position, 'playing', variant === 'other ID' ? '12345679' : undefined), user, variant === 'reader' ? 'other' : 'tv');
    assert.equal(p.view(user)[0].observed, 0, variant);
  }
});

test('a private interval between sessions blocks archived coverage both live and on replay', async (t) => {
  const from = start + 310000;
  const until = start + 500000;
  const p = await setup(t, {
    isPrivate: (_, at, since = at) => at >= from && since < until,
  });
  const video = (position, state) => episode('Netflix', 2, position, state, {
    media_duration: 600, media_content_id: '12345678',
  });
  for (let at = 0; at <= 300; at += 20) await p.send(at, video(at));
  await p.send(301, video(300, 'paused'));
  await p.enterPrivate();
  await p.restart();
  for (let at = 0; at <= 250; at += 10) await p.send(510 + at, video(300 + at));
  await p.send(761, { state: 'idle' });
  assert.equal(p.view()[0].observed, 250);
  assert.equal(p.view()[0].outcome, 'unconfirmed');
  await p.simulateOlderRules();
  await p.tick();
  assert.deepEqual(p.items, []);
});

test('an archived resume can follow a switch straight from playback to another paused program', async (t) => {
  const p = await setup(t);
  const video = (position) => episode('Netflix', 5, position, 'playing', {
    media_duration: 600, media_content_id: '12345678',
  });
  for (let at = 0; at <= 300; at += 20) await p.send(at, video(at));
  await p.send(301, movie(10, 'paused'));
  await p.restart();
  for (let at = 0; at <= 250; at += 10) await p.send(510 + at, video(300 + at));
  await p.send(761, { state: 'idle' });
  assert.equal(p.view()[0].observed, 550);
  assert.equal(p.view()[0].outcome, 'confirmed');
  await p.tick();
  assert.equal(p.items.length, 1);
});

test('successive resumes count overlapping ranges once and require continuous playback at the end', async (t) => {
  const p = await setup(t);
  const video = (position, state) => episode('Netflix', 2, position, state, {
    media_duration: 1000, media_content_id: '12345678',
  });
  for (let at = 0; at <= 300; at += 20) await p.send(at, video(at));
  await p.send(301, video(300, 'paused'));
  await p.send(302, movie(5, 'paused'));
  await p.send(500, video(300));
  for (let at = 510; at <= 1210; at += 20) await p.send(at, video(at - 310));
  await p.send(1211, video(900, 'paused'));
  await p.send(1212, movie(5, 'paused'));
  await p.send(1500, video(900));
  await p.send(1510, video(910));
  await p.send(1511, { state: 'idle' });
  assert.equal(p.view()[0].observed, 910);
  assert.equal(p.view()[0].outcome, 'unconfirmed');
  await p.simulateOlderRules();
  await p.tick();
  assert.deepEqual(p.items, []);
});

test('a later session can recover a native episode without reusing its number for the next one', async (t) => {
  let live = true;
  let hidden = false;
  let retained;
  const first = { title: 'Fixture animation', episode: { season: 2, number: 7 } };
  const next = { title: first.title, episode: { season: 2, number: 9 } };
  const p = await setup(t, {
    hideTimeline: () => hidden,
    crunchyrollPreview: { prefetch() {}, available: () => live,
      lookup: () => live ? first : undefined, retainedMatch: () => retained },
  });
  const anime = (id, name, duration = 1420) => movie(0, 'playing', {
    media_title: name, media_content_type: 'video', media_duration: duration, app_name: 'Crunchyroll',
    media_content_id: 'EPISODE-GE0000000' + id + 'JAJP', media_tmdb_id: undefined,
  });
  const current = anime(1, 'A distinctive episode title');
  const following = anime(2, 'A different episode title');
  await p.send(0, current);
  await p.send(10, movie(0));
  live = false;
  await p.restart();
  await p.send(30, current, other);
  assert.equal(p.readers(other)[0].preview.episode, undefined);
  hidden = true;
  await p.send(40, current, owner, 'hidden');
  assert.equal(p.readers().find((reader) => reader.entity === 'hidden').preview.episode, undefined);
  hidden = false;
  await p.send(50, current);
  const card = () => p.readers().find((reader) => reader.entity === 'tv').preview;
  assert.equal(card().title, first.title);
  assert.deepEqual(card().episode, first.episode);
  assert.equal(card().episodeTitle, current.attributes.media_title);
  await p.send(60, anime(1, 'Conflicting episode title'));
  assert.equal(card().episode, undefined);
  await p.send(70, anime(1, current.attributes.media_title, 1450));
  assert.equal(card().episode, undefined);
  await p.send(80, following);
  assert.equal(card().episode, undefined);
  retained = next;
  await p.send(85, movie(0));
  await p.send(90, following);
  assert.equal(card().title, first.title);
  assert.deepEqual(card().episode, next.episode);
  assert.equal(card().episodeTitle, following.attributes.media_title);
  await p.tick();
  assert.deepEqual(p.items, []);
});

test('a queued title uses the earlier native episode after restart and preserves the original watch', async (t) => {
  const episode = { season: 2, number: 7 };
  const title = 'Fixture animation';
  const episodeTitle = 'A distinctive episode title';
  const providerContentId = 'EPISODE-GE00000001JAJP';
  let live = true;
  const p = await setup(t, {
    crunchyrollPreview: { prefetch() {}, available: () => live, lookup: () => live ? { title, episode } : undefined },
    resolve: async (media) => media.episode && { tmdb: '200', tvdb: '44' },
  });
  await p.send(0, movie(0, 'playing', { app_name: 'Crunchyroll', media_content_type: 'video',
    media_title: episodeTitle, media_content_id: providerContentId, media_duration: 1420, media_tmdb_id: undefined }));
  live = false;
  const journal = JSON.parse(await readFile(p.file, 'utf8'));
  const id = '66e4f4ce-5c06-4d6c-81fc-d715e62a1848';
  const at = start + 3600000;
  journal.pending.push({ id, at, next: at, recorded: true, owner: owner.id, entity: 'push:alice:tv',
    media: { platform: 'Crunchyroll', nativeEpisode: true, title: episodeTitle, providerContentId,
      duration: 1420, episodeLookup: { episodeTitle, duration: 1420 }, unclassified: true } });
  await writeFile(p.file, JSON.stringify(journal));
  await p.restart();
  await p.tick(3600);
  await p.restart();
  await p.tick(3610);
  assert.equal(p.items.length, 1);
  const [watch] = p.items;
  assert.equal(watch.item.id, id);
  assert.equal(watch.item.watchedAt, new Date(at).toISOString());
  assert.equal(watch.item.title, title);
  assert.deepEqual(watch.item.episode, episode);
  assert.equal(watch.item.tvdb, '44');
});

test('a replay cannot turn a seek, a pause, private playback or an excluded title into a completion', async (t) => {
  const p = await setup(t, { hideTimeline: (_, id, media) => media.title === 'Excluded',
    isPrivate: (id) => id === other.id });
  for (const [device, user, title] of [['paused', owner, 'Paused'], ['excluded', owner, 'Excluded'], ['private', other, 'Private']]) {
    for (let at = 0; at <= 90; at += 10) await p.send(at, movie(at, 'playing', { media_title: title }), user, device);
    await p.send(100, device === 'paused' ? movie(90, 'paused', { media_title: title }) : { state: 'idle' }, user, device);
  }
  await p.send(101, movie(0), owner, 'seek');
  await p.send(103, movie(99), owner, 'seek');
  await p.send(104, { state: 'ended' }, owner, 'seek');
  await p.simulateOlderRules();
  await p.tick();
  assert.deepEqual(p.items, []);
  assert.deepEqual(p.view(other), []);
  assert.deepEqual(p.view().map(({ title }) => title), ['Fixture film', 'Paused']);
});

test('one busy account cannot evict another account and silent readers are counted only once', async (t) => {
  const p = await setup(t);
  await p.send(0, movie(0), other);
  for (let second = 1; second <= 130; second++) {
    await p.send(second, movie(0, 'playing', { media_title: 'Fixture ' + second }));
  }
  assert.equal(p.view().length, 128);
  assert.equal(p.view().at(-1).title, 'Fixture 3');
  assert.equal(p.view(other)[0].outcome, 'interrupted');
  assert.equal(p.view(other)[0].interruptions, 1);
  await p.send(131, movie(20), other);
  assert.equal(p.view(other)[0].outcome, 'playing');
  assert.equal(p.view(other)[0].interruptions, 1);
  await p.tick();
  assert.deepEqual(p.items, []);
});

test('an unavailable optional timeline cannot prevent saving a completed movie', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'scroblrr-no-timeline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'playback.json');
  await writeFile(file + '.timeline.sqlite', 'not a sqlite database');
  let now = start;
  const writes = [];
  const warnings = [];
  const monitor = await openPlaybackMonitor({ file, clock: () => now,
    logger: { enabled: () => false, log(level, name) { if (level === 'warn') warnings.push(name); } },
    record: async (_, item) => writes.push(item) });
  for (let second = 0; second <= 100; second += 10) {
    now = start + second * 1000;
    await monitor.ingest(owner, { device: 'tv', observedAt: now, playback: second === 100 ? { state: 'idle' } : movie(second) });
  }
  await monitor.tick();
  assert.deepEqual(warnings, ['timeline.unavailable']);
  assert.equal(writes.length, 1);
  assert.deepEqual(monitor.timeline(owner), []);
});

test('a failed archive write cannot erase a pause and turn the next stop into a completion on upgrade', async (t) => {
  const p = await setup(t);
  for (let second = 0; second <= 90; second += 10) await p.send(second, movie(second));
  const db = new DatabaseSync(p.database);
  try {
    db.exec("CREATE TRIGGER full BEFORE INSERT ON signals BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await p.send(91, movie(90, 'paused'));
    db.exec('DROP TRIGGER full');
    await p.restart();
    await p.send(100, { state: 'idle' });
    await p.tick();
    assert.deepEqual(p.items, []);
    db.exec("UPDATE sessions SET version='previous'");
    await p.restart();
    await p.tick();
    assert.deepEqual(p.items, []);
  } finally { db.close(); }
});

test('an optional archive failing to mark its revision never prevents opening the main playback journal', async (t) => {
  const p = await setup(t);
  await p.send(0, movie(0));
  const db = new DatabaseSync(p.database);
  try {
    db.exec("UPDATE sessions SET version='previous'");
    db.exec("CREATE TRIGGER full BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await p.restart();
    db.exec('DROP TRIGGER full');
    for (let second = 10; second <= 90; second += 10) await p.send(second, movie(second));
    await p.send(100, { state: 'idle' });
    await p.tick();
    assert.equal(p.items.length, 1);
  } finally { db.close(); }
});

for (const state of ['pending', 'recorded']) test(`a ${state} finish protects against duplicate replay on another reader regardless of archive order`, async (t) => {
  const p = await setup(t);
  for (let second = 0; second <= 90; second += 10) {
    for (const device of ['first', 'second']) await p.send(second, movie(second), owner, device);
  }
  for (const device of ['first', 'second']) await p.send(100, { state: 'idle' }, owner, device);
  const original = p.view().find(({ outcome }) => outcome === 'confirmed');
  assert.ok(original);
  if (state === 'recorded') {
    await p.tick();
    assert.equal(p.items.length, 1);
  } else {
    // Older journals can contain pending watches without a recent-finish list.
    const journal = JSON.parse(await readFile(p.file, 'utf8'));
    delete journal.recent;
    await writeFile(p.file, JSON.stringify(journal));
  }
  const db = new DatabaseSync(p.database);
  try {
    // Both archive decisions were lost after the finish reached the main journal.
    db.exec("UPDATE sessions SET version='previous', summary=json_set(summary,'$.outcome','unconfirmed')");
  } finally { db.close(); }
  await p.restart();
  await p.tick();
  assert.deepEqual(p.items.map(({ item }) => item.id), [original.id]);
  assert.deepEqual(p.view().map(({ outcome }) => outcome), ['duplicate', 'confirmed']);
});

test('replay rejects missing or out-of-sequence signals even if the stored row count agrees', async (t) => {
  const p = await setup(t);
  for (let second = 0; second <= 90; second += 10) await p.send(second, movie(second));
  await p.send(100, { state: 'idle' });
  const db = new DatabaseSync(p.database);
  try { db.exec('UPDATE signals SET n=n+1 WHERE n=11'); } finally { db.close(); }
  await p.simulateOlderRules();
  await p.tick();
  assert.deepEqual(p.items, []);
});

test('a credits skip requires sustained viewing, a short return to pause and a prompt stop', async (t) => {
  const p = await setup(t);
  const video = (position, state) => movie(position, state, { app_name: 'Prime Video', media_content_type: 'video',
    media_tmdb_id: undefined, media_duration: 1500 });
  for (const [index, scenario] of ['finished', 'paused', 'brief', 'early', 'held', 'no-return', 'later', 'seek'].entries()) {
    const device = 'tv' + index;
    const send = (sec, value) => p.send(index * 1800 + sec, value, owner, device);
    for (let at = scenario === 'brief' ? 1000 : 100; at <= 1340; at += 20) {
      if (scenario !== 'seek' || at < 1280) await send(at, video(at));
    }
    await send(1341, video(520, 'paused'));
    await send(1342, video(1342));
    const pause = scenario === 'early' ? 1370 : 1420;
    for (let n = 1; n <= 6; n++) await send(1342 + n, video(pause - 60 + n * 10));
    await send(1349, video(pause, 'paused'));
    if (scenario !== 'no-return') {
      await send(1350, video(pause + 3));
      await send(1352, video(pause, 'paused'));
    }
    if (scenario !== 'paused') await send(scenario === 'held' ? 1380 : 1353, { state: 'idle' });
    if (scenario === 'later') await send(1354, video(1425));
  }
  const confirmed = p.view().filter((s) => s.outcome === 'confirmed');
  // A real resume in an older archive invalidates an inferred stop during replay.
  assert.equal(confirmed.length, 2);
  assert.ok(confirmed.every((s) => s.observed === 1240));
  const db = new DatabaseSync(p.database);
  try {
    db.exec(`INSERT INTO signals SELECT seq, signals+1,
      json_object('interval',12,'state','playing','metadata',json_object('platform','Crunchyroll'))
      FROM sessions WHERE seq=1`);
    const switchedAt = start + 1650000;
    db.prepare(`INSERT INTO signals SELECT seq, signals+2,
      json_object('interval',12,'at',?,'state','playing','position',1,'playing',json('true'),
        'metadata',json_object('platform','Crunchyroll','identity','different',
        'media',json_object('title','Next show','platform','Crunchyroll','duration',1200)))
      FROM sessions WHERE seq=1`).run(switchedAt);
    db.prepare("UPDATE sessions SET signals=signals+2, updated=?, summary=json_set(summary,'$.at',?) WHERE seq=1")
      .run(switchedAt, switchedAt);
    db.prepare(`INSERT INTO signals SELECT seq, signals+1,
      json_object('interval',12,'at',?,'state','playing','playing',json('true'),'position',1425,
        'metadata',json((SELECT json_extract(sample,'$.metadata') FROM signals WHERE session=seq AND n=1)))
      FROM sessions WHERE seq=7`).run(start + (6 * 1800 + 1354) * 1000);
    db.prepare("UPDATE sessions SET signals=signals+1, summary=json_set(summary,'$.at',?) WHERE seq=7")
      .run(start + (6 * 1800 + 1354) * 1000);
  } finally { db.close(); }
  await p.simulateOlderRules();
  await p.tick();
  await p.restart();
  await p.tick();
  assert.deepEqual(p.items.map(({ item }) => [item.observedSeconds, item.episode,
    Date.parse(item.watchedAt) - start]), [[1240, undefined, 1353000]]);
});

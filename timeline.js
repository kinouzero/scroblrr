import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { duplicateFinish } from './playback-evidence.js';
import { errorFields } from './logger.js';

const retention = 7 * 86400000;
const sessionLimit = 128;
const signalLimit = 8192;
const byteLimit = 16 * 1024 * 1024;
const closed = new Set(['confirmed', 'recovered', 'duplicate', 'ignored']);
const reviewable = new Set(['paused', 'unconfirmed', 'interrupted']);
// Revisit unresolved exits once after an upgrade to the playback rules.
const revision = createHash('sha256')
  .update(readFileSync(new URL('./playback.js', import.meta.url)))
  .update(readFileSync(new URL('./playback-evidence.js', import.meta.url)))
  .update(readFileSync(new URL('./timeline.js', import.meta.url))).digest('hex');
const opaque = (value) => value && createHash('sha256').update(value).digest('hex');

function event(summary, type, at, position, reason, from) {
  const { events } = summary;
  if (events.length === 64) events.splice(1, 1);
  events.push({ type, at, position, reason, from });
}

function decision(summary, outcome, reason, media) {
  if (media) summary.media = media;
  if (summary.outcome === outcome) return;
  summary.outcome = outcome;
  summary.reason = reason;
  event(summary, outcome, summary.at, summary.position, reason);
}

function observe(summary, reading, at, interval, changed) {
  const elapsed = (at - summary.at) / 1000;
  const position = reading.position;
  const gap = !Number.isFinite(reading.at) || elapsed > interval * 2.5;
  if (gap && summary.outcome === 'playing') {
    event(summary, 'interruption', at, summary.position);
    summary.interruptions++;
    summary.outcome = 'interrupted';
  }
  if (changed || reading.terminal) {
    event(summary, changed ? 'next' : 'stop', at, summary.position);
    return;
  }
  if (!Number.isFinite(position)) return;
  const change = position - summary.position;
  if (!gap && (change < -1 || change > elapsed + 3)) {
    event(summary, 'seek', at, position, undefined, summary.position);
  }
  const state = reading.state;
  if (state !== summary.outcome && ['playing', 'paused', 'buffering'].includes(state)) {
    const type = state === 'playing' ? 'play' : state === 'paused' ? 'pause' : 'buffering';
    event(summary, type, at, position);
    summary.outcome = state;
    summary.reason = undefined;
  }
  summary.position = position;
}

// A reader can switch straight to a paused program without pausing the old video first.
function switchedWhilePlaying(entry) {
  return entry.outcome === 'playing' && entry.events.at(-1)?.type === 'next';
}

function publicSession(entry, now) {
  if (switchedWhilePlaying(entry)) entry.outcome = 'interrupted';
  // Timestamped collectors may go silent without sending an explicit offline event.
  if (entry.outcome === 'playing' && now - entry.at >= 60000) {
    entry.outcome = 'interrupted';
    entry.interruptions++;
    event(entry, 'interruption', entry.at + 60000, entry.position);
  }
  const { id, device, startedAt, at, media, observed, interruptions, outcome, reason, events } = entry;
  const { title, platform, duration, episode } = media;
  return { id, device, platform, title, episode, at, startedAt, duration, observed, interruptions, outcome, reason, events };
}

// Keep normalized video evidence out of the hot playback journal, logs, and scheduled backups.
export async function openTimeline(options) {
  const path = options.file + '.timeline.sqlite';
  let db;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const handle = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { await handle.chmod(0o600); } finally { await handle.close(); }
    db = new DatabaseSync(path);
    return prepareTimeline(db, options);
  } catch (error) {
    db?.close();
    // Fail independently of the durable completion queue if the optional archive cannot be opened.
    options.logger.log('warn', 'timeline.unavailable', errorFields(error));
    return { view: () => [], commit() {}, replay() {} };
  }
}

function prepareTimeline(db, { clock, logger, isPrivate, hideTimeline, shutdownSignal, measuredRanges }) {
  if (db.prepare('PRAGMA user_version').get().user_version > 1) throw new Error('Unsupported timeline version');
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS sessions (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, id TEXT NOT NULL, started INTEGER NOT NULL,
      updated INTEGER NOT NULL, version TEXT NOT NULL, summary TEXT NOT NULL, metadata TEXT NOT NULL,
      signals INTEGER NOT NULL, bytes INTEGER NOT NULL, UNIQUE(owner,id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS account_timeline ON sessions(owner, updated DESC);
    CREATE INDEX IF NOT EXISTS expire_timeline ON sessions(started);
    CREATE TABLE IF NOT EXISTS signals (
      session INTEGER NOT NULL REFERENCES sessions(seq) ON DELETE CASCADE,
      n INTEGER NOT NULL, sample TEXT NOT NULL, PRIMARY KEY(session,n)
    ) STRICT, WITHOUT ROWID;
    PRAGMA user_version=1;
  `);
  const get = db.prepare('SELECT * FROM sessions WHERE owner=? AND id=?');
  const rows = db.prepare('SELECT seq,id,version,signals,summary FROM sessions WHERE owner=? AND started>? ORDER BY updated DESC, seq DESC LIMIT ?');
  const earlier = db.prepare(`SELECT seq,id,signals,summary FROM sessions WHERE owner=? AND started>? AND started<?
    AND json_extract(summary,'$.entity')=? AND json_extract(summary,'$.media.platform')=?
    AND json_extract(summary,'$.media.providerContentId')=? ORDER BY started DESC, seq DESC LIMIT ?`);
  const nativeEpisodes = db.prepare(`SELECT summary FROM sessions WHERE owner=? AND started>?
    AND json_type(summary,'$.media.episode')='object'
    AND (json_extract(summary,'$.media.providerContentId')=? OR json_extract(summary,'$.media.title')=?)
    ORDER BY updated DESC LIMIT ?`);
  const put = db.prepare(`INSERT INTO sessions(owner,id,started,updated,version,summary,metadata,signals,bytes)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET updated=excluded.updated, version=excluded.version,
    summary=excluded.summary, metadata=excluded.metadata, signals=excluded.signals, bytes=excluded.bytes RETURNING seq`);
  const append = db.prepare('INSERT INTO signals VALUES(?,?,?)');
  const mark = db.prepare('UPDATE sessions SET summary=?, version=? WHERE seq=?');
  const read = db.prepare('SELECT n,sample FROM signals WHERE session=? ORDER BY n LIMIT ?');
  const expire = db.prepare('DELETE FROM sessions WHERE started<=?');
  const usage = db.prepare('SELECT count(*) AS count, sum(bytes) AS size FROM sessions WHERE owner=?');
  const trim = db.prepare(`DELETE FROM sessions WHERE seq IN (
    SELECT seq FROM (SELECT seq, row_number() OVER newest AS rank, sum(bytes) OVER newest AS size FROM sessions
    WHERE owner=? WINDOW newest AS (ORDER BY updated DESC, seq DESC)) WHERE rank>? OR size>?)`);
  let nextPurge = 0;

  function writeFrame({ owner, entity, device, previous, session, reading, outcome, reason, interval, now, switched }) {
    const id = session.id;
    const row = get.get(owner, id);
    const at = reading.at ?? now;
    if (at < row?.updated || session.startedAt <= now - retention) return;
    // Missing earlier reports (upgrade, eviction or failed write) must never be treated as a full replay.
    if (!row && (switched || !reading.playing || !reading.media || previous?.observed > 0)) return;
    const summary = row ? JSON.parse(row.summary) : { owner, entity, device, id, startedAt: at, at,
      interruptions: 0, events: [], outcome: 'playing', position: reading.position };
    if (closed.has(summary.outcome) || (summary.outcome === 'unconfirmed' && reading.terminal && !outcome)) return;
    if (!row) event(summary, 'start', at, reading.position);
    else observe(summary, reading, at, interval, switched);
    if (row && previous?.signalSequence !== summary.signalSequence) summary.incomplete = true;
    summary.signalSequence = session.signalSequence;
    summary.media = session.media;
    summary.observed = session.observed;
    summary.at = at;
    if (outcome) decision(summary, outcome, reason);
    // A native content ID may contain a private media URL. Replay needs only equality, never its raw value.
    const metadata = JSON.stringify({ identity: opaque(reading.identity), contentId: opaque(reading.contentId),
      media: reading.media, platform: reading.platform });
    const n = (row?.signals ?? 0) + 1;
    const sample = n <= signalLimit && JSON.stringify({ interval, at: reading.at, position: reading.position,
      state: reading.state, playing: reading.playing, terminal: reading.terminal, atDuration: reading.atDuration, cleared: reading.cleared,
      metadata: metadata === row?.metadata ? undefined : JSON.parse(metadata) });
    const bytes = (row?.bytes ?? 0) + (sample ? Buffer.byteLength(sample) : 0);
    const { seq } = put.get(owner, id, summary.startedAt, at, revision, JSON.stringify(summary), metadata, n, bytes);
    if (sample) append.run(seq, n, sample);
  }

  function update({ owner, id, outcome, reason, media }) {
    const row = get.get(owner, id);
    if (!row) return;
    const summary = JSON.parse(row.summary);
    if (outcome) decision(summary, outcome, reason, media);
    else if (media) summary.media = media;
    mark.run(JSON.stringify(summary), revision, row.seq);
  }

  function commit(frames, decisions) {
    const now = clock();
    if (!frames.length && !decisions.length && now < nextPurge) return;
    try {
      db.exec('BEGIN IMMEDIATE');
      if (now >= nextPurge) expire.run(now - retention);
      for (const frame of frames) writeFrame(frame);
      for (const change of decisions) update(change);
      for (const owner of new Set(frames.map((frame) => frame.owner))) {
        const { count, size } = usage.get(owner);
        if (count > sessionLimit || size > byteLimit) trim.run(owner, sessionLimit, byteLimit);
      }
      db.exec('COMMIT');
      if (now >= nextPurge) nextPurge = now + 60000;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      logger.log('warn', 'timeline.write_failed', errorFields(error));
    }
  }

  function list(owner) {
    const items = [];
    for (const { summary, ...row } of rows.all(owner, clock() - retention, sessionLimit)) {
      try {
        const item = JSON.parse(summary);
        if (item?.owner === owner && item.id === row.id && item.media && Array.isArray(item.events)) items.push({ item, row });
      } catch (error) { logger.log('warn', 'timeline.invalid_session', errorFields(error)); }
    }
    return items;
  }

  function view(user) {
    if (isPrivate(user.id)) return [];
    const now = clock();
    // The activity endpoint already checks deletion tombstones in its batch of receipts.
    return list(user.id).filter(({ item }) => item.outcome !== 'ignored' &&
      !hideTimeline(user.id, item.id, item.media, true)).map(({ item }) => publicSession(item, now));
  }

  // An autoplay start can identify a later session without being a completed watch.
  function knownEpisode(owner, media, selection) {
    if (!media?.nativeEpisode || !media.providerContentId || !media.episodeLookup || isPrivate(owner)) return;
    let result;
    let sameSeason = false;
    try {
      for (const row of nativeEpisodes.all(owner, clock() - retention, media.providerContentId, selection?.title ?? null, sessionLimit)) {
        const item = JSON.parse(row.summary);
        const known = item.media;
        if (item.owner !== owner || item.incomplete || item.outcome === 'ignored' ||
            isPrivate(owner, item.startedAt) || isPrivate(owner, item.at) || hideTimeline(owner, item.id, known)) continue;
        if (!known.nativeEpisode || known.platform !== media.platform || !known.providerContentId) continue;
        if (known.providerContentId !== media.providerContentId) {
          // A different native ID can establish series context, never the number of the new episode.
          if (selection?.title === known.title && selection.episode.season === known.episode.season &&
              selection.episode.number !== known.episode.number) sameSeason = true;
          continue;
        }
        const query = media.episodeLookup;
        if (known.duration !== media.duration ||
            known.episodeTitle !== query.episodeTitle || (query.series && query.series !== known.title) ||
            (query.season !== undefined && query.season !== known.episode.season) ||
            (query.number !== undefined && query.number !== known.episode.number)) return;
        if (result && (result.title !== known.title || result.episode.season !== known.episode.season ||
            result.episode.number !== known.episode.number)) return;
        result = { title: known.title, episode: known.episode, episodeTitle: known.episodeTitle };
      }
      if (result && selection && (result.title !== selection.title || result.episode.season !== selection.episode.season ||
          result.episode.number !== selection.episode.number)) return;
      return result ?? (sameSeason ? { ...selection, episodeTitle: media.episodeLookup.episodeTitle } : undefined);
    } catch (error) {
      logger.log('warn', 'timeline.lookup_failed', errorFields(error));
    }
  }

  function evaluateSession(row, at, evaluate) {
    const samples = read.all(row.seq, signalLimit);
    if (samples.length !== row.signals || samples.some(({ n }, i) => n !== i + 1)) return;
    let metadata;
    try {
      const readings = samples.map(({ sample, n }) => {
        const { metadata: next, ...reading } = JSON.parse(sample);
        if (next) metadata = next;
        if (!metadata) throw new Error('Missing initial playback metadata');
        // Earlier archives only timestamped the final empty pause in the session summary.
        if (reading.state === 'paused' && reading.cleared === undefined && reading.at === undefined &&
            !metadata.identity && !metadata.platform) {
          reading.cleared = true;
          if (n === row.signals) reading.at = at;
        }
        return { ...metadata, ...reading };
      });
      // Some readers send an untimed, incomplete pause after idle. Only the timestamped stop can qualify.
      const last = readings.at(-1);
      if (last?.at === at) return evaluate(readings);
      const stop = readings.at(-2);
      if (last?.state === 'paused' && last.at === undefined && last.cleared === false && !last.identity &&
          stop?.terminal && stop.at <= at) return evaluate(readings.slice(0, -1));
    } catch (error) {
      logger.log('warn', 'timeline.invalid_signals', errorFields(error));
    }
  }

  function resumeRanges(owner, entity, first, archived) {
    const media = archived?.media ?? first.media;
    if (!media?.providerContentId || !first.identity || !first.playing || isPrivate(owner) || isPrivate(owner, first.at) ||
        !Number.isFinite(first.position) || first.position < Math.min(30, media.duration * 0.1)) return;
    const identity = archived ? first.identity : opaque(first.identity);
    const ranges = [];
    let remaining = signalLimit;
    let start = first;
    try {
      // Walk backwards only through consecutive, matching resumes. A rewatch or hidden entry is a boundary.
      const candidates = earlier.all(owner, clock() - retention, first.at, entity, media.platform, media.providerContentId, sessionLimit);
      for (const row of candidates) {
        const item = JSON.parse(row.summary);
        const prior = item.media;
        if (item.owner !== owner || item.id !== row.id || item.incomplete || row.signals > remaining ||
            !(reviewable.has(item.outcome) || switchedWhilePlaying(item)) || item.at > start.at ||
            isPrivate(owner, item.startedAt) || isPrivate(owner, start.at, item.startedAt) || hideTimeline(owner, item.id, prior) ||
            prior.duration !== media.duration || !Number.isFinite(item.position) || Math.abs(item.position - start.position) > 1 ||
            (prior.tmdb && media.tmdb && prior.tmdb !== media.tmdb) ||
            (prior.episode && media.episode && (prior.episode.season !== media.episode.season ||
              prior.episode.number !== media.episode.number))) break;
        const segment = evaluateSession(row, item.at, (samples) => {
          if (samples[0].identity !== identity || samples[0].at !== item.startedAt) return;
          return { first: samples[0], ranges: measuredRanges(samples, start.position) };
        });
        if (!segment?.ranges) break;
        ranges.push(...segment.ranges);
        remaining -= row.signals;
        start = segment.first;
        if (start.position < Math.min(30, media.duration * 0.1)) break;
      }
      return ranges;
    } catch (error) {
      logger.log('warn', 'timeline.lookup_failed', errorFields(error));
    }
  }

  async function replaySessions({ journal, findOwner, evaluate, persist }) {
    if (!findOwner) return;
    const owners = db.prepare('SELECT DISTINCT owner FROM sessions WHERE version!=?').all(revision);
    for (const { owner } of owners) {
      if (isPrivate(owner) || !findOwner(owner)) continue;
      const sessions = list(owner);
      const pending = new Map(journal.pending.filter((entry) => entry.owner === owner).map((entry) => [entry.id, entry]));
      // Check the durable journal before examining any exit. A second reader can sort ahead of
      // the original finish, and a recorded watch may already have left the pending queue.
      const recent = (journal.recent ?? []).filter((entry) => entry.owner === owner);
      const recorded = new Set(recent.map((entry) => entry.id));
      for (const { item } of sessions) {
        if (!recorded.has(item.id) && (closed.has(item.outcome) || pending.has(item.id))) recent.push(item);
      }
      for (const { item, row } of sessions) {
        if (shutdownSignal?.aborted) return;
        if (row.version === revision) continue;
        const finish = pending.get(item.id);
        const player = journal.players[item.entity];
        const active = player?.owner === owner && player.session?.id === item.id;
        if (!closed.has(item.outcome) && (finish || recorded.has(item.id))) {
          decision(item, finish?.recovered ? 'recovered' : 'confirmed', finish ? 'pending' : 'recorded', finish?.media);
        } else if (reviewable.has(item.outcome) &&
            !item.incomplete && (!active || player.session.signalSequence === item.signalSequence) &&
            row.signals <= signalLimit && !hideTimeline(owner, item.id, item.media) &&
            !isPrivate(owner, item.at, item.startedAt) && !isPrivate(owner, item.startedAt)) {
          const result = evaluateSession(row, item.at, (samples) =>
            evaluate(samples, resumeRanges(owner, item.entity, samples[0], item)));
          if (result && result.at >= item.startedAt && result.at <= item.at && !isPrivate(owner, result.at)) {
            item.observed = result.observed;
            if (result.at < item.at) {
              item.at = result.at;
              item.events = item.events.filter((entry) => entry.at <= result.at);
            }
            if (duplicateFinish(recent, item)) {
              decision(item, 'duplicate', result.reason);
            } else {
              await persist(item, result);
              decision(item, 'recovered', result.reason);
              recent.push(item);
            }
          }
          await setImmediate();
        }
        mark.run(JSON.stringify(item), revision, row.seq);
      }
    }
  }

  async function replay(options) {
    try { await replaySessions(options); }
    catch (error) {
      // Only tolerate SQLite failures in this optional archive. A failed primary journal save must propagate.
      if (error.code !== 'ERR_SQLITE_ERROR') throw error;
      logger.log('warn', 'timeline.replay_failed', errorFields(error));
    }
  }

  // Older history entries did not retain the runtime needed to verify a corrected title.
  function duration(owner, id) {
    try {
      const row = get.get(owner, id);
      if (!row || row.started <= clock() - retention) return;
      const item = JSON.parse(row.summary);
      if (item.owner === owner && !isPrivate(owner, item.at) && !hideTimeline(owner, id, item.media)) return item.media.duration;
    } catch (error) {
      logger.log('warn', 'timeline.lookup_failed', errorFields(error));
    }
  }

  commit([], []);
  return { view, commit, replay, knownEpisode, resumeRanges, duration };
}

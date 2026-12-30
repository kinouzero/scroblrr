import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { UserError } from './storage.js';
import { annualSummary } from './insights.js';

const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const deliveryGroups = {
  sent: "NOT EXISTS (SELECT 1 FROM json_each(payload,'$.targets') WHERE value NOT IN ('sent','unchanged')) AND EXISTS (SELECT 1 FROM json_each(payload,'$.targets'))",
  pending: "(json_extract(payload,'$.catalogPending') = 1 OR EXISTS (SELECT 1 FROM json_each(payload,'$.targets') WHERE value IN ('pending','dispatching','missing-id','awaiting-id')))",
  failed: "(failed=1 OR json_extract(payload, '$.targets.floppy') = 'uncertain')",
  local: "NOT EXISTS (SELECT 1 FROM json_each(payload,'$.targets'))",
};

export function historyFilters(params) {
  const q = params.get('q')?.trim() || '';
  const platform = params.get('platform') || '';
  const delivery = params.get('delivery') || '';
  const kind = params.get('kind') || '';
  const from = params.get('from');
  const until = params.get('until');
  if (q.length > 200 || platform.length > 60 || (delivery && !Object.hasOwn(deliveryGroups, delivery)) ||
      !['', 'series', 'movies'].includes(kind) ||
      [from, until].some((value) => value !== null && !/^-?\d{1,15}$/.test(value)) ||
      (from !== null && until !== null && Number(from) >= Number(until))) {
    throw new UserError(400, 'Filtres d’historique invalides.');
  }
  if (q || platform || delivery || kind || from !== null || until !== null) return { q, platform, delivery, kind, from, until };
}

function filteredHistory(db, filters, onlySent, size, requested) {
  const clauses = onlySent ? ['synced=1'] : [];
  const values = [];
  if (filters.q) {
    clauses.push("instr(search_key(json_extract(payload,'$.title')), ?) > 0");
    values.push(fold(filters.q));
  }
  if (filters.platform) {
    clauses.push("json_extract(payload,'$.platform') = ?");
    values.push(filters.platform);
  }
  if (filters.delivery) clauses.push(deliveryGroups[filters.delivery]);
  if (filters.kind === 'series') clauses.push("json_extract(payload,'$.episode') IS NOT NULL");
  if (filters.kind === 'movies') clauses.push("json_extract(payload,'$.type') IN ('movie','movies')");
  if (filters.from !== null) { clauses.push('watched >= ?'); values.push(Number(filters.from)); }
  if (filters.until !== null) { clauses.push('watched < ?'); values.push(Number(filters.until)); }
  const where = ' FROM watches WHERE ' + clauses.join(' AND ');
  const total = db.prepare('SELECT count(*) AS total' + where).get(...values).total;
  const pageCount = Math.max(1, Math.ceil(total / size));
  const page = Math.min(requested, pageCount);
  const items = db.prepare('SELECT payload' + where + ' ORDER BY watched DESC, seq DESC LIMIT ? OFFSET ?')
    .all(...values, size, (page - 1) * size).map(decode);
  return { total, pageCount, page, items };
}

function calendarDays(db, month, timeZone) {
  if (!/^(?:19|20|21)\d\d-(0[1-9]|1[0-2])$/.test(month) || !timeZone || timeZone.length > 80) {
    throw new UserError(400, 'Mois ou fuseau horaire invalide.');
  }
  let date;
  try { date = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' }); }
  catch { throw new UserError(400, 'Fuseau horaire invalide.'); }
  const start = Date.parse(month + '-01T00:00:00Z');
  const days = new Map();
  const hour = new Intl.DateTimeFormat('fr-FR', { timeZone, hour: '2-digit', hourCycle: 'h23' });
  const previous = new Date(start);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  const previousMonth = previous.toISOString().slice(0, 7);
  const platforms = new Map();
  const monthly = { measured: 0, seconds: 0, previousSeconds: 0, previousMeasured: 0 };
  const query = db.prepare(`SELECT watched, json_extract(payload,'$.observedSeconds') AS seconds,
    json_extract(payload,'$.platform') AS name FROM watches WHERE watched>=? AND watched<? ORDER BY watched`);
  for (const row of query.iterate(previous.getTime() - 86400000, start + 32 * 86400000)) {
    const day = date.format(row.watched);
    if (day.startsWith(previousMonth + '-') && row.seconds != null) {
      monthly.previousSeconds += row.seconds;
      monthly.previousMeasured++;
    }
    if (!day.startsWith(month + '-')) continue;
    const platform = platforms.get(row.name) ?? { name: row.name, count: 0, seconds: 0, periods: [0, 0, 0, 0] };
    platform.count++;
    platform.seconds += row.seconds ?? 0;
    platform.periods[Math.floor(parseInt(hour.format(row.watched), 10) / 6)]++;
    platforms.set(row.name, platform);
    if (row.seconds != null) {
      monthly.seconds += row.seconds;
      monthly.measured++;
    }
    const value = days.get(day) ?? { day, count: 0, seconds: 0 };
    value.count++;
    value.seconds += row.seconds ?? 0;
    days.set(day, value);
  }
  monthly.platforms = [...platforms.values()].sort((a, b) => b.count - a.count);
  return { days: [...days.values()], monthly };
}

const schema = `
  CREATE TABLE metadata (owner TEXT PRIMARY KEY, schedule TEXT NOT NULL) STRICT;
  CREATE TABLE watches (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    watched INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    synced INTEGER GENERATED ALWAYS AS (json_extract(payload, '$.targets.simkl') IN ('sent','unchanged')) STORED,
    queued INTEGER GENERATED ALWAYS AS (
      json_extract(payload, '$.targets.simkl') IN ('pending','dispatching','missing-id')
      OR json_extract(payload, '$.targets.floppy') = 'pending'
      OR json_extract(payload, '$.targets.yamtrack') IN ('pending','dispatching')) STORED,
    failed INTEGER GENERATED ALWAYS AS (
      json_extract(payload, '$.targets.simkl') IN ('failed','uncertain')
      OR json_extract(payload, '$.targets.floppy') = 'failed'
      OR json_extract(payload, '$.targets.yamtrack') IN ('failed','uncertain')) STORED
  ) STRICT;
  CREATE INDEX timeline ON watches(watched DESC, seq DESC);
  CREATE INDEX synced_timeline ON watches(watched DESC, seq DESC) WHERE synced=1;
  CREATE INDEX delivery_queue ON watches(watched, seq) WHERE queued=1;
  CREATE INDEX delivery_failures ON watches(watched DESC) WHERE failed=1;
  PRAGMA user_version=1;
`;

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    work();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const schedule = ({ simklWriteAt, deliveryAfter }) => JSON.stringify({ simklWriteAt, deliveryAfter });
const decode = (row) => JSON.parse(row.payload);
const values = (watch) => {
  const at = Date.parse(watch.watchedAt);
  if (!Number.isFinite(at) || typeof watch.id !== 'string' || !watch.id) throw new Error('Invalid watch in journal');
  return [watch.id, at, JSON.stringify(watch)];
};

// A completed snapshot measures the preceding session, even during autoplay.
export async function readObservedTimes(root) {
  const times = new Map();
  for (const suffix of ['.3', '.2', '.1', '']) {
    const raw = await readFile(join(root, 'logs', 'streamrr.jsonl' + suffix), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    for (const line of raw.split('\n')) {
      if (!line.includes('"completed":true')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.event !== 'playback.snapshot' || e.completed !== true || !e.previousWatchId ||
          !Number.isFinite(e.previousObserved) || e.previousObserved <= 0 || e.previousObserved > 28800) continue;
      times.set(e.accountId + '/' + e.previousWatchId, Math.round(e.previousObserved));
    }
  }
  return times;
}

export async function openHistory(file, accountId, state, observations) {
  const path = file + '.sqlite';
  const migrating = state.historyVersion === undefined;
  if (!migrating && (state.historyVersion !== 1 || state.events !== undefined)) throw new Error('Unexpected history version');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, migrating ? 'a' : 'r+', 0o600);
  await handle.close();
  await chmod(path, 0o600);
  const db = new DatabaseSync(path);
  db.function('search_key', { deterministic: true }, fold);
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version === 0 && migrating) {
      const times = state.events?.length && observations ? await observations() : new Map();
      transaction(db, () => {
        db.exec(schema);
        db.prepare('INSERT INTO metadata VALUES (?, ?)').run(accountId, schedule(state));
        const add = db.prepare('INSERT INTO watches(id, watched, payload) VALUES (?, ?, ?)');
        for (const event of (state.events ?? []).toReversed()) {
          const observedSeconds = event.observedSeconds ?? times.get(accountId + '/' + event.id);
          add.run(...values({ ...event, observedSeconds }));
        }
      });
    } else if (version !== 1) throw new Error('Unsupported or missing SQLite history');
    const meta = db.prepare('SELECT owner, schedule FROM metadata').get();
    if (meta?.owner !== accountId) throw new Error('History belongs to another account');
    const count = db.prepare('SELECT count(*) AS total FROM watches');
    const synced = db.prepare('SELECT count(*) AS total FROM watches WHERE synced=1');
    const get = db.prepare('SELECT payload FROM watches WHERE id=?');
    const page = db.prepare('SELECT payload FROM watches ORDER BY watched DESC, seq DESC LIMIT ? OFFSET ?');
    const sentPage = db.prepare('SELECT payload FROM watches WHERE synced=1 ORDER BY watched DESC, seq DESC LIMIT ? OFFSET ?');
    const queue = db.prepare(`SELECT payload FROM watches WHERE queued=1
      AND json_extract(payload, ?) IN ('pending','missing-id')
      AND json_extract(payload, ?) = ? ORDER BY watched, seq`);
    // Older stores only index failed Floppy writes. Include interrupted and ambiguous ones too.
    db.exec(`CREATE INDEX IF NOT EXISTS floppy_incomplete ON watches(json_extract(payload, '$.targets.floppy'))
      WHERE json_extract(payload, '$.targets.floppy') = 'dispatching' OR json_extract(payload, '$.targets.floppy') = 'uncertain'`);
    const dispatching = db.prepare(`SELECT payload FROM watches WHERE (queued=1 AND
      (json_extract(payload, '$.targets.simkl') = 'dispatching' OR
       json_extract(payload, '$.targets.yamtrack') = 'dispatching')) OR json_extract(payload, '$.targets.floppy') = 'dispatching'`);
    const receipts = new Map();
    for (const name of ['simkl', 'floppy']) {
      const owner = `json_extract(payload, '$.bindings.${name}')`;
      const next = `json_extract(payload, '$.receipts.${name}.next')`;
      db.exec(`CREATE INDEX IF NOT EXISTS receipt_due_${name} ON watches(${owner}, ${next}) WHERE ${next} IS NOT NULL`);
      receipts.set(name, db.prepare(`SELECT payload FROM watches WHERE ${owner} = ? AND ${next} IS NOT NULL ORDER BY ${next} LIMIT 1`));
    }
    const needsTvdb = `queued=1 AND json_extract(payload, '$.targets.simkl') = 'missing-id'
      AND json_extract(payload, '$.platform') = 'Crunchyroll' AND json_type(payload, '$.episode') = 'object'
      AND json_extract(payload, '$.ids.tmdb') IS NOT NULL AND json_extract(payload, '$.ids.tvdb') IS NULL`;
    const simklBinding = "json_extract(payload, '$.bindings.simkl')";
    const tvdbDue = "coalesce(json_extract(payload, '$.tvdbRetryAt'), 0)";
    db.exec(`CREATE INDEX IF NOT EXISTS tvdb_queue ON watches(${simklBinding}, ${tvdbDue}, watched, seq)
      WHERE ${needsTvdb}`);
    const nextMissingSeries = db.prepare(`SELECT payload FROM watches WHERE ${needsTvdb}
      AND ${simklBinding} = ? AND watched > ? AND ${tvdbDue} < watched + ?
      ORDER BY ${tvdbDue}, watched, seq LIMIT 1`);
    const failures = db.prepare(`SELECT payload FROM watches WHERE ${deliveryGroups.failed} ORDER BY watched DESC`);
    const put = db.prepare(`INSERT INTO watches(id, watched, payload) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET watched=excluded.watched, payload=excluded.payload`);
    const saveSchedule = db.prepare('UPDATE metadata SET schedule=? WHERE owner=?');
    // If interruption occurred after import but before the JSON marker, never import twice.
    if (migrating && version === 1) {
      const conflict = (state.events ?? []).some((event) => {
        const row = get.get(event.id);
        if (!row) return true;
        const saved = decode(row);
        if (event.observedSeconds === undefined) delete saved.observedSeconds;
        return JSON.stringify(saved) !== JSON.stringify(event);
      });
      if (conflict || count.get().total !== (state.events?.length ?? 0) || meta.schedule !== schedule(state)) {
        throw new Error('Conflicting history files');
      }
    }
    // Additive migration for v1 journals. Keep only the collector ID to reject late replays.
    db.exec('CREATE TABLE IF NOT EXISTS removed_watches (id TEXT PRIMARY KEY) STRICT');
    db.exec(`CREATE TABLE IF NOT EXISTS media_genres (
      media_key TEXT PRIMARY KEY, names TEXT NOT NULL CHECK(json_valid(names)), expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS watched_media ON watches(json_extract(payload,'$.ids.tmdb'));
    CREATE TABLE IF NOT EXISTS private_windows (
      start INTEGER PRIMARY KEY, until INTEGER NOT NULL CHECK(until >= start)
    ) STRICT`);
    const privateWindow = db.prepare('SELECT start, until FROM private_windows WHERE start<=? ORDER BY start DESC LIMIT 1');
    const saveWindow = db.prepare('INSERT OR REPLACE INTO private_windows(start,until) VALUES (?,?)');
    // Windows do not overlap. The last window starting by "at" also answers range queries.
    const privateUntil = (at, since = at) => {
      const row = privateWindow.get(at);
      return row && since < row.until ? row.until : 0;
    };
    const forgetGenres = db.prepare(`DELETE FROM media_genres WHERE media_key=? AND NOT EXISTS (
      SELECT 1 FROM watches WHERE json_extract(payload,'$.ids.tmdb')=?
        AND (json_extract(payload,'$.episode') IS NOT NULL)=?)`);
    function forgetIfUnused(row) {
      if (!row) return;
      const { ids, episode } = decode(row);
      if (ids?.tmdb) forgetGenres.run((episode ? 'tv:' : 'movie:') + ids.tmdb, ids.tmdb, episode ? 1 : 0);
    }
    const yearRows = db.prepare(`SELECT id, watched, json_extract(payload,'$.observedSeconds') AS seconds,
      json_extract(payload,'$.episode') AS episode, json_extract(payload,'$.type') AS type,
      json_extract(payload,'$.title') AS title, json_extract(payload,'$.ids.tmdb') AS tmdb,
      CASE WHEN json_extract(payload,'$.episode') IS NULL THEN 'movie:' ELSE 'tv:' END ||
        json_extract(payload,'$.ids.tmdb') AS key, names AS genres, expires
      FROM watches LEFT JOIN media_genres ON media_key=key AND expires>?
      WHERE watched>=? AND watched<? ORDER BY watched DESC`);
    const storeGenres = db.prepare(`INSERT INTO media_genres VALUES (?, ?, ?)
      ON CONFLICT(media_key) DO UPDATE SET names=excluded.names, expires=excluded.expires
      WHERE media_genres.expires<=? OR (excluded.names!='[]' AND media_genres.names!=excluded.names)`);
    const purgeGenres = db.prepare('DELETE FROM media_genres WHERE expires<=?');
    let nextGenreCleanup = 0;
    const episodes = db.prepare(`SELECT DISTINCT json_extract(payload,'$.episode.season') AS season,
      json_extract(payload,'$.episode.number') AS number FROM watches
      WHERE json_extract(payload,'$.episode') IS NOT NULL AND json_extract(payload,'$.ids.tmdb')=?`);
    db.exec(`CREATE TABLE IF NOT EXISTS webhook_jobs (
      id TEXT PRIMARY KEY REFERENCES watches(id) ON DELETE CASCADE,
      binding TEXT NOT NULL, next INTEGER NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS due_webhooks ON webhook_jobs(binding, next);
    CREATE TABLE IF NOT EXISTS webhook_cooldowns (
      binding TEXT PRIMARY KEY, until INTEGER NOT NULL
    ) STRICT`);
    const nextWebhook = db.prepare(`SELECT id, max(j.next, coalesce(c.until, 0)) AS next, expires, attempts
      FROM webhook_jobs j LEFT JOIN webhook_cooldowns c USING(binding)
      WHERE j.binding=? ORDER BY j.next, j.rowid LIMIT 1`);
    const pauseWebhook = db.prepare('INSERT OR REPLACE INTO webhook_cooldowns VALUES (?, ?)');
    const retryWebhook = db.prepare('UPDATE webhook_jobs SET next=?, attempts=attempts+1 WHERE id=?');
    const purgeWebhooks = db.prepare('DELETE FROM webhook_jobs WHERE expires<=?');
    const purgeCooldowns = db.prepare('DELETE FROM webhook_cooldowns WHERE until<=?');
    const enqueue = db.prepare('INSERT OR IGNORE INTO webhook_jobs(id,binding,next,expires) VALUES (?,?,?,?)');
    const cancel = db.prepare('DELETE FROM webhook_jobs WHERE id=?');
    const removed = db.prepare('SELECT 1 FROM removed_watches WHERE id=?');
    const pendingEdit = "json_extract(payload, '$.corrected') = 1 AND json_extract(payload, '$.catalogPending') = 1";
    db.exec(`CREATE INDEX IF NOT EXISTS pending_edits ON watches(watched) WHERE ${pendingEdit}`);
    const pendingCorrections = db.prepare(`SELECT payload FROM watches WHERE ${pendingEdit}
      AND coalesce(json_extract(payload, '$.catalogRequestedAt'), watched) > ? ORDER BY watched`);
    const identified = db.prepare(`WITH requested(id) AS (SELECT value FROM json_each(?))
      SELECT id FROM watches WHERE id IN (SELECT id FROM requested)
        AND (json_extract(payload, '$.ids.tmdb') IS NOT NULL OR json_extract(payload, '$.corrected') = 1)
        AND json_extract(payload, '$.catalogPending') IS NOT 1
      UNION ALL SELECT id FROM removed_watches WHERE id IN (SELECT id FROM requested)`);
    function seriesPage(offset, limit) {
      const rows = db.prepare(`SELECT json_extract(payload, '$.ids.tmdb') AS tmdb,
        json_extract(payload, '$.title') AS title, id AS watchId, max(watched) AS latest,
        group_concat(DISTINCT json_extract(payload, '$.episode.season') || ':' ||
          json_extract(payload, '$.episode.number')) AS watchedEpisodes
        FROM watches WHERE json_extract(payload, '$.episode.season') > 0 AND
        json_extract(payload, '$.ids.tmdb') IS NOT NULL GROUP BY tmdb ORDER BY latest DESC, tmdb LIMIT ? OFFSET ?`).all(limit + 1, offset);
      return { rows: rows.slice(0, limit), more: rows.length > limit };
    }
    // Retain a single result per query type and account. A watch mutation invalidates every view.
    let library;
    const reports = new Map();
    function report(name, args, compute) {
      const key = JSON.stringify(args);
      const cached = reports.get(name);
      if (cached?.key === key && cached.expires > Date.now()) return cached.value;
      const value = compute(...args);
      reports.set(name, { key, value, expires: value.expires ?? Infinity });
      return value;
    }
    const rowsForYear = (start, end) => yearRows.iterate(Date.now(), start, end);
    return {
      schedule: JSON.parse(meta.schedule),
      get(id) {
        const row = typeof id === 'string' && get.get(id);
        return row ? decode(row) : undefined;
      },
      privateUntil,
      setPrivate(now, until) {
        const previous = privateWindow.get(now);
        saveWindow.run(previous && previous.until > now ? previous.start : now, until);
      },
      nextWebhook: (binding) => nextWebhook.get(binding),
      settleWebhook(id, binding, next, cooldown) {
        transaction(db, () => {
          if (cooldown) pauseWebhook.run(binding, cooldown);
          if (next) retryWebhook.run(next, id);
          else cancel.run(id);
        });
      },
      put(event, updated, webhookBinding) {
        const previous = (event.corrected || library) && get.get(event.id);
        transaction(db, () => {
          put.run(...values(event));
          if (event.corrected && previous) {
            cancel.run(event.id);
            forgetIfUnused(previous);
          } else if (webhookBinding) {
            const now = Date.now();
            purgeWebhooks.run(now);
            purgeCooldowns.run(now);
            enqueue.run(event.id, webhookBinding, now, now + 86400000);
          }
          if (updated) saveSchedule.run(schedule(updated), accountId);
        });
        if (library && !sameLibraryEntry(previous && decode(previous), event)) library = undefined;
        reports.clear();
      },
      removed: (id) => typeof id === 'string' && Boolean(removed.get(id)),
      pendingCorrections: (since) => pendingCorrections.all(since).map(decode),
      remove(id) {
        transaction(db, () => {
          const previous = get.get(id);
          db.prepare('INSERT INTO removed_watches VALUES (?)').run(id);
          db.prepare('DELETE FROM watches WHERE id=?').run(id);
          forgetIfUnused(previous);
        });
        library = undefined;
        reports.clear();
      },
      discardUnidentified(id, since) {
        db.prepare(`DELETE FROM watches WHERE id=? AND watched>=? AND json_extract(payload,'$.catalogPending')=1
          AND json_extract(payload,'$.ids.tmdb') IS NULL`).run(id, since);
        library = undefined;
        reports.clear();
      },
      count: (onlySent = false) => (onlySent ? synced : count).get().total,
      page: (limit, offset, onlySent = false) => (onlySent ? sentPage : page).all(limit, offset).map(decode),
      filtered: (...args) => report('filtered', args, () => filteredHistory(db, ...args)),
      annual: (year, zone) => report('annual', [year, zone], () => annualSummary(rowsForYear, year, zone)),
      storeGenres(key, genres, expires) {
        const now = Date.now();
        if (storeGenres.run(key, JSON.stringify(genres), expires, now).changes) reports.delete('annual');
        if (now >= nextGenreCleanup) {
          purgeGenres.run(now);
          nextGenreCleanup = now + 3600000;
        }
      },
      episodes: (tmdb) => episodes.all(tmdb),
      seriesPage: (offset, limit = 4) => report('series', [offset, Math.max(1, Math.min(64, limit))], seriesPage),
      library(...args) {
        library ??= prepareLibrary(db);
        return report('library', args, library);
      },
      timelineWatches(ids) {
        return new Map(db.prepare(`WITH requested(id) AS (SELECT value FROM json_each(?))
          SELECT id, payload FROM watches WHERE id IN (SELECT id FROM requested)
          UNION ALL SELECT id, NULL FROM removed_watches WHERE id IN (SELECT id FROM requested)`)
          .all(JSON.stringify(ids)).map(({ id, payload }) => [id, JSON.parse(payload)]));
      },
      calendar: (month, zone) => report('calendar', [month, zone], () => calendarDays(db, month, zone)),
      health: () => report('health', [], () => db.prepare(`SELECT t.key AS tracker, t.value AS status, count(*) AS count, max(watched) AS latest
        FROM watches, json_each(payload, '$.targets') t GROUP BY t.key, t.value`).all()),
      identifiedWatches: (ids) => new Set(identified.all(JSON.stringify([...ids])).map(({ id }) => id)),
      dispatching: () => dispatching.all().map(decode),
      receiptDue(name, binding) {
        const row = receipts.get(name)?.get(binding);
        return row && decode(row);
      },
      nextMissingSeries(binding, now, lifetime) {
        const row = nextMissingSeries.get(binding, now - lifetime, lifetime);
        return row && decode(row);
      },
      *queued(name, binding) {
        for (const row of queue.iterate('$.targets.' + name, '$.bindings.' + name, binding)) yield decode(row);
      },
      failures: () => failures.all().map(decode),
      statistics: () => report('statistics', [], () => statistics(db)),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Tracker receipts change often without affecting search results or viewing order.
function sameLibraryEntry(a, b) {
  return a && a.watchedAt === b.watchedAt && a.title === b.title && a.platform === b.platform &&
    a.ids?.tmdb === b.ids?.tmdb && a.episode?.season === b.episode?.season &&
    a.episode?.number === b.episode?.number && a.observedSeconds === b.observedSeconds;
}

// Build on first use in this account's private SQLite connection. Search and pagination
// reuse the same ranks and folded text instead of decoding every watch for each keystroke.
function prepareLibrary(db) {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS library_index (
      rank INTEGER PRIMARY KEY, seq INTEGER, label TEXT, seconds INTEGER, viewing INTEGER, viewings INTEGER
    );
    DELETE FROM library_index;
    INSERT INTO library_index(seq, label, seconds, viewing, viewings)
    WITH titles AS MATERIALIZED (
      SELECT id, watched, seq, json_extract(payload,'$.title') AS title, json_extract(payload,'$.platform') AS platform,
        json_extract(payload,'$.ids.tmdb') AS tmdb, json_extract(payload,'$.episode.season') AS season,
        json_extract(payload,'$.episode.number') AS number, json_extract(payload,'$.observedSeconds') AS seconds
      FROM watches
    )
    SELECT seq, title || ' ' || platform ||
      CASE WHEN number IS NULL THEN '' ELSE printf(' S%02dE%02d', season, number) END, seconds,
      row_number() OVER media, count(*) OVER (media ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    FROM titles WINDOW media AS (PARTITION BY coalesce(tmdb, id), season, number ORDER BY watched, seq)
    ORDER BY watched DESC, seq DESC`);
  const matching = " FROM library_index WHERE (NOT ? OR viewings > 1) AND (? = '' OR instr(label, ?) > 0)";
  const totals = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE viewing > 1) AS repeats,
    coalesce(sum(seconds) FILTER (WHERE viewing > 1), 0) AS repeatedSeconds` + matching);
  const rows = db.prepare(`SELECT viewing, viewings, (SELECT payload FROM watches w WHERE w.seq=library_index.seq) AS payload
    ${matching} ORDER BY rank LIMIT ? OFFSET ?`);
  let normalized = false;
  return (query, repeats, requested) => {
    // Browsing pages and repeats needs no accent folding.
    if (query && !normalized) {
      db.exec('UPDATE temp.library_index SET label=search_key(label)');
      normalized = true;
    }
    const size = 20;
    const params = [+repeats, query, fold(query)];
    const { total, repeats: count, repeatedSeconds } = totals.get(...params);
    const pageCount = Math.max(1, Math.ceil(total / size));
    const page = Math.min(requested, pageCount);
    const items = rows.all(...params, size, (page - 1) * size).map(({ payload, viewing, viewings }) => {
      const { id, title, watchedAt, platform, episode, ids } = JSON.parse(payload);
      return { id, title, watchedAt, platform, viewing, viewings, posterAvailable: Boolean(ids?.tmdb),
        ...(episode && { episode: { season: episode.season, number: episode.number } }) };
    });
    return { page, pageCount, total, repeats: count, repeatedSeconds, items };
  };
}

function statistics(db) {
  const totals = db.prepare(`SELECT count(*) AS total, count(json_extract(payload,'$.episode')) AS episodes,
    count(*) FILTER (WHERE json_extract(payload,'$.type') IN ('movies','movie')) AS movies,
    count(json_extract(payload,'$.observedSeconds')) AS measured,
    coalesce(sum(json_extract(payload,'$.observedSeconds')),0) AS seconds FROM watches`).get();
  const platforms = db.prepare(`SELECT json_extract(payload,'$.platform') AS name, count(*) AS count,
    sum(json_extract(payload,'$.observedSeconds')) AS seconds FROM watches GROUP BY name ORDER BY count DESC, name`).all();
  const series = db.prepare(`SELECT json_extract(payload,'$.title') AS name, count(*) AS count,
    sum(json_extract(payload,'$.observedSeconds')) AS seconds FROM watches WHERE json_extract(payload,'$.episode') IS NOT NULL
    GROUP BY name COLLATE NOCASE ORDER BY count DESC, name LIMIT 10`).all();
  return { ...totals, platforms, series };
}

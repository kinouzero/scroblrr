import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { floppyPayload, yamtrackPayload } from '../destinations.js';
import { historyPayload, watchResult } from '../media.js';
import { resolveAnimeEpisode, SimklError } from '../simkl.js';

test('history maps the verified TVDB episode to SIMKL anime numbering', async () => {
  const paths = [];
  let selected = [{ aired: true, episode: 3, tvdb: { season: 2, episode: 4 } }];
  const request = async (path, options) => {
    paths.push(path);
    if (path === '/search/id') {
      assert.deepEqual(options.params, { tvdb: '43' });
      return [{ type: 'anime', ids: { simkl: 21 } }];
    }
    assert.equal(options.anonymous, true);
    if (path === '/anime/21') return { type: 'anime', ids: { simkl: 21, tmdb: '42', tvdb: '43' } };
    assert.equal(path, '/anime/episodes/21');
    return selected;
  };
  const input = { ids: { tmdb: '42', tvdb: '43' }, episode: { season: 2, number: 4 } };
  const mapped = await resolveAnimeEpisode(request, input);
  assert.deepEqual(paths, ['/search/id', '/anime/21', '/anime/episodes/21']);
  assert.deepEqual(historyPayload({ id: mapped.id, type: 'anime' }, mapped.episode).anime[0].seasons,
    [{ number: 1, episodes: [{ number: 3 }] }]);
  selected = [...selected, { ...selected[0], episode: 4 }];
  assert.equal(await resolveAnimeEpisode(request, input), undefined);
  assert.equal(await resolveAnimeEpisode(request, { ...input, ids: { ...input.ids, tmdb: '99' } }), undefined);
});
test('SIMKL maps a split season using all matching search results and direct series relations', async () => {
  const ids = { tmdb: '42', tvdb: '43' };
  const event = { ids, episode: { season: 2, number: 4 } };
  const show = (simkl) => ({ type: 'anime', ids: { ...ids, simkl } });
  const entry = { aired: true, episode: 3, tvdb: { season: 2, episode: 4 } };
  for (const scenario of ['search', 'linked', 'duplicate', 'unrelated', 'unaired', 'conflict', 'incomplete', 'too-many']) {
    const calls = [];
    const result = await resolveAnimeEpisode(async (path, options) => {
      calls.push(path);
      if (path === '/search/id') {
        if (scenario === 'too-many') return Array.from({ length: 100 }, (_, i) => show(i + 1));
        return scenario === 'search' ? [show(21), show(22), show(22)] : [show(21)];
      }
      assert.equal(options.anonymous, true);
      if (path === '/anime/21') return { ...show(21), mapped_tvdb_seasons: [1], relations: [
        { is_direct: true, ids: { ...ids, simkl: 22, tvdb: scenario === 'unrelated' ? '404' : ids.tvdb } },
        { is_direct: false, ids: { ...ids, simkl: 98 } },
        ...(scenario === 'duplicate' || scenario === 'incomplete' ? [{ is_direct: true, ids: show(23).ids }] : []),
      ] };
      if (path === '/anime/22') return { ...show(22), mapped_tvdb_seasons: [2],
        relations: [{ is_direct: true, ids: show(21).ids }] };
      if (path === '/anime/23') return show(23);
      if (path === '/anime/episodes/22') return [{ ...entry, aired: scenario !== 'unaired',
        ...(scenario === 'conflict' && { tmdb: { season: 2, episode: 5 } }) }];
      if (path === '/anime/episodes/23') return scenario === 'incomplete' ? null : [entry];
      assert.fail('Unexpected catalog request ' + path);
    }, event);
    assert.deepEqual(result, ['search', 'linked'].includes(scenario) ?
      { id: 22, episode: { season: 1, number: 3 } } : undefined, scenario);
    assert.equal(new Set(calls).size, calls.length);
    if (['unrelated', 'too-many'].includes(scenario)) assert.ok(calls.length <= 2);
  }
});

import { openWorkspace as openAccountWorkspace } from '../workspace.js';

const credentialKey = randomBytes(32);
const openWorkspace = (file, options) => openAccountWorkspace(file, { credentialKey, accountId: 'owner', ...options });

const season = { season: 2, number: 4 };
const event = { title: 'Example', ids: { tmdb: '42' }, episode: season, watchedAt: '2026-11-30T12:00:00.000Z' };

test('tracker payloads retain episode identity and send the watch date where supported', () => {
  assert.deepEqual(historyPayload({ type: 'tv', ids: event.ids }, season, event.watchedAt).shows[0].seasons,
    [{ number: 2, episodes: [{ number: 4 }] }]);
  assert.throws(() => historyPayload({ type: 'tv', ids: event.ids }), /épisode/);
  assert.deepEqual(floppyPayload(event), { title: 'Example', ids: { tmdb: '42' }, action: 'stop',
    media_type: 'episode', completed: true, manual: true, season_number: 2, episode_number: 4, played_at: event.watchedAt });
  assert.deepEqual(yamtrackPayload(event), { Event: 'Stop', Item: { Type: 'Episode', Name: 'Example', SeriesName: 'Example',
    UserData: { Played: true }, ParentIndexNumber: 2, IndexNumber: 4 }, Series: { ProviderIds: { Tmdb: '42' } } });
  assert.deepEqual(yamtrackPayload({ ...event, episode: undefined }).Item.ProviderIds, { Tmdb: '42' });
});

test('a success response with unresolved media is reported as a failure', () => {
  const added = { movies: 0, shows: 0, episodes: 0 };
  assert.equal(watchResult({ added, not_found: { movies: [], shows: [], episodes: [] } }), false);
  assert.throws(() => watchResult({ added, not_found: { episodes: [4] } }), /reconnu/);
});

test('SIMKL rate-limit responses distinguish a transient throttle from a daily quota', () => {
  assert.equal(new SimklError(429, 'rate_limit', '40000').retryDelay, 1200);
  assert.equal(new SimklError(429, 'user_limit_exceeded', '40000').retryDelay, 40000000);
  assert.equal(new SimklError(429, 'user_limit_exceeded').retryDelay, 60000);
  assert.equal(new SimklError(403, 'insufficient_scope', '40000').retryDelay, undefined);
});

test('reading local history never contacts SIMKL or exposes an old imported library', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'streamrr-local-history-'));
  t.after(() => rm(directory, { recursive: true }));
  const file = join(directory, 'state.json');
  const sent = { ...event, id: 'local-sent', type: 'tv', targets: { simkl: 'sent' } };
  const pending = { ...event, id: 'local-pending', type: 'tv', targets: { simkl: 'pending' } };
  const requests = [];
  t.mock.method(globalThis, 'fetch', (input) => {
    requests.push(new URL(input).pathname);
    throw new Error('An outbound request was not expected');
  });
  const fixtures = {
    auth: { clientId: 'fixture-client', access: 'fixture-access', expiresAt: Date.now() + 3600000 },
    simklWriteAt: Date.now() + 3600000,
    library: { shows: [{ show: { title: 'Imported series', ids: { simkl: 99 } }, last_watched_at: event.watchedAt }] },
    events: [sent, pending],
  };
  await writeFile(file, JSON.stringify(fixtures));
  const workspace = await openWorkspace(file, { floppyUrls: [] });
  // The disabled route also waits behind any startup task in the workspace queue.
  await assert.rejects(workspace.route('/api/sync', {}), { status: 404 });
  assert.equal(workspace.status().connected, true);
  assert.deepEqual(workspace.status({ source: 'all', page: 1 }).historyPage.items.map(({ id }) => id), [sent.id, pending.id]);
  assert.deepEqual(workspace.status({ source: 'simkl', page: 1 }).historyPage.items.map(({ id }) => id), [sent.id]);
  assert.deepEqual(workspace.status().history, []);
  assert.deepEqual(requests, []);
});

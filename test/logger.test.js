import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { errorFields, openLogger } from '../logger.js';

test('the logger filters by level and writes structured UTC records without raw error details', () => {
  const lines = [];
  const logger = openLogger({ level: 'WARN', clock: () => 0, output: (line) => lines.push(JSON.parse(line)) });
  logger.log('debug', 'ignored');
  logger.log('warn', 'tracker.failed', errorFields(Object.assign(new Error('private credential'), { status: 429 })));
  logger.log('error', 'journal.failed');
  assert.deepEqual(lines, [
    { event: 'tracker.failed', level: 'warn', time: '1970-01-01T00:00:00.000Z', errorType: 'Error', httpStatus: 429 },
    { event: 'journal.failed', level: 'error', time: '1970-01-01T00:00:00.000Z' },
  ]);
  assert.throws(() => openLogger({ level: 'invalid' }), /STREAMRR_LOG_LEVEL/);
  assert.equal(openLogger({ level: 'silent' }).enabled('error'), false);
});

test('the private journal appends across logger restarts and retains only bounded archives', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'streamrr-log-'));
  t.after(() => rm(root, { recursive: true }));
  const file = join(root, 'logs', 'streamrr.jsonl');
  const open = () => openLogger({ level: 'trace', file, maxBytes: 120, archives: 2, output: () => {} });
  const logger = open();
  for (let sequence = 1; sequence <= 4; sequence++) logger.log('trace', 'playback.snapshot', { sequence });
  await logger.flush();
  const restarted = open();
  restarted.log('info', 'service.started', { sequence: 5 });
  await restarted.flush();
  assert.deepEqual((await readdir(join(root, 'logs'))).sort(), ['streamrr.jsonl', 'streamrr.jsonl.1', 'streamrr.jsonl.2']);
  for (const [suffix, sequence] of [['', 5], ['.1', 4], ['.2', 3]]) {
    assert.equal(JSON.parse(await readFile(file + suffix, 'utf8')).sequence, sequence);
    assert.equal((await stat(file + suffix)).mode & 0o777, 0o600);
  }
});

test('journal storage failure leaves standard output available', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'streamrr-log-'));
  t.after(() => rm(root, { recursive: true }));
  const file = join(root, 'not-a-file');
  await mkdir(file);
  const events = [];
  const logger = openLogger({ file, output: (line) => events.push(JSON.parse(line).event) });
  logger.log('info', 'service.started');
  await logger.flush();
  logger.log('info', 'watch.recorded');
  await logger.flush();
  assert.deepEqual(events, ['service.started', 'journal.write_failed', 'watch.recorded']);
});
